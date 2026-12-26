import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import NDK, { type NDKEvent } from '@nostr-dev-kit/ndk';
import NDKCacheAdapterDexie from '@nostr-dev-kit/ndk-cache-dexie';
import { finalizeEvent, generateSecretKey } from 'nostr-tools';
import { createCommentFilter } from '$lib/commentFilters';
import type { NostrEvent } from '$lib/relayCollect';
import { isDeletedByAuthor, watchDeletionRequests, type DeletionSigners } from './deletedReplies';

/** What the made-up relay holds. */
let stored: NostrEvent[] = [];
type Filter = { kinds?: number[]; '#e'?: string[]; '#E'?: string[] };
const matches = (e: NostrEvent, f: Filter) =>
  (!f.kinds || f.kinds.includes(e.kind)) &&
  (['e', 'E'] as const).every(
    (n) => !f[`#${n}`] || e.tags.some((t) => t[0] === n && f[`#${n}`]!.includes(t[1]))
  );

class FakeRelay {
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
    if (type !== 'REQ') return;
    // Later than the cache's answer, as on a real connection.
    setTimeout(() => {
      for (const e of stored.filter((s) => filters.some((f) => matches(s, f))))
        this.onmessage?.({ data: JSON.stringify(['EVENT', id, e]) });
      this.onmessage?.({ data: JSON.stringify(['EOSE', id]) });
    }, 20);
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
}

const ann = generateSecretKey();
const sign = (key: Uint8Array, kind: number, tags: string[][], content = ''): NostrEvent =>
  JSON.parse(
    JSON.stringify(finalizeEvent({ kind, created_at: 1_760_000_000, tags, content }, key))
  );
const root = sign(ann, 1, [], 'root');
const reply = sign(ann, 1, [['e', root.id, '', 'root']], 'from Ann');
const request = sign(ann, 5, [
  ['e', reply.id],
  ['e', root.id]
]);

describe('a thread opened twice, with the browser cache', () => {
  beforeEach(() => {
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('WebSocket', FakeRelay);
  });
  afterEach(() => (stored = []));

  async function open(ndk: NDK) {
    const event = { ...root, tags: root.tags } as unknown as NDKEvent;
    const replies: { id: string; pubkey: string; cached: boolean }[] = [];
    let signers: DeletionSigners = new Map();
    const sub = ndk.subscribe(createCommentFilter(event), { closeOnEose: false });
    // A copy from the cache has no signature.
    sub.on('event', (e: NDKEvent) => replies.push({ id: e.id, pubkey: e.pubkey, cached: !e.sig }));
    const deletions = watchDeletionRequests(ndk, event, (next) => (signers = next));
    await new Promise((r) => setTimeout(r, 400));
    sub.stop();
    deletions?.stop();
    return { replies, shown: replies.filter((r) => !isDeletedByAuthor(signers, r)).length };
  }

  async function twice() {
    // The cast is the one in nostr.ts: the adapter brings its own copy of NDK's types.
    const cacheAdapter = new NDKCacheAdapterDexie({ dbName: `t${Math.random()}` }) as any;
    const ndk = new NDK({ explicitRelayUrls: ['wss://relay.example/'], cacheAdapter });
    await ndk.connect(500);
    const visits = [await open(ndk), await open(ndk)];
    // Otherwise the second visit shows nothing about the cache.
    expect(visits.map((v) => v.replies.map((r) => r.cached))).toEqual([[false], [true]]);
    return visits.map((v) => v.shown);
  }

  it("keeps a reply hidden after its author's request", async () => {
    stored = [reply, request];
    expect(await twice()).toEqual([0, 0]);
  });
});
