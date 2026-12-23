import { describe, it, expect, vi, beforeEach } from 'vitest';

const published: { tags: string[][]; created_at: number; content: string; to: string[] }[] = [];
/** The member's cached relay list: write relays, [] for an empty one, null for none. */
const cache = vi.hoisted(() => ({ write: null as string[] | null }));
const signer = { pubkey: 'a'.repeat(64) };
vi.mock('$lib/relayListCache', () => ({
  normalizeRelayUrl: (u: string) => u,
  relayListCache: { get: async () => cache.write && { read: [], write: cache.write } }
}));
vi.mock('$lib/nostr', () => ({ getCurrentRelays: () => ['wss://nos.lol', 'wss://nostr.wine'] }));
vi.mock('@nostr-dev-kit/ndk', () => ({
  NDKNip07Signer: class {},
  NDKPrivateKeySigner: class {},
  NDKRelaySet: class {
    constructor(readonly relays: Set<{ url: string }>) {}
    get size() {
      return this.relays.size;
    }
  },
  NDKEvent: class {
    kind = 0;
    content = '';
    tags: string[][] = [];
    created_at?: number;
    pubkey = '';
    async sign() {
      this.pubkey = signer.pubkey;
    }
    on() {}
    off() {}
    async publish(set: { relays: Set<{ url: string }> }) {
      published.push({
        tags: this.tags,
        created_at: this.created_at!,
        content: this.content,
        to: [...set.relays].map((r) => r.url)
      });
    }
  }
}));

import {
  updateFollows,
  readFollowLists,
  resetPublishedForTests,
  FollowSafetyError,
  type QueryRelay
} from './followUpdate';
import { resetSeenForTests, type ContactList } from './followSafety';
import type { QueryList } from './savedList';

const ME = 'a'.repeat(64);
const PURPLE = 'wss://purplepag.es';
const OWN = ['wss://puravida.nostr.land', 'wss://pyramid.fiatjaf.com'];
const APP = ['wss://nos.lol', 'wss://nostr.wine'];
const NDK = { pool: { getRelay: (url: string) => ({ url }) } } as never;
const list = (created_at: number, n: number): ContactList => ({
  id: `l${created_at}`,
  created_at,
  tags: Array.from({ length: n }, (_, i) => ['p', `f${i}`]),
  content: ''
});
const NEW = list(1_790_000_000, 1096); // Sep 30 (purplepag, puravida)
const OLD = list(1_768_000_000, 978); // Jan (nostr.wine)

/** Seth's relays as measured 2026-10-07, with optional delays and failures. */
function relays(
  o: { purpleDelay?: number; down?: string[]; purpleList?: ContactList | null } = {}
): QueryRelay {
  return async (url) => {
    if (o.down?.includes(url)) return { url, ok: false, list: null };
    if (url === 'wss://purplepag.es') {
      if (o.purpleDelay) await new Promise((r) => setTimeout(r, o.purpleDelay));
      return { url, ok: true, list: o.purpleList === undefined ? NEW : o.purpleList };
    }
    if (url === 'wss://puravida.nostr.land') return { url, ok: true, list: NEW };
    if (url === 'wss://nostr.wine') return { url, ok: true, list: OLD };
    return { url, ok: true, list: null };
  };
}

beforeEach(() => {
  published.length = 0;
  signer.pubkey = ME;
  cache.write = OWN;
  resetSeenForTests();
  resetPublishedForTests();
});

describe('updateFollows', () => {
  it('normal add: reads every relay, adds one to the newest list (1096 → 1097)', async () => {
    const f = await updateFollows(NDK, ME, { add: ['someone'] }, relays());
    expect(f.size).toBe(1097);
    expect(published).toHaveLength(1);
    expect(published[0].tags.filter((t) => t[0] === 'p')).toHaveLength(1097);
    expect(published[0].created_at).toBeGreaterThan(NEW.created_at);
  });

  it('waits for a slow purplepag (4 s) instead of settling for the older list', async () => {
    vi.useFakeTimers();
    try {
      const p = updateFollows(NDK, ME, { add: ['someone'] }, relays({ purpleDelay: 4000 }));
      await vi.advanceTimersByTimeAsync(4000);
      await p;
      expect(published[0].tags.filter((t) => t[0] === 'p')).toHaveLength(1097);
    } finally {
      vi.useRealTimers();
    }
  });

  it('no answers: refuses with a clear error and publishes nothing', async () => {
    const all = [
      'wss://purplepag.es',
      'wss://puravida.nostr.land',
      'wss://pyramid.fiatjaf.com',
      'wss://nos.lol',
      'wss://nostr.wine'
    ];
    await expect(
      updateFollows(NDK, ME, { add: ['x'] }, relays({ down: all }))
    ).rejects.toBeInstanceOf(FollowSafetyError);
    expect(published).toHaveLength(0);
  });

  it('stale older list: after seeing Sep 30’s 1096, a read that only finds January’s 978 refuses', async () => {
    await readFollowLists(ME, relays()); // this session saw 1096
    const staleOnly: QueryRelay = async (url) =>
      url === 'wss://nostr.wine' || url === 'wss://purplepag.es'
        ? { url, ok: true, list: OLD }
        : { url, ok: true, list: null };
    const err = await updateFollows(NDK, ME, { add: ['x'] }, staleOnly).catch((e) => e);
    expect(err).toBeInstanceOf(FollowSafetyError);
    expect(err.reason).toBe('stale');
    expect(published).toHaveLength(0);
  });

  it('two unfollows in a row: the second isn’t refused as "smaller" than the first’s baseline', async () => {
    let current = NEW;
    const live: QueryRelay = async (url) => ({
      url,
      ok: true,
      list: url === 'wss://purplepag.es' ? current : null
    });
    await updateFollows(NDK, ME, { remove: ['f1'] }, live);
    current = { ...current, created_at: published[0].created_at, tags: published[0].tags };
    await updateFollows(NDK, ME, { remove: ['f2'] }, live);
    expect(published).toHaveLength(2);
    expect(published[1].tags.filter((t) => t[0] === 'p')).toHaveLength(1094);
  });

  it('two quick follows from different buttons: both land (second builds on the first)', async () => {
    // Relays keep serving the Sep 30 list: the first publish hasn't reached them yet.
    const [a, b] = await Promise.all([
      updateFollows(NDK, ME, { add: ['one'] }, relays()),
      updateFollows(NDK, ME, { add: ['two'] }, relays())
    ]);
    expect(published).toHaveLength(2);
    const last = published[1].tags.filter((t) => t[0] === 'p').map((t) => t[1]);
    expect(last).toHaveLength(1098);
    expect(last).toContain('one');
    expect(last).toContain('two');
    expect(published[1].created_at).toBeGreaterThan(published[0].created_at);
    expect(a.size).toBe(1097);
    expect(b.size).toBe(1098);
  });

  it('a failed edit does not block the next one in the queue', async () => {
    const down: QueryRelay = async (url) => ({ url, ok: false, list: null });
    const first = updateFollows(NDK, ME, { add: ['x'] }, down);
    const second = updateFollows(NDK, ME, { add: ['y'] }, relays());
    await expect(first).rejects.toBeInstanceOf(FollowSafetyError);
    expect((await second).size).toBe(1097);
  });

  it('account switched during the read: signs as someone else → publishes nothing', async () => {
    signer.pubkey = 'b'.repeat(64);
    await expect(updateFollows(NDK, ME, { add: ['x'] }, relays())).rejects.toThrow(
      /account changed/
    );
    expect(published).toHaveLength(0);
  });
});

describe("the member's own relays", () => {
  const follows = (i = 0) => published[i].tags.filter((t) => t[0] === 'p').length;
  /** Kind 3 answers: what each relay has, or 'down'. */
  const lists =
    (has: Record<string, ContactList | 'down'>, asked: string[] = []): QueryRelay =>
    async (url) => {
      asked.push(url);
      const a = has[url];
      return a === 'down' ? { url, ok: false, list: null } : { url, ok: true, list: a ?? null };
    };
  /** Kind 10002 answers: the write relays each relay lists, or 'down'. */
  const relayLists =
    (has: Record<string, string[] | 'down'>, asked: string[] = []): QueryList =>
    async (url) => {
      asked.push(url);
      const a = has[url];
      if (a === 'down') return { url, ok: false, list: null };
      const list = a && { pubkey: account, created_at: 1, tags: a.map((u) => ['r', u]) };
      return { url, ok: true, list: list ?? null };
    };
  // The lookup remembers an account for the page load: a new one per test.
  let account = '';
  let n = 0;
  beforeEach(() => {
    account = signer.pubkey = (++n).toString(16).padStart(64, '0');
  });
  const follow = (kind3: QueryRelay, kind10002?: QueryList) =>
    updateFollows(NDK, account, { add: ['x'] }, kind3, kind10002);

  it('an empty stored relay list is looked up: their own relay is read and written', async () => {
    cache.write = [];
    await follow(
      lists({ [OWN[0]]: NEW, [PURPLE]: OLD, [APP[0]]: OLD }),
      relayLists({ [PURPLE]: OWN })
    );
    expect(follows()).toBe(1097);
    expect(published[0].to).toEqual(expect.arrayContaining([...OWN, PURPLE, ...APP]));
  });

  it('refuses when their relays are not known, and reads nothing', async () => {
    const asked: string[] = [];
    for (const write of [null, []]) {
      cache.write = write;
      await expect(
        follow(lists({ [PURPLE]: OLD }, asked), relayLists({ [PURPLE]: 'down', [APP[0]]: 'down' }))
      ).rejects.toMatchObject({ reason: 'incomplete' });
    }
    expect(asked).toEqual([]);
    expect(published).toHaveLength(0);
  });

  it('refuses when their own relay is down and purplepag.es has an older list', async () => {
    cache.write = [OWN[0]];
    await expect(follow(lists({ [OWN[0]]: 'down', [PURPLE]: OLD }))).rejects.toMatchObject({
      reason: 'incomplete'
    });
    expect(published).toHaveLength(0);
  });

  it('publishes to exactly the relays it read, also when the stored list changes meanwhile', async () => {
    cache.write = [OWN[0]];
    const asked: string[] = [];
    const read = lists({ [OWN[0]]: NEW }, asked);
    await follow(async (...a) => {
      cache.write = [OWN[1]];
      return read(...a);
    });
    expect(published[0].to).toEqual(asked);
    expect(published[0].to).toContain(OWN[0]);
    expect(published[0].to).not.toContain(OWN[1]);
  });

  it('a member with no relay list can still follow, with a list or without one', async () => {
    cache.write = null;
    await follow(lists({ [PURPLE]: NEW }), relayLists({}));
    expect(follows()).toBe(1097);

    account = signer.pubkey = 'f'.repeat(64);
    await follow(lists({}), relayLists({}));
    expect(follows(1)).toBe(1);
  });

  it('refuses a "none" that purplepag.es was not part of, and asks again next time', async () => {
    cache.write = [];
    // purplepag.es misses the relay-list question and answers the next one.
    const kind3 = lists({ [OWN[0]]: NEW, [PURPLE]: OLD });
    await expect(follow(kind3, relayLists({ [PURPLE]: 'down' }))).rejects.toMatchObject({
      reason: 'incomplete'
    });
    expect(published).toHaveLength(0);

    await follow(kind3, relayLists({ [PURPLE]: OWN }));
    expect(follows()).toBe(1097);
    expect(published[0].to).toContain(OWN[0]);
  });

  it('does not ask again after a "none" from purplepag.es', async () => {
    cache.write = [];
    const asked: string[] = [];
    await follow(lists({}), relayLists({}, asked));
    asked.length = 0;
    await follow(lists({}), relayLists({}, asked));
    expect(asked).toEqual([]);
  });
});
