import { describe, expect, it, vi } from 'vitest';
import { useWebSocketImplementation, type SimplePool } from 'nostr-tools/pool';
import { BLOCKED_PUBKEYS } from '../blockedAccounts';
import { shownBookmarks } from './bookmarks';
import { fetchChatPage } from './chat';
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

/** A stream pool whose one relay holds `stored`: newest first, up to `limit`. */
function poolOver(stored: NostrEventLike[]): SimplePool {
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
      const [type, sub, filter] = JSON.parse(raw);
      if (type !== 'REQ') return;
      const page = stored
        .filter((e) => filter.kinds.includes(e.kind) && e.created_at <= (filter.until ?? Infinity))
        .sort((x, y) => y.created_at - x.created_at)
        .slice(0, filter.limit);
      setTimeout(() => {
        for (const e of page) this.onmessage?.({ data: JSON.stringify(['EVENT', sub, e]) });
        this.onmessage?.({ data: JSON.stringify(['EOSE', sub]) });
      });
    }
    close() {}
  }
  useWebSocketImplementation(Relay);
  return createStreamPool();
}

describe('stream relay connections', () => {
  it("drop a blocked account's streams, chat and profile, and keep everyone else's", async () => {
    const kinds = [30311, 1311, 0];
    const pool = poolOver(
      [BLOCKED, COOK].flatMap((pubkey) => kinds.map((kind) => event({ pubkey, kind })))
    );
    const got = await pool.querySync(['wss://relay.example.com'], { kinds }, { maxWait: 1000 });
    expect(got.map((e) => [e.pubkey, e.kind]).sort()).toEqual(
      kinds.map((kind) => [COOK, kind]).sort()
    );
  });
});

describe('older chat messages', () => {
  const STREAM = `30311:${COOK}:dinner`;
  /** `count` messages a second apart, newest first; `blocked` says whose are blocked. */
  const chat = (count: number, blocked: (i: number) => boolean) =>
    Array.from({ length: count }, (_, i) =>
      event({ pubkey: blocked(i) ? BLOCKED : COOK, created_at: NOW - i, tags: [['a', STREAM]] })
    );

  /** Load older messages until there are none, as the viewer's button does. */
  async function readAll(stored: NostrEventLike[]) {
    const pool = poolOver(stored);
    const ids = new Set<string>();
    let next: number | null | undefined;
    for (let page = 0; next !== null && page < 30; page++) {
      const got = await fetchChatPage({
        pool,
        sources: ['wss://relay.example.com'],
        address: STREAM,
        signal: new AbortController().signal,
        until: next
      });
      for (const e of got.events) ids.add(e.id);
      next = got.next;
    }
    expect(next).toBeNull();
    return ids;
  }

  const cases: [string, number, (i: number) => boolean][] = [
    ['one blocked message near the newest', 200, (i) => i === 3],
    ['a whole page of blocked messages', 200, (i) => i >= 50 && i < 110],
    ['more blocked messages than one load walks through', 400, (i) => i < 260],
    ['a blocked message as the oldest on a page', 200, (i) => i === 49]
  ];
  for (const [name, count, blocked] of cases) {
    it(`all load past ${name}`, async () => {
      const stored = chat(count, blocked);
      const others = stored.filter((e) => e.pubkey === COOK).map((e) => e.id);
      expect([...(await readAll(stored))].sort()).toEqual(others.sort());
    });
  }
});

describe('saved streams', () => {
  it('leave out what a blocked account published or hosts, without unsaving it', () => {
    const saved = (author: string, host: string | null) => ({
      key: `30311:${author}:dinner`,
      url: null,
      title: 'Made-up dinner',
      image: null,
      host,
      relays: []
    });
    const video = { ...saved(COOK, null), key: 'url:https://cdn.example.com/live.m3u8' };
    const list = [saved(BLOCKED, null), saved(SERVICE, BLOCKED), saved(SERVICE, COOK), video];
    expect(shownBookmarks(list)).toEqual(list.slice(2));
    expect(list).toHaveLength(4);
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
