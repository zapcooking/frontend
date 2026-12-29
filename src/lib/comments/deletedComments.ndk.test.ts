import { afterEach, describe, expect, it, vi } from 'vitest';
import NDK, { NDKEvent } from '@nostr-dev-kit/ndk';
import { finalizeEvent, generateSecretKey } from 'nostr-tools';
import type { NostrEvent } from '$lib/relayCollect';
import { watchDeletedComments } from './deletedComments';

type Filter = { '#e': string[] };

/** The relay's side: what it holds, how long it takes, and what it was asked. */
const relay = { stored: [] as NostrEvent[], ms: 0, open: new Map<string, string[]>() };

class SlowRelay {
  static OPEN = 1;
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (m: { data: string }) => void;
  readyState = 0;
  constructor() {
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.();
    }, 0);
  }
  send(raw: string) {
    const [type, id, ...filters] = JSON.parse(raw) as [string, string, ...Filter[]];
    if (type === 'CLOSE') relay.open.delete(id);
    if (type !== 'REQ') return;
    const ids = filters.flatMap((f) => f['#e']);
    relay.open.set(id, ids);
    setTimeout(() => {
      for (const e of relay.stored.filter((s) => s.tags.some((t) => ids.includes(t[1]))))
        this.onmessage?.({ data: JSON.stringify(['EVENT', id, e]) });
      this.onmessage?.({ data: JSON.stringify(['EOSE', id]) });
    }, relay.ms);
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
}

const sign = (key: Uint8Array, kind: number, tags: string[][] = []): NostrEvent =>
  JSON.parse(
    JSON.stringify(finalizeEvent({ kind, created_at: 1_760_000_000, tags, content: '' }, key))
  );
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// With the real NDK: a made-up one doesn't show what it groups or leaves open.
describe('asking a slow relay about deleted comments', () => {
  afterEach(() => vi.unstubAllGlobals());

  for (const ms of [0, 700]) {
    it(`works for later comments, and leaves nothing open, at ${ms} ms`, async () => {
      vi.stubGlobal('window', globalThis);
      vi.stubGlobal('WebSocket', SlowRelay);
      const ann = generateSecretKey();
      const ben = generateSecretKey();
      const first = sign(ann, 1111);
      const later = sign(ben, 1111);
      Object.assign(relay, { stored: [sign(ben, 5, [['e', later.id]])], ms, open: new Map() });
      const ndk = new NDK({ explicitRelayUrls: ['wss://relay.example/'] });
      await ndk.connect(500);

      const gone: string[] = [];
      const watch = watchDeletedComments(ndk, (id) => gone.push(id));
      watch.add([new NDKEvent(ndk, first)]);
      await wait(450);
      watch.add([new NDKEvent(ndk, later)]);
      await wait(400 + ms);
      expect(gone).toEqual([later.id]);

      // Left while the relay is still answering.
      watch.add([new NDKEvent(ndk, sign(ann, 1111, [['x', '']]))]);
      await wait(350);
      watch.stop();
      await wait(ms + 700);
      expect([...relay.open.values()]).toEqual([]);
    });
  }
});
