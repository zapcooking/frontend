import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The feed shows posts from people the reader follows, or from one cook on their
 * profile, never from just anyone. These run the feed's own functions, lifted out
 * of the component by name. The relays, Primal and the saved posts are made up,
 * and all of them are full of a stranger's food posts.
 */
const source = readFileSync('src/components/FoodstrFeedOptimized.svelte', 'utf8');
const lift = (name: string) => {
  const start = source.search(new RegExp(`\\n  (async )?function ${name}\\(`));
  if (start < 0) throw new Error(`${name} is no longer in the feed`);
  return source.slice(start, source.indexOf('\n  }\n', start) + 5);
};
const code = ts.transpileModule(
  [
    'isAnyoneFeed',
    'savedPostAuthors',
    'passesFeedFilters',
    'isLoadStale',
    'loadFoodstrFeed',
    'startRealtimeSubscription',
    'startPeriodicContentRefresh',
    'stopPeriodicContentRefresh',
    'runContentRefresh',
    'handleRealtimeEvent',
    'filterFollowingEvents',
    'filterRepliesEvents',
    'fetchFreshAndMerge',
    'fetchFreshData',
    'loadMore',
    'retryWithDelay',
    'stopSubscriptions'
  ]
    .map(lift)
    .join('\n'),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }
).outputText;

interface Post {
  id: string;
  kind: number;
  pubkey: string;
  created_at: number;
  tags: string[][];
}
interface Filter {
  authors?: string[];
  hashtags?: string[];
}
interface View {
  filterMode?: string;
  authorPubkey?: string;
  authorScope?: string;
  me?: string;
  /** What the relays and Primal answer for the reader's follow list. */
  follows?: string[];
  /** The follow list this feed already has. */
  known?: string[];
  /** Posts already on screen. */
  events?: Post[];
}
interface Feed {
  load: (useCache?: boolean) => Promise<void>;
  retry: () => Promise<void>;
  live: () => Promise<void>;
  minute: () => Promise<void>;
  startMinute: () => void;
  background: () => Promise<string>;
  fresh: () => Promise<void>;
  older: () => Promise<void>;
  passes: (e: Post) => boolean;
  shown: () => string[];
  state: () => { loading: boolean; error: boolean; hasMore: boolean; queued: number };
}
const makeFeed = new Function(
  'view',
  'ask',
  'saved',
  `let { filterMode = 'global', authorPubkey, authorScope = 'all', me: $userPublickey = '',
    follows = [], known = [], events = [] } = view;
  let followedPubkeysForRealtime = known, loading = true, error = false, hasMore = true;
  let loadingMore = false, loadInProgress = false, loadingMode = null, currentLoadId = 0;
  let pendingNewEvents = [], showNewPostsButton = false, paginationFloorTs = null;
  let lastEventTime = 0, loadMoreCooldownUntil = 0, renderedNotes = new Set();
  let activeSubscriptions = [], pendingEvents = [], batchTimeout = null, realtimeStarted = false;
  let contentRefreshTimer = null, contentRefreshVisibilityHandler = null, authorHasLongform = null;
  const CONTENT_REFRESH_INTERVAL_MS = 60000, isDestroyed = false, isScrolledToTop = true;
  const foodFilterEnabled = false, foodFilterActive = filterMode === 'global' && !authorPubkey;
  const FOOD_HASHTAGS = ['foodstr'], seenEventIds = new Set();
  const RELAY_POOLS = { recipes: ['r'], fallback: ['f'], members: ['m'] };
  const console = { log() {}, warn() {}, error() {} };
  const document = { hidden: false, addEventListener() {}, removeEventListener() {} };
  const forgetSeen = () => seenEventIds.clear(), cacheEvents = async () => {};
  const getCurrentRelayGeneration = () => 1, isStaleResult = () => false;
  const calculateTimeWindow = () => ({ since: 1, until: undefined }), sevenDaysAgo = () => 1;
  const ensureNdkConnected = async () => {}, getMutedUsers = () => [];
  const isBlockedEvent = () => false, passesOnlyFoodStopgap = () => true;
  const isMuted = () => false, isHellthread = () => false;
  const shouldIncludeEvent = () => true;
  const isReply = () => false, isTopLevelForScope = () => true, isReplyForScope = () => true;
  const getAuthorKey = (e) => e.pubkey, getEventSortTime = (e) => e.created_at;
  const expandRepostEvent = (e) => e, isFirstCopy = () => true, dedupeAndSort = (list) => list;
  const probeAuthorLongform = () => {}, saveToInstantCache = () => {}, keepCopy = () => {};
  const prefetchReplyContexts = async () => {}, prefetchRelayLists = () => {};
  const mergeOutboxInBackground = () => {};
  const debouncedBatchProcess = () => { events = [...events, ...pendingEvents.splice(0)]; };
  const getEventStore = () => ({ loadEvents: saved });
  const getFollowedPubkeys = async () => follows, fetchContactListFromPrimal = async () => follows;
  const fetchFromRelays = async (filter) => ask('relays', filter);
  const fetchNotesWithoutHashtags = async () => ask('relays, any text', {});
  const fetchGlobalFromPrimal = async () => ({ events: ask('Primal', {}) });
  const fetchFeedFromPrimal = async (n, authors) => ({ events: ask('Primal', { authors }) });
  const fetchFollowingEvents = async () => ({
    events: follows.length ? ask('relays', { authors: follows }) : []
  });
  const $ndk = {
    subscribe: (filter) => ({
      on: (name, seen) => ask('live', filter).forEach(seen),
      stop() {}
    })
  };
  ${code}
  return {
    load: loadFoodstrFeed,
    retry: () => retryWithDelay(),
    live: startRealtimeSubscription,
    minute: runContentRefresh,
    startMinute: startPeriodicContentRefresh,
    background: fetchFreshAndMerge,
    fresh: fetchFreshData,
    // Older posts are only asked for once the feed has loaded.
    older: () => { loading = false; return loadMore(); },
    passes: passesFeedFilters,
    shown: () => events.map((e) => e.pubkey),
    state: () => ({ loading, error, hasMore, queued: pendingEvents.length + pendingNewEvents.length })
  };`
) as (
  view: View,
  ask: (where: string, filter: Filter) => Post[],
  saved: (filter: Filter) => Promise<Post[]>
) => Feed;

const [ME, FRIEND, STRANGER] = ['me', 'friend', 'stranger'];
const now = 1_800_000_000;
let n = 0;
const post = (pubkey: string): Post => ({
  id: `${pubkey}-${++n}`,
  kind: 1,
  pubkey,
  created_at: now - n,
  tags: [['t', 'foodstr']]
});

let asked: { where: string; authors?: string[] }[];
let lookedUp: Filter[];
let everything: Post[];
/** As the relays and the real store do: no `authors`, or none in it, is anyone. */
const matching = (f: Filter) =>
  everything.filter(
    (e) =>
      (!f.authors?.length || f.authors.includes(e.pubkey)) &&
      (!f.hashtags || e.tags.some((t) => f.hashtags!.includes(t[1])))
  );
const open = (view: View) =>
  makeFeed(
    view,
    (where, filter) => {
      asked.push({ where, authors: filter.authors });
      return matching(filter);
    },
    async (filter) => {
      lookedUp.push(filter);
      return matching(filter);
    }
  );
/** Loads, then lets everything it started in the background finish. */
const settle = async (work: Promise<unknown>) => {
  await vi.advanceTimersByTimeAsync(10_000);
  await work;
};

beforeEach(() => {
  vi.useFakeTimers({ now: now * 1000 });
  asked = [];
  lookedUp = [];
  everything = Array.from({ length: 20 }, () => [post(STRANGER), post(FRIEND)]).flat();
});
afterEach(() => vi.useRealTimers());

for (const filterMode of ['following', 'replies'])
  describe(filterMode, () => {
    const views: [string, View][] = [
      ['signed out', { me: '' }],
      ['signed out, with a follow list left over', { me: '', known: [FRIEND] }],
      ['signed in, following nobody', { me: ME }]
    ];
    for (const [name, view] of views)
      it(`shows no saved post: ${name}`, async () => {
        const feed = open({ filterMode, ...view });
        await settle(feed.load());
        expect(feed.shown()).toEqual([]);
        expect(lookedUp).toEqual([]);
        expect(asked).toEqual([]);
        expect(feed.state()).toMatchObject({ loading: false, error: false });
      });

    it('goes on to the normal load while the follow list isn’t there yet', async () => {
      const feed = open({ filterMode, me: ME, follows: [FRIEND] });
      await settle(feed.load());
      expect(lookedUp).toEqual([]);
      expect(new Set(feed.shown())).toEqual(new Set([FRIEND]));
      for (const { authors } of asked) expect(authors).toEqual([FRIEND]);
    });

    it('still shows saved posts of the people the reader follows', async () => {
      const feed = open({ filterMode, me: ME, follows: [FRIEND], known: [FRIEND] });
      await settle(feed.load());
      expect(lookedUp).toMatchObject([{ authors: [FRIEND] }]);
      expect(new Set(feed.shown())).toEqual(new Set([FRIEND]));
    });
  });

describe('without an author or a tab', () => {
  const steps: [string, (f: Feed) => unknown][] = [
    ['opening it', (f) => f.load(false)],
    ['opening it with saved posts', (f) => f.load()],
    ['Retry', (f) => f.retry()],
    ['live updates', (f) => f.live()],
    ['the 60-second refresh', (f) => f.minute()],
    ['the 60-second timer', (f) => f.startMinute()],
    ['the refresh behind a saved feed', (f) => f.background()],
    ['the refresh behind saved posts', (f) => f.fresh()],
    ['older posts', (f) => f.older()]
  ];
  for (const me of ['', ME]) {
    for (const [name, step] of steps)
      it(`${me ? 'signed in' : 'signed out'}, ${name} asks for nothing`, async () => {
        const feed = open({ me, follows: [FRIEND], events: [post(FRIEND)] });
        const done = Promise.resolve(step(feed));
        await vi.advanceTimersByTimeAsync(130_000);
        await done;
        expect(asked).toEqual([]);
        expect(lookedUp).toEqual([]);
        expect(feed.shown()).not.toContain(STRANGER);
        expect(feed.state().queued).toBe(0);
      });
  }

  it('is empty, not loading and not an error', async () => {
    const feed = open({ events: [post(STRANGER)] });
    await feed.load(false);
    expect(feed.shown()).toEqual([]);
    expect(feed.state()).toEqual({ loading: false, error: false, hasMore: false, queued: 0 });
  });

  it('lets no post through, wherever it came from', () => {
    expect(open({}).passes(post(STRANGER))).toBe(false);
    expect(open({ authorPubkey: '' }).passes(post(STRANGER))).toBe(false);
    expect(open({ authorPubkey: FRIEND }).passes(post(FRIEND))).toBe(true);
    expect(open({ filterMode: 'following' }).passes(post(FRIEND))).toBe(true);
  });
});

for (const authorScope of ['top-level', 'replies'])
  describe(`a profile, ${authorScope}`, () => {
    const profile = { authorPubkey: FRIEND, authorScope };
    const steps: [string, (f: Feed) => Promise<void>][] = [
      ['opening it', (f) => f.load(false)],
      ['live updates', (f) => f.live()],
      ['the refresh behind saved posts', (f) => f.fresh()],
      ['older posts', (f) => f.older()]
    ];
    for (const [name, step] of steps)
      it(`${name} asks for that cook only, and shows the posts`, async () => {
        const feed = open({ ...profile, events: [post(FRIEND)] });
        await settle(step(feed));
        expect(asked.length).toBeGreaterThan(0);
        for (const { authors } of asked) expect(authors).toEqual([FRIEND]);
        expect(feed.shown().length).toBeGreaterThan(1);
        expect(new Set(feed.shown())).toEqual(new Set([FRIEND]));
      });

    it('Retry shows that cook’s saved posts, never someone else’s', async () => {
      const feed = open(profile);
      await settle(feed.retry());
      expect(lookedUp).toMatchObject([{ authors: [FRIEND] }]);
      expect(new Set(feed.shown())).toEqual(new Set([FRIEND]));
    });
  });
