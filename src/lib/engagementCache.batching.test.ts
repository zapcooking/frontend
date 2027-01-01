import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { get } from 'svelte/store';

/**
 * Engagement batching — externally observable behaviour of the per-note
 * event queue: counts, loading state, cache persistence and lifecycle.
 * Store updates and cache writes are counted through a store subscriber
 * and a localStorage spy; relays are a mocked NDK subscription; time is
 * fake so the ~250ms flush and the 5s/10s completion timeouts are driven
 * explicitly.
 */

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('@nostr-dev-kit/ndk', () => ({
  default: class NDK {},
  NDKRelaySet: { fromRelayUrls: () => ({}) },
  NDKRelayStatus: { DISCONNECTED: 1, CONNECTING: 4, CONNECTED: 5, AUTHENTICATED: 8 }
}));
const countQuery = vi.hoisted(() => ({
  pending: null as null | { resolve: (v: unknown) => void },
  getEngagementCounts: vi.fn(
    () =>
      new Promise((resolve) => {
        countQuery.pending = { resolve };
      })
  ),
  batchFetchFromServerAPI: vi.fn(async () => new Map())
}));
vi.mock('./countQuery', () => ({
  getEngagementCounts: countQuery.getEngagementCounts,
  batchFetchFromServerAPI: countQuery.batchFetchFromServerAPI
}));

import {
  fetchEngagement,
  batchFetchEngagement,
  getEngagementStore,
  cleanupEngagement,
  clearAllEngagementCaches,
  refreshEngagement,
  getEngagementStats,
  trackOptimisticReaction,
  trackOptimisticRepost,
  clearOptimisticReaction,
  clearOptimisticRepost,
  loadOwnReactions,
  optimisticZapUpdate,
  type EngagementData
} from './engagementCache';
import { mutedAuthors } from './mutedAuthors';
import { countsAccount } from './countsAccount';

// ── localStorage stub whose entries are enumerable own properties, so
// clearAllEngagementCaches' Object.keys(localStorage) scan works.
const writes: Array<{ key: string; value: string; at: number }> = [];
function makeStorage() {
  const store: Record<string, string> = {};
  const define = (name: string, fn: (...a: string[]) => unknown) =>
    Object.defineProperty(store, name, { value: fn, enumerable: false, writable: true });
  define('getItem', (k) => (k in store ? store[k] : null));
  define('setItem', (k, v) => {
    store[k] = String(v);
    writes.push({ key: k, value: String(v), at: Date.now() });
  });
  define('removeItem', (k) => {
    delete store[k];
  });
  define('clear', () => {
    for (const k of Object.keys(store)) delete store[k];
  });
  return store;
}
const cacheWrites = (id: string) => writes.filter((w) => w.key === `engagement_${id}`);
const persisted = (id: string) => {
  const w = cacheWrites(id);
  return w.length ? (JSON.parse(w[w.length - 1].value) as {
    reactions: { count: number; groups: Array<{ emoji: string; count: number }> };
    comments: number;
    reposts: number;
    zaps: { amount: number; count: number };
    timestamp: number;
  }) : null;
};

// ── mocked NDK subscriptions
type Handler = (...args: unknown[]) => void;
function makeSub() {
  const handlers = new Map<string, Handler[]>();
  return {
    on(name: string, cb: Handler) {
      handlers.set(name, [...(handlers.get(name) ?? []), cb]);
    },
    emit(name: string, ...args: unknown[]) {
      for (const cb of handlers.get(name) ?? []) cb(...args);
    },
    stop: vi.fn()
  };
}
type FakeSub = ReturnType<typeof makeSub>;
let subs: FakeSub[] = [];
let mockRelayStatus = 5;
const mockRelayConnect = vi.fn(async () => {});
const ndk = {
  pool: { getRelay: () => ({ connectivity: { status: mockRelayStatus }, connect: mockRelayConnect }) },
  explicitRelayUrls: [] as string[],
  subscribe: vi.fn((filter: unknown, opts: unknown) => {
    const s = makeSub();
    (s as FakeSub & { filter: unknown; opts: unknown }).filter = filter;
    (s as FakeSub & { filter: unknown; opts: unknown }).opts = opts;
    subs.push(s);
    return s;
  })
} as never;

// ── event factories (NDKEvent-shaped plain objects)
const USER = 'user-pubkey';
let seq = 0;
const nextId = (p = 'ev') => `${p}-${++seq}`;
const reaction = (target: string, pubkey: string, content = '+', id = nextId('r')) => ({
  id, kind: 7, pubkey, content, created_at: 1_700_000_000, tags: [['e', target], ['p', 'author']]
});
const repost = (target: string, pubkey: string, id = nextId('rp')) => ({
  id, kind: 6, pubkey, content: '', created_at: 1_700_000_000, tags: [['e', target]]
});
const comment = (target: string, pubkey: string, id = nextId('c')) => ({
  id, kind: 1, pubkey, content: 'nice', created_at: 1_700_000_000, tags: [['e', target]]
});
const zap = (target: string, zapper: string, sats: number, id = nextId('z')) => ({
  id, kind: 9735, pubkey: 'lnurl-service', content: '', created_at: 1_700_000_000,
  tags: [
    ['e', target],
    ['description', JSON.stringify({ pubkey: zapper, content: 'zap!', tags: [['amount', String(sats * 1000)]] })]
  ]
});

// ── store observation
function observe(id: string) {
  const store = getEngagementStore(id);
  let updates = -1; // subscribe() fires once immediately
  const unsub = store.subscribe(() => updates++);
  return {
    get updates() {
      return updates;
    },
    get data(): EngagementData {
      return get(store);
    },
    unsub
  };
}

const emitAll = (sub: FakeSub, events: object[]) => events.forEach((e) => sub.emit('event', e));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-05T12:00:00Z'));
  vi.stubGlobal('localStorage', makeStorage());
  writes.length = 0;
  subs = [];
  seq = 0;
  mockRelayStatus = 5;
  mockRelayConnect.mockClear();
  countQuery.pending = null;
  countQuery.getEngagementCounts.mockClear();
  countQuery.batchFetchFromServerAPI.mockReset();
  countQuery.batchFetchFromServerAPI.mockResolvedValue(new Map());
  clearAllEngagementCaches();
  countsAccount.set(USER);
  writes.length = 0;
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  clearAllEngagementCaches();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('single-note subscription (fetchEngagement)', () => {
  it('a burst of 100 unique events plus duplicate deliveries: one periodic update/write, one completion update/write', async () => {
    const id = 'note-a';
    const obs = observe(id);
    await fetchEngagement(ndk, id, USER);
    expect(subs).toHaveLength(1);
    const sub = subs[0];
    const updatesBefore = obs.updates;
    writes.length = 0;

    const burst = Array.from({ length: 100 }, (_, i) => reaction(id, `pk-${i}`, '+'));
    emitAll(sub, burst);
    emitAll(sub, burst.slice(0, 20)); // relay re-delivers the same ids
    // same users, same emoji, new ids: reaction-pair dedup
    emitAll(sub, Array.from({ length: 5 }, (_, i) => reaction(id, `pk-${i}`, '+')));

    // Nothing applied synchronously; the UI is not re-rendered per event.
    expect(obs.updates - updatesBefore).toBe(0);
    expect(obs.data.reactions.count).toBe(0);
    expect(cacheWrites(id)).toHaveLength(0);

    vi.advanceTimersByTime(250);
    expect(obs.updates - updatesBefore).toBe(1);
    expect(cacheWrites(id)).toHaveLength(1);
    expect(obs.data.reactions.count).toBe(100);
    expect(obs.data.reactions.groups).toEqual([{ emoji: '❤️', count: 100, userReacted: false }]);
    expect(obs.data.loading).toBe(true);

    vi.advanceTimersByTime(100);
    sub.emit('eose');
    expect(obs.updates - updatesBefore).toBe(2);
    expect(cacheWrites(id)).toHaveLength(2);
    expect(obs.data.loading).toBe(false);
    expect(obs.data.lastFetched).toBe(Date.now());
    const saved = persisted(id)!;
    expect(saved.reactions.count).toBe(100);
    expect(saved.timestamp).toBe(Date.now());
    expect(saved.timestamp).toBeGreaterThan(cacheWrites(id)[0].at);

    // The persistent subscription stays open after EOSE.
    expect(sub.stop).not.toHaveBeenCalled();
    expect(getEngagementStats().persistentSubscriptionCount).toBe(1);
    obs.unsub();
  });

  it('EOSE before the periodic flush: correct final counts with exactly one update and one write', async () => {
    const id = 'note-b';
    const obs = observe(id);
    await fetchEngagement(ndk, id, USER);
    const sub = subs[0];
    const before = obs.updates;
    writes.length = 0;

    emitAll(sub, Array.from({ length: 100 }, (_, i) => reaction(id, `pk-${i}`, i % 2 ? '🔥' : '+')));
    sub.emit('eose');

    expect(obs.updates - before).toBe(1);
    expect(cacheWrites(id)).toHaveLength(1);
    expect(obs.data.reactions.count).toBe(100);
    expect(obs.data.loading).toBe(false);
    expect(persisted(id)!.reactions.count).toBe(100);

    // The queue is empty: the timer tick must not update or write again.
    vi.advanceTimersByTime(1000);
    expect(obs.updates - before).toBe(1);
    expect(cacheWrites(id)).toHaveLength(1);
    obs.unsub();
  });

  it('mixed reactions, reposts, comments and zap receipts are counted correctly', async () => {
    const id = 'note-c';
    const obs = observe(id);
    await fetchEngagement(ndk, id, USER);
    const sub = subs[0];

    emitAll(sub, [
      reaction(id, 'p1', '+'),
      reaction(id, 'p2', '🔥'),
      reaction(id, 'p2', '🔥'), // same user + emoji, new id → pair dedup
      reaction(id, 'p3', ':custom:'), // unrenderable shortcode → skipped
      repost(id, 'p1'),
      repost(id, 'p4'),
      comment(id, 'p5'),
      comment('some-other-note', 'p6'), // not a reply to this note
      zap(id, 'p7', 21),
      zap(id, 'p8', 100),
      zap(id, 'p7', 9) // same zapper again → aggregated
    ]);
    sub.emit('eose');

    const d = obs.data;
    expect(d.reactions.count).toBe(2);
    expect(d.reactions.groups.map((g) => [g.emoji, g.count])).toEqual([['❤️', 1], ['🔥', 1]]);
    expect(d.reposts.count).toBe(2);
    expect(d.comments.count).toBe(1);
    expect(d.zaps.count).toBe(3);
    expect(d.zaps.totalAmount).toBe(130_000); // millisats
    expect(d.zaps.topZappers.map((z) => [z.pubkey, z.amount])).toEqual([['p8', 100], ['p7', 30]]);
    const saved = persisted(id)!;
    expect([saved.reactions.count, saved.reposts, saved.comments, saved.zaps.count, saved.zaps.amount]).toEqual([
      2, 2, 1, 3, 130_000
    ]);
    obs.unsub();
  });

  it('optimistic reaction/repost/zap are reconciled when the relay echoes them back', async () => {
    const id = 'note-d';
    const obs = observe(id);
    await fetchEngagement(ndk, id, USER);
    const sub = subs[0];
    const before = obs.updates;

    // Optimistic zap updates the UI immediately (not queued) and persists.
    optimisticZapUpdate(id, 21_000, USER, 'great');
    expect(obs.updates - before).toBe(1);
    expect(obs.data.zaps).toMatchObject({ count: 1, totalAmount: 21_000, userZapped: true });
    expect(persisted(id)!.zaps.count).toBe(1);

    trackOptimisticReaction(id, '❤️', USER);
    trackOptimisticRepost(id, USER);

    emitAll(sub, [
      reaction(id, USER, '+'), // echo of our optimistic reaction → not counted
      repost(id, USER), // echo of our optimistic repost → not counted
      zap(id, USER, 21), // real receipt for the optimistic zap → replaces, no double count
      reaction(id, 'other', '+'),
      zap(id, 'other', 5)
    ]);
    sub.emit('eose');

    const d = obs.data;
    expect(d.reactions.count).toBe(1);
    expect(d.reposts.count).toBe(0);
    expect(d.zaps.count).toBe(2);
    expect(d.zaps.totalAmount).toBe(26_000);
    expect(d.zaps.userZapped).toBe(true);
    expect(persisted(id)!.zaps).toMatchObject({ count: 2, amount: 26_000 });
    obs.unsub();
  });

  it('timeout without EOSE after the queue was already flushed still finalizes and persists once', async () => {
    const id = 'note-e';
    const obs = observe(id);
    await fetchEngagement(ndk, id, USER);
    const sub = subs[0];
    const before = obs.updates;
    writes.length = 0;

    emitAll(sub, [reaction(id, 'p1'), comment(id, 'p2'), zap(id, 'p3', 10)]);
    vi.advanceTimersByTime(250); // periodic flush empties the queue
    expect(obs.updates - before).toBe(1);
    expect(cacheWrites(id)).toHaveLength(1);
    const periodicTs = persisted(id)!.timestamp;
    expect(obs.data.loading).toBe(true);

    vi.advanceTimersByTime(5000 - 250); // subscription timeout, no EOSE
    expect(obs.updates - before).toBe(2);
    expect(cacheWrites(id)).toHaveLength(2);
    const d = obs.data;
    expect(d.loading).toBe(false);
    expect(d.lastFetched).toBe(Date.now());
    const saved = persisted(id)!;
    expect(saved.timestamp).toBeGreaterThan(periodicTs);
    expect(saved.timestamp).toBe(Date.now());
    expect([saved.reactions.count, saved.comments, saved.zaps.count]).toEqual([
      d.reactions.count, d.comments.count, d.zaps.count
    ]);

    // Late EOSE after the timeout: no second finalization.
    sub.emit('eose');
    vi.advanceTimersByTime(1000);
    expect(obs.updates - before).toBe(2);
    expect(cacheWrites(id)).toHaveLength(2);
    obs.unsub();
  });

  it('EOSE cancels the timeout fallback so it cannot finalize a second time', async () => {
    const id = 'note-f';
    const obs = observe(id);
    await fetchEngagement(ndk, id, USER);
    const before = obs.updates;
    writes.length = 0;
    subs[0].emit('eose');
    expect(obs.updates - before).toBe(1);
    vi.advanceTimersByTime(10_000);
    expect(obs.updates - before).toBe(1);
    expect(cacheWrites(id)).toHaveLength(1);
    obs.unsub();
  });

  it('realtime arrivals after completion are applied on the next flush and persisted', async () => {
    const id = 'note-g';
    const obs = observe(id);
    await fetchEngagement(ndk, id, USER);
    const sub = subs[0];
    sub.emit('eose');
    const before = obs.updates;
    writes.length = 0;

    sub.emit('event', zap(id, 'late', 42));
    sub.emit('event', reaction(id, 'late', '+'));
    expect(obs.updates - before).toBe(0);
    vi.advanceTimersByTime(250);
    expect(obs.updates - before).toBe(1);
    expect(cacheWrites(id)).toHaveLength(1);
    expect(obs.data.zaps).toMatchObject({ count: 1, totalAmount: 42_000 });
    expect(obs.data.reactions.count).toBe(1);
    expect(obs.data.loading).toBe(false);
    expect(persisted(id)!.zaps.amount).toBe(42_000);
    obs.unsub();
  });

  it('NIP-45 counts that arrive while the subscription is still counting are ignored', async () => {
    const id = 'note-h';
    const obs = observe(id);
    await fetchEngagement(ndk, id, USER);
    const sub = subs[0];
    emitAll(sub, [reaction(id, 'p1'), reaction(id, 'p2')]);
    vi.advanceTimersByTime(250);
    expect(obs.data.reactions.count).toBe(2);

    countQuery.pending!.resolve({ reactions: 999, comments: 999, reposts: 999, zaps: 999 });
    await vi.advanceTimersByTimeAsync(0);
    expect(obs.data.reactions.count).toBe(2);
    expect(obs.data.comments.count).toBe(0);
    obs.unsub();
  });
});

describe('batch subscription (batchFetchEngagement)', () => {
  it('a burst across two notes: one completion update and write per note at EOSE', async () => {
    const a = 'batch-a';
    const b = 'batch-b';
    const oa = observe(a);
    const ob = observe(b);
    await batchFetchEngagement(ndk, [a, b], USER);
    expect(subs).toHaveLength(1);
    const sub = subs[0];
    expect((sub as FakeSub & { opts: { closeOnEose: boolean } }).opts.closeOnEose).toBe(true);
    const beforeA = oa.updates;
    const beforeB = ob.updates;
    writes.length = 0;

    const eventsA = Array.from({ length: 100 }, (_, i) => reaction(a, `pk-${i}`, '+'));
    const eventsB = [repost(b, 'p1'), zap(b, 'p2', 7), comment(b, 'p3')];
    emitAll(sub, eventsA);
    emitAll(sub, eventsB);
    emitAll(sub, eventsA.slice(0, 30)); // duplicates
    sub.emit('eose');

    expect(oa.updates - beforeA).toBe(1);
    expect(ob.updates - beforeB).toBe(1);
    expect(cacheWrites(a)).toHaveLength(1);
    expect(cacheWrites(b)).toHaveLength(1);
    expect(oa.data.reactions.count).toBe(100);
    expect(oa.data.loading).toBe(false);
    expect(ob.data).toMatchObject({ reposts: { count: 1 }, comments: { count: 1 }, loading: false });
    expect(ob.data.zaps).toMatchObject({ count: 1, totalAmount: 7_000 });
    expect(persisted(a)!.reactions.count).toBe(100);
    expect(persisted(b)!.zaps.amount).toBe(7_000);

    vi.advanceTimersByTime(1000);
    expect(oa.updates - beforeA).toBe(1);
    expect(cacheWrites(a)).toHaveLength(1);
    oa.unsub();
    ob.unsub();
  });

  it('batch timeout without EOSE persists the finalized counts, including a note whose queue is already empty', async () => {
    const a = 'batch-c';
    const b = 'batch-d';
    const oa = observe(a);
    const ob = observe(b);
    await batchFetchEngagement(ndk, [a, b], USER);
    const sub = subs[0];
    writes.length = 0;
    const beforeA = oa.updates;
    const beforeB = ob.updates;

    emitAll(sub, [reaction(a, 'p1'), reaction(a, 'p2')]);
    vi.advanceTimersByTime(250); // a flushed periodically; b never received anything
    expect(cacheWrites(a)).toHaveLength(1);
    expect(cacheWrites(b)).toHaveLength(0);
    const periodicTs = persisted(a)!.timestamp;

    vi.advanceTimersByTime(10_000 - 250); // batch timeout
    expect(oa.updates - beforeA).toBe(2);
    expect(ob.updates - beforeB).toBe(1);
    expect(cacheWrites(a)).toHaveLength(2);
    expect(cacheWrites(b)).toHaveLength(1);
    expect(oa.data.loading).toBe(false);
    expect(ob.data.loading).toBe(false);
    expect(persisted(a)).toMatchObject({ reactions: { count: 2 }, timestamp: Date.now() });
    expect(persisted(a)!.timestamp).toBeGreaterThan(periodicTs);
    expect(persisted(b)).toMatchObject({ reactions: { count: 0 }, timestamp: Date.now() });

    sub.emit('eose'); // late EOSE after timeout
    expect(oa.updates - beforeA).toBe(2);
    expect(cacheWrites(a)).toHaveLength(2);
    oa.unsub();
    ob.unsub();
  });
});

describe('overlapping subscriptions and lifecycle', () => {
  it('single-note and batch subscriptions receiving the same events count each once', async () => {
    const a = 'shared-a';
    const b = 'shared-b';
    const oa = observe(a);
    await fetchEngagement(ndk, a, USER);
    await batchFetchEngagement(ndk, [a, b], USER);
    expect(subs).toHaveLength(2);
    const [single, batch] = subs;

    const events = Array.from({ length: 10 }, (_, i) => reaction(a, `pk-${i}`, '+'));
    emitAll(single, events);
    emitAll(batch, events);
    emitAll(batch, [zap(a, 'z', 3)]);
    emitAll(single, [zap(a, 'z', 3, 'z-dup')]); // different id, same zapper → aggregated, not a dup
    vi.advanceTimersByTime(250);
    expect(oa.data.reactions.count).toBe(10);
    expect(oa.data.zaps.count).toBe(2);

    single.emit('eose');
    batch.emit('eose');
    expect(oa.data.reactions.count).toBe(10);
    expect(oa.data.loading).toBe(false);
    expect(persisted(a)!.reactions.count).toBe(10);
    oa.unsub();
  });

  it('rapid repeated fetches for one note share one dedup set and never double count', async () => {
    const id = 'rapid';
    const obs = observe(id);
    await fetchEngagement(ndk, id, USER);
    await fetchEngagement(ndk, id, USER); // second component mounts
    await fetchEngagement(ndk, id, USER);
    const events = [reaction(id, 'p1'), reaction(id, 'p2'), repost(id, 'p3')];
    for (const s of subs) emitAll(s, events);
    for (const s of subs) s.emit('eose');
    vi.advanceTimersByTime(250);
    expect(obs.data.reactions.count).toBe(2);
    expect(obs.data.reposts.count).toBe(1);
    expect(obs.data.loading).toBe(false);
    obs.unsub();
  });

  it('cleanupEngagement discards queued work; a stale timeout cannot finalize a replacement subscription', async () => {
    const id = 'cleanup';
    const obs = observe(id);
    await fetchEngagement(ndk, id, USER);
    const oldSub = subs[0];
    vi.advanceTimersByTime(1000); // old timeout is due at t+5000
    emitAll(oldSub, [reaction(id, 'p1'), reaction(id, 'p2')]); // queued, not yet flushed

    cleanupEngagement(id);
    expect(oldSub.stop).toHaveBeenCalled();
    writes.length = 0;
    const before = obs.updates;

    vi.advanceTimersByTime(250); // periodic flush: the queued events were discarded
    expect(obs.updates - before).toBe(0);
    expect(obs.data.reactions.count).toBe(0);
    expect(cacheWrites(id)).toHaveLength(0);

    // Replacement subscription for the same note (its timeout is due at t+6250).
    await fetchEngagement(ndk, id, USER);
    const newSub = subs[1];
    const afterStart = obs.updates;
    expect(obs.data.loading).toBe(true);

    vi.advanceTimersByTime(4000); // old subscription's timeout fires (stale)
    expect(obs.data.loading).toBe(true); // the replacement is still counting
    expect(obs.updates - afterStart).toBe(0);
    expect(cacheWrites(id)).toHaveLength(0);

    emitAll(newSub, [reaction(id, 'p9')]);
    newSub.emit('eose');
    expect(obs.data.loading).toBe(false);
    expect(obs.data.reactions.count).toBe(1);
    expect(cacheWrites(id)).toHaveLength(1);
    obs.unsub();
  });

  it('a stale EOSE from a cleaned-up subscription cannot finalize the replacement', async () => {
    const id = 'cleanup-eose';
    const obs = observe(id);
    await fetchEngagement(ndk, id, USER);
    const oldSub = subs[0];
    cleanupEngagement(id);
    await fetchEngagement(ndk, id, USER);
    const afterStart = obs.updates;
    writes.length = 0;

    oldSub.emit('event', reaction(id, 'stale'));
    oldSub.emit('eose');
    vi.advanceTimersByTime(250);
    expect(obs.data.loading).toBe(true);
    expect(obs.updates - afterStart).toBe(0);
    expect(cacheWrites(id)).toHaveLength(0);

    subs[1].emit('eose');
    expect(obs.data.loading).toBe(false);
    expect(cacheWrites(id)).toHaveLength(1);
    obs.unsub();
  });

  it('clearAllEngagementCaches cancels pending work and old callbacks do not recreate stores', async () => {
    const id = 'cleared';
    observe(id).unsub();
    await fetchEngagement(ndk, id, USER);
    const sub = subs[0];
    emitAll(sub, [reaction(id, 'p1'), zap(id, 'p2', 5)]);

    clearAllEngagementCaches();
    writes.length = 0;
    expect(getEngagementStats().storeCount).toBe(0);
    expect(sub.stop).toHaveBeenCalled();

    vi.advanceTimersByTime(250);
    sub.emit('event', reaction(id, 'p3'));
    sub.emit('eose');
    vi.advanceTimersByTime(10_000);
    expect(getEngagementStats().storeCount).toBe(0);
    expect(writes).toHaveLength(0);
  });
});

describe('Phase 1 correctness & resource hygiene', () => {
  it('only pre-connects relays whose NDKRelayStatus is below CONNECTED (5)', async () => {
    mockRelayStatus = 5; // NDKRelayStatus.CONNECTED
    await fetchEngagement(ndk, 'connected-note', USER);
    expect(mockRelayConnect).not.toHaveBeenCalled();

    mockRelayStatus = 1; // NDKRelayStatus.DISCONNECTED
    await fetchEngagement(ndk, 'disconnected-note', USER);
    expect(mockRelayConnect).toHaveBeenCalled();
  });

  it('reusing an active persistent subscription skips redundant getEngagementCounts calls', async () => {
    const id = 'reuse-sub-note';
    await fetchEngagement(ndk, id, USER);
    expect(countQuery.getEngagementCounts).toHaveBeenCalledTimes(1);

    // Advance past 30s freshness window (but still < 60s subIsYoung window)
    vi.advanceTimersByTime(35_000);
    await fetchEngagement(ndk, id, USER);
    expect(countQuery.getEngagementCounts).toHaveBeenCalledTimes(1);
    expect(subs).toHaveLength(1);
  });

  it('batchFetchEngagement preserves server API counts as a floor and stops timed-out subscriptions', async () => {
    const id = 'batch-floor-note';
    const obs = observe(id);
    countQuery.batchFetchFromServerAPI.mockResolvedValueOnce(
      new Map([[id, { reactions: 12, comments: 4, reposts: 3, zaps: 2 }]])
    );

    await batchFetchEngagement(ndk, [id], USER);
    const sub = subs[0];
    // Relay only delivers 1 reaction before timing out (no EOSE)
    emitAll(sub, [reaction(id, 'p1')]);
    vi.advanceTimersByTime(10_000);

    expect(sub.stop).toHaveBeenCalledTimes(1);
    expect(obs.data.loading).toBe(false);
    expect(obs.data.reactions.count).toBe(12);
    expect(obs.data.comments.count).toBe(4);
    expect(obs.data.reposts.count).toBe(3);
    expect(obs.data.zaps.count).toBe(2);
    obs.unsub();
  });

  it('caps engagement_* localStorage entries at 200 by pruning oldest timestamps', async () => {
    // Seed 205 existing engagement_* cache entries with ascending timestamps
    const baseTs = Date.now() - 100_000;
    for (let i = 0; i < 205; i++) {
      localStorage.setItem(
        `engagement_seed-${i}`,
        JSON.stringify({
          reactions: { count: 1, groups: [] },
          comments: 0,
          reposts: 0,
          zaps: { amount: 0, count: 0 },
          timestamp: baseTs + i
        })
      );
    }

    // Trigger 25 cache writes via optimisticZapUpdate so periodic prune fires
    for (let i = 0; i < 25; i++) {
      vi.advanceTimersByTime(10);
      optimisticZapUpdate(`fresh-${i}`, 1000, USER);
    }

    const remainingKeys = Object.keys(localStorage).filter((k) => k.startsWith('engagement_'));
    expect(remainingKeys.length).toBeLessThanOrEqual(200);
    // Oldest seeded keys should be evicted, newest fresh keys kept
    expect(localStorage.getItem('engagement_seed-0')).toBeNull();
    expect(localStorage.getItem('engagement_fresh-24')).not.toBeNull();
  });
});

describe('people the reader muted', () => {
  afterEach(() => mutedAuthors.set(new Set()));

  const load = async (id: string, events: object[]) => {
    await fetchEngagement(ndk, id, USER);
    emitAll(subs[subs.length - 1], events);
    subs[subs.length - 1].emit('eose');
  };

  it('do not count as reactions or reposts; their zaps do', async () => {
    mutedAuthors.set(new Set(['troll']));
    const id = 'muted-before';
    const obs = observe(id);
    await load(id, [
      reaction(id, 'troll', '💩'),
      reaction(id, 'friend', '🔥'),
      repost(id, 'troll'),
      repost(id, 'friend'),
      zap(id, 'troll', 21)
    ]);
    expect(obs.data.reactions).toMatchObject({ count: 1, groups: [{ emoji: '🔥', count: 1 }] });
    expect(obs.data.reposts.count).toBe(1);
    expect(obs.data.zaps).toMatchObject({ count: 1, totalAmount: 21000 });
    expect(persisted(id)?.reactions.groups.map((g) => g.emoji)).toEqual(['🔥']);
    obs.unsub();
  });

  it('leave a note already on screen, and come back when unmuted', async () => {
    const id = 'muted-later';
    const obs = observe(id);
    await load(id, [
      reaction(id, 'troll', '🔥'),
      reaction(id, 'troll', '💩'),
      reaction(id, 'friend', '🔥'),
      repost(id, 'troll')
    ]);
    expect(obs.data.reactions.count).toBe(3);

    mutedAuthors.set(new Set(['troll']));
    expect(obs.data.reactions).toMatchObject({ count: 1, groups: [{ emoji: '🔥', count: 1 }] });
    expect(obs.data.reposts.count).toBe(0);
    expect(persisted(id)?.reactions.count).toBe(1);
    mutedAuthors.set(new Set(['troll', 'someone else']));
    expect(obs.data.reactions.count).toBe(1);

    mutedAuthors.set(new Set());
    expect(obs.data.reactions.count).toBe(3);
    expect(obs.data.reactions.groups.map((g) => [g.emoji, g.count])).toEqual([
      ['🔥', 2],
      ['💩', 1]
    ]);
    expect(obs.data.reposts.count).toBe(1);
    obs.unsub();
  });

  it('never lend their picture to someone else who used the same custom emoji name', async () => {
    const chef = (id: string, pubkey: string, url: string) => ({
      ...reaction(id, pubkey, ':chef:'),
      tags: [...reaction(id, pubkey).tags, ['emoji', 'chef', url]]
    });
    const theirs = 'https://i.example/theirs.png';
    const mine = 'https://i.example/mine.png';
    const shown = (id: string) =>
      get(getEngagementStore(id)).reactions.groups.map(({ emoji, url, count }) => [emoji, url, count]);

    // Two pictures under one name are two reactions, whoever came first.
    const later = 'emoji-muted-later';
    await load(later, [chef(later, 'troll', theirs), chef(later, 'friend', mine)]);
    expect(shown(later).sort()).toEqual([[':chef:', mine, 1], [':chef:', theirs, 1]]);
    mutedAuthors.set(new Set(['troll']));
    expect(shown(later)).toEqual([[':chef:', mine, 1]]);

    const before = 'emoji-muted-before';
    await load(before, [chef(before, 'troll', theirs), chef(before, 'friend', mine)]);
    expect(shown(before)).toEqual([[':chef:', mine, 1]]);
  });

  it('are taken off once after a refresh counts the note again', async () => {
    const id = 'muted-refresh';
    const obs = observe(id);
    const events = [reaction(id, 'troll'), reaction(id, 'friend')];
    await load(id, events);
    vi.advanceTimersByTime(61_000);
    await refreshEngagement(ndk, id, USER);
    emitAll(subs[subs.length - 1], events);
    subs[subs.length - 1].emit('eose');
    const before = obs.data.reactions.count;
    mutedAuthors.set(new Set(['troll']));
    expect(obs.data.reactions.count).toBe(before - 1);
    obs.unsub();
  });

  it('are left out of totals that come without names', async () => {
    mutedAuthors.set(new Set(['troll']));
    const id = 'muted-floor';
    const obs = observe(id);
    countQuery.batchFetchFromServerAPI.mockResolvedValueOnce(
      new Map([[id, { reactions: 2, comments: 0, reposts: 1, zaps: 0 }]])
    );
    await batchFetchEngagement(ndk, [id], USER);
    emitAll(subs[subs.length - 1], [
      reaction(id, 'troll'),
      reaction(id, 'friend'),
      repost(id, 'troll')
    ]);
    subs[subs.length - 1].emit('eose');
    expect(obs.data.reactions.count).toBe(1);
    expect(obs.data.reposts.count).toBe(0);

    const one = 'muted-count';
    const single = observe(one);
    await load(one, [reaction(one, 'troll')]);
    countQuery.pending!.resolve({ reactions: 1, comments: 0, reposts: 0, zaps: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(single.data.reactions.count).toBe(0);
    obs.unsub();
    single.unsub();
  });
});

describe('counts belong to one account and its mutes', () => {
  afterEach(() => {
    mutedAuthors.set(new Set());
    countsAccount.set('');
  });

  const answer = (id: string) => {
    emitAll(subs[subs.length - 1], [
      reaction(id, USER, '🔥', 'mine'),
      reaction(id, 'troll', '🔥', 'theirs'),
      reaction(id, 'friend', '💩', 'friends'),
      repost(id, 'troll', 'reposted')
    ]);
    subs[subs.length - 1].emit('eose');
  };
  /** The page loads again five seconds later: only what was saved is left. */
  async function reload(account: string, mutes: string[] = []) {
    vi.advanceTimersByTime(5000);
    vi.resetModules();
    const page = await import('./engagementCache');
    const accounts = await import('./countsAccount');
    const mutedNow = await import('./mutedAuthors');
    accounts.countsAccount.set(account);
    mutedNow.mutedAuthors.set(new Set(mutes));
    return { ...page, mute: (people: string[]) => mutedNow.mutedAuthors.set(new Set(people)) };
  }

  it('shown again at once for the same account and mutes, without asking relays', async () => {
    const id = 'same';
    countsAccount.set(USER);
    mutedAuthors.set(new Set(['troll', 'other']));
    await fetchEngagement(ndk, id, USER);
    answer(id);
    const asked = subs.length;
    const page = await reload(USER, ['other', 'troll']);
    await page.fetchEngagement(ndk, id, USER);
    expect(subs.length).toBe(asked);
    const shown = get(page.getEngagementStore(id));
    expect(shown.reactions).toMatchObject({ count: 2, userReacted: true });
    expect(shown.reposts.count).toBe(0);
    page.clearAllEngagementCaches();
  });

  it('never shown to another account, or once signed out', async () => {
    const id = 'other-account';
    countsAccount.set(USER);
    mutedAuthors.set(new Set(['troll']));
    await fetchEngagement(ndk, id, USER);
    answer(id);
    const out = await reload('');
    expect(get(out.getEngagementStore(id)).reactions).toMatchObject({ count: 0, groups: [] });
    const asked = subs.length;
    const page = await reload('someone else');
    await page.fetchEngagement(ndk, id, 'someone else');
    expect(subs.length).toBe(asked + 1);
    answer(id);
    const shown = get(page.getEngagementStore(id));
    expect(shown.reactions).toMatchObject({ count: 3, userReacted: false });
    expect(shown.reposts.count).toBe(1);
    page.clearAllEngagementCaches();
  });

  it('saved with other mutes: shown, but counted again straight away', async () => {
    const id = 'other-mutes';
    countsAccount.set(USER);
    mutedAuthors.set(new Set(['troll']));
    await fetchEngagement(ndk, id, USER);
    answer(id);
    const asked = subs.length;
    // As on every page load: the mute list arrives after the first notes.
    const page = await reload(USER);
    expect(get(page.getEngagementStore(id)).reactions.count).toBe(2);
    await page.fetchEngagement(ndk, id, USER);
    expect(subs.length).toBe(asked + 1);
    answer(id);
    expect(get(page.getEngagementStore(id)).reactions.count).toBe(3);
    page.mute(['troll']);
    expect(get(page.getEngagementStore(id)).reactions.count).toBe(2);
    expect(get(page.getEngagementStore(id)).reposts.count).toBe(0);
    page.clearAllEngagementCaches();
  });

  it('someone is muted while the note is off screen: counted again when it is back', async () => {
    const id = 'off-screen';
    const obs = observe(id);
    await fetchEngagement(ndk, id, USER);
    answer(id);
    cleanupEngagement(id);
    // Nothing changed: its numbers are recent enough.
    mutedAuthors.set(new Set());
    const asked = subs.length;
    await fetchEngagement(ndk, id, USER);
    expect(subs.length).toBe(asked);
    mutedAuthors.set(new Set(['troll']));
    await batchFetchEngagement(ndk, [id], USER);
    expect(subs.length).toBe(asked + 1);
    answer(id);
    expect(obs.data.reactions.count).toBe(2);
    expect(obs.data.reposts.count).toBe(0);
    // On screen its people are known: it is corrected, and relays aren't asked again.
    mutedAuthors.set(new Set());
    expect(obs.data.reactions.count).toBe(3);
    await batchFetchEngagement(ndk, [id], USER);
    expect(subs.length).toBe(asked + 1);
    obs.unsub();
  });

  it('an open note loses "you reacted" when the account changes, and keeps its counts', async () => {
    const id = 'open';
    countsAccount.set(USER);
    const obs = observe(id);
    await fetchEngagement(ndk, id, USER);
    emitAll(subs[subs.length - 1], [repost(id, USER), zap(id, USER, 21)]);
    answer(id);
    expect(obs.data.reactions.userReacted).toBe(true);
    expect(obs.data.reposts.userReposted).toBe(true);
    expect(obs.data.zaps.userZapped).toBe(true);
    countsAccount.set('');
    expect(obs.data.reactions).toMatchObject({ count: 3, userReacted: false });
    expect(obs.data.reactions.userReactions.size).toBe(0);
    expect(obs.data.reactions.groups.some((g) => g.userReacted)).toBe(false);
    expect(obs.data.reposts).toEqual({ count: 2, userReposted: false });
    expect(obs.data.zaps).toMatchObject({ count: 1, userZapped: false });
    // And it is counted again at the next chance.
    const asked = subs.length;
    await batchFetchEngagement(ndk, [id], '');
    expect(subs.length).toBe(asked + 1);
    obs.unsub();
  });

  it('a reaction or repost on a saved copy does not count everyone else twice', async () => {
    for (const recount of ['one note', 'a page of notes']) {
      const id = `reacted-on-saved, ${recount}`;
      countsAccount.set(USER);
      await fetchEngagement(ndk, id, USER);
      const others = [
        reaction(id, 'troll', '🔥', 'theirs'),
        reaction(id, 'friend', '🔥', 'friends'),
        repost(id, 'troll', 'reposted')
      ];
      emitAll(subs[subs.length - 1], others);
      subs[subs.length - 1].emit('eose');

      const page = await reload(USER);
      const store = page.getEngagementStore(id);
      expect(get(store).reactions.count).toBe(2);
      // What ReactionTrigger and NoteRepost do: note it, show it, publish it, mark it.
      page.trackOptimisticReaction(id, '🔥', USER);
      page.trackOptimisticRepost(id, USER);
      store.update((s) => {
        s.reactions.count++;
        s.reactions.groups[0].count++;
        s.reactions.userReactions.add('🔥');
        return { ...s, reposts: { count: s.reposts.count + 1, userReposted: true } };
      });
      page.markEventAsProcessed(id, 'mine');
      page.markEventAsProcessed(id, 'my-repost');
      // Other reposts later on make the note of this one expire.
      vi.advanceTimersByTime(6 * 60_000);
      page.trackOptimisticRepost('elsewhere', USER);

      const asked = subs.length;
      if (recount === 'one note') await page.fetchEngagement(ndk, id, USER);
      else await page.batchFetchEngagement(ndk, [id], USER);
      expect(subs.length).toBe(asked + 1);
      const mine = [reaction(id, USER, '🔥', 'mine'), repost(id, USER, 'my-repost')];
      // Until the relays answer, one's own is there already.
      expect(get(store).reactions).toMatchObject({ count: 1, userReacted: true });
      expect(get(store).reposts).toEqual({ count: 1, userReposted: true });
      emitAll(subs[subs.length - 1], [...others, ...mine]);
      subs[subs.length - 1].emit('eose');
      expect(get(store).reactions).toMatchObject({
        count: 3,
        userReacted: true,
        groups: [{ emoji: '🔥', count: 3, userReacted: true }]
      });
      expect(get(store).reposts).toEqual({ count: 2, userReposted: true });
      page.clearAllEngagementCaches();
    }
  });

  it('a reaction or repost that could not be published is forgotten', async () => {
    const id = 'failed';
    trackOptimisticReaction(id, '🔥', USER);
    trackOptimisticRepost(id, USER);
    clearOptimisticReaction(id, '🔥', USER);
    clearOptimisticRepost(id, USER);
    await fetchEngagement(ndk, id, USER);
    const data = get(getEngagementStore(id));
    expect(data.reactions).toMatchObject({ count: 0, userReacted: false, groups: [] });
    expect(data.reposts).toEqual({ count: 0, userReposted: false });
    // Sent again from another app, it counts.
    answer(id);
    expect(get(getEngagementStore(id)).reactions).toMatchObject({ count: 3, userReacted: true });
  });

  it('"you reacted" comes back with the account on an open note, without asking relays', async () => {
    const id = 'away-and-back';
    countsAccount.set(USER);
    const obs = observe(id);
    await fetchEngagement(ndk, id, USER);
    emitAll(subs[subs.length - 1], [repost(id, USER), zap(id, USER, 21)]);
    answer(id);
    const before = obs.data;
    const asked = subs.length;
    countsAccount.set('');
    expect(obs.data.reactions.userReacted).toBe(false);
    countsAccount.set(USER);
    expect(obs.data.reactions).toEqual(before.reactions);
    expect(obs.data.reposts).toEqual({ count: 2, userReposted: true });
    expect(obs.data.zaps.userZapped).toBe(true);
    // The other account's own are its own, also when they came in before it signed in.
    countsAccount.set('friend');
    expect([...obs.data.reactions.userReactions]).toEqual(['💩']);
    expect(obs.data.reposts.userReposted).toBe(false);
    expect(obs.data.zaps.userZapped).toBe(false);
    expect(subs.length).toBe(asked);
    obs.unsub();
  });

  it('answers to the previous account\'s request count, but not as "you"', async () => {
    for (const ask of [
      (id: string) => fetchEngagement(ndk, id, USER),
      (id: string) => batchFetchEngagement(ndk, [id], USER)
    ]) {
      const id = nextId('late');
      countsAccount.set(USER);
      mutedAuthors.set(new Set(['next']));
      const obs = observe(id);
      await ask(id);
      emitAll(subs[subs.length - 1], [reaction(id, 'next', '🔥')]);
      vi.advanceTimersByTime(300);
      expect(obs.data.reactions.count).toBe(0);
      // Before their own mute list is in: nobody is left out of their own numbers.
      countsAccount.set('next');
      expect(obs.data.reactions).toMatchObject({
        count: 1,
        userReacted: true,
        groups: [{ emoji: '🔥', count: 1, userReacted: true }]
      });
      emitAll(subs[subs.length - 1], [repost(id, USER), zap(id, USER, 21)]);
      answer(id);
      expect(obs.data.reactions).toMatchObject({ count: 4, userReacted: true });
      expect([...obs.data.reactions.userReactions]).toEqual(['🔥']);
      expect(obs.data.reposts).toEqual({ count: 2, userReposted: false });
      expect(obs.data.zaps).toMatchObject({ count: 1, userZapped: false });
      const saved = JSON.parse(localStorage.getItem(`engagement_${id}`)!);
      expect(saved).toMatchObject({ account: 'next', reactions: { userReactions: ['🔥'] } });
      obs.unsub();
      clearAllEngagementCaches();
    }
  });

  it("a slow look-up of the previous account's reactions marks nothing", async () => {
    const id = 'slow-look-up';
    countsAccount.set(USER);
    let found!: (events: Set<object>) => void;
    const slow = { fetchEvents: () => new Promise((resolve) => (found = resolve)) } as never;
    const looking = loadOwnReactions(slow, id, USER);
    countsAccount.set('next');
    found(new Set([reaction(id, USER, '🔥')]));
    await looking;
    expect(get(getEngagementStore(id)).reactions.userReacted).toBe(false);
  });
});
