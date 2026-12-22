import { describe, expect, it, vi } from 'vitest';
import { useWebSocketImplementation, type SimplePool } from 'nostr-tools/pool';
import { BLOCKED_PUBKEYS } from '../blockedAccounts';
import { StreamDirectory } from './directory';
import { fetchStreamItem } from './fetch';
import { createStreamPool } from './relayPage';
import type { NostrEventLike } from './types';

// Made-up events aren't signed; signature checking isn't what is tested here.
vi.mock('nostr-tools/pure', async () => ({
  ...((await vi.importActual('nostr-tools/pure')) as object),
  verifyEvent: () => true
}));

const NOW = 1_700_000_000;
const SERVICE = 'a'.repeat(64);
const COOK = 'b'.repeat(64);
const [BLOCKED] = BLOCKED_PUBKEYS;

let serial = 0;
const event = (over: Partial<NostrEventLike>): NostrEventLike => ({
  id: (++serial).toString(16).padStart(64, '0'),
  pubkey: COOK,
  created_at: NOW,
  kind: 1311,
  tags: [],
  content: 'made-up',
  sig: 'f'.repeat(128),
  ...over
});
/** A stream published by a service, for `host`. */
const stream = (host: string, over: Partial<NostrEventLike> = {}, status = 'live') =>
  event({
    kind: 30311,
    pubkey: SERVICE,
    tags: [
      ['d', 'dinner'],
      ['status', status],
      ['streaming', 'https://cdn.example.com/live.m3u8'],
      ['recording', 'https://cdn.example.com/replay.m3u8'],
      ['title', 'Made-up dinner'],
      ['p', host, '', 'Host']
    ],
    ...over
  });

describe('stream relay connections', () => {
  it("drop a blocked account's streams, chat and profile, and keep everyone else's", async () => {
    const kinds = [30311, 1311, 0];
    const sent = [BLOCKED, COOK].flatMap((pubkey) => kinds.map((kind) => event({ pubkey, kind })));
    class Relay {
      static OPEN = 1;
      readyState = 1;
      onopen?: () => void;
      onclose?: () => void;
      onmessage?: (m: { data: string }) => void;
      constructor() {
        setTimeout(() => this.onopen?.());
      }
      send(raw: string) {
        const [type, sub] = JSON.parse(raw);
        if (type !== 'REQ') return;
        setTimeout(() => {
          for (const e of sent) this.onmessage?.({ data: JSON.stringify(['EVENT', sub, e]) });
          this.onmessage?.({ data: JSON.stringify(['EOSE', sub]) });
        });
      }
      close() {}
    }
    useWebSocketImplementation(Relay);
    const pool = createStreamPool();
    const got = await pool.querySync(['wss://relay.example.com'], { kinds }, { maxWait: 1000 });
    expect(got.map((e) => [e.pubkey, e.kind]).sort()).toEqual(
      kinds.map((kind) => [COOK, kind]).sort()
    );
  });
});

describe('a stream a service publishes for a blocked host', () => {
  const lists = (d: StreamDirectory) => [d.live(NOW), d.upcoming(NOW), d.past()].flat();

  it('is in none of the lists', () => {
    for (const status of ['live', 'planned', 'ended']) {
      const blocked = new StreamDirectory();
      blocked.accept(stream(BLOCKED, {}, status), NOW);
      expect([status, lists(blocked).length]).toEqual([status, 0]);
      const cook = new StreamDirectory();
      cook.accept(stream(COOK, {}, status), NOW);
      expect([status, lists(cook).length]).toEqual([status, 1]);
    }
  });

  it('is not replaced by an older announcement that names no host', () => {
    const directory = new StreamDirectory();
    directory.accept(stream(BLOCKED), NOW);
    directory.accept(stream(SERVICE, { created_at: NOW - 60 }), NOW);
    expect(lists(directory)).toEqual([]);
  });

  it("can't be opened by its link", async () => {
    const open = (...events: NostrEventLike[]) =>
      fetchStreamItem({ querySync: async () => events } as unknown as SimplePool, [], {
        pubkey: SERVICE,
        identifier: 'dinner'
      });
    expect(await open(stream(BLOCKED))).toBeNull();
    expect(await open(stream(SERVICE, { created_at: NOW - 60 }), stream(BLOCKED))).toBeNull();
    expect((await open(stream(COOK)))?.item.host).toBe(COOK);
  });
});
