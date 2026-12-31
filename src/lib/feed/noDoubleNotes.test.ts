import { readFileSync } from 'node:fs';
import { NDKEvent } from '@nostr-dev-kit/ndk';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { isEventMutedBy, isPubkeyMuted } from '../muteFilter';
import { keepPantrySource } from '../relayHints';
import { NoteCopies } from './noteCopies';

/**
 * The feed's list is a keyed each: the same note in it twice stops the whole
 * page. These run the feed's own functions, lifted out of the component by
 * name, and let its sources overlap: live posts wait 0.3 seconds in a queue,
 * and a refresh can bring the same note in the meantime.
 */
const source = readFileSync('src/components/FoodstrFeedOptimized.svelte', 'utf8');
const lift = (name: string) => {
  const start = source.search(new RegExp(`\\n  (async )?function ${name}\\(`));
  if (start < 0) throw new Error(`${name} is no longer in the feed`);
  return source.slice(start, source.indexOf('\n  }\n', start) + 5);
};
const code = ts.transpileModule(
  [
    'forgetSeen',
    'keepCopy',
    'withoutHidden',
    'isAnyoneFeed',
    'isDeleted',
    'isMuted',
    'isNoteMuted',
    'getRepostedBy',
    'getEventSortTime',
    'getAuthorKey',
    'applyRepostMetadata',
    'buildExpandedEmbeddedRepostEvent',
    'expandRepostEvent',
    'isFirstCopy',
    'dedupeAndSort',
    'handleRealtimeEvent',
    'isOlderRepost',
    'processBatch',
    'loadPendingPosts',
    'fetchFreshData',
    'runContentRefresh',
    'loadMore',
    'fetchFreshAndMerge',
    'stopSubscriptions'
  ]
    .map(lift)
    .join('\n'),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }
).outputText;

interface Feed {
  shown: () => { id: string; by: string | null }[];
  load: (list: NDKEvent[]) => void;
  live: (list: NDKEvent[]) => void;
  /** The 0.3 seconds are over; the list changes on the next frame. */
  queue: () => Promise<void>;
  frame: () => void;
  scroll: (atTop: boolean) => void;
  older: (list: NDKEvent[]) => Promise<void>;
  relays: (list: NDKEvent[]) => Promise<void>;
  minute: (list: NDKEvent[]) => Promise<void>;
  background: (list: NDKEvent[]) => Promise<void>;
  mute: (pubkey: string) => void;
}
const makeFeed = new Function(
  'NDKEvent',
  'isEventMutedBy',
  'isPubkeyMuted',
  'NoteCopies',
  'keepPantrySource',
  `const $ndk = {}, $userPublickey = 'me', $hiddenPosts = new Set();
  let $muteListStore = { muteList: null };
  let events = [], pendingEvents = [], pendingNewEvents = [], renderedNotes = new Set();
  let activeSubscriptions = [], followedPubkeysForRealtime = ['someone'], batchTimeout = null;
  let isScrolledToTop = true, showNewPostsButton = false, loadingMore = false, hasMore = true;
  // A profile's feed; the refresh behind a saved feed is only for Following and Replies.
  let filterMode = 'global', authorPubkey = 'cook', authorScope = '', loading = false;
  let lastEventTime = 0, paginationFloorTs = null, loadMoreCooldownUntil = 0, rafScheduled = false;
  const isDestroyed = false, foodFilterEnabled = false, foodFilterActive = false;
  const FOOD_HASHTAGS = [], RELAY_POOLS = { recipes: [], fallback: [] };
  const window = undefined, document = undefined, console = { log() {}, warn() {} };
  const seenEventIds = new Set(), noteCopies = new NoteCopies();
  // Signatures and missing notes are repostedNote.test.ts; here every copy is good.
  const signedCopy = (e) => (e.content ? JSON.parse(e.content) : null);
  const repostOriginals = { get: () => null, clear() {} };
  // Older reposts are olderReposts.test.ts.
  const olderReposts = new Set(), placeBelowScreen = (batch) => batch;
  let listOpenedAt = 0;
  let answer = [], frames = [];
  const fetchFromRelays = async () => answer;
  const fetchFeedFromPrimal = async () => ({ events: answer });
  const filterFollowingEvents = (list) => list.filter(passesFeedFilters);
  const requestAnimationFrame = (f) => frames.push(f);
  const debouncedBatchProcess = () => {}, stopPeriodicContentRefresh = () => {};
  const calculateTimeWindow = () => ({ since: 0, until: undefined }), sevenDaysAgo = () => 0;
  const isReply = () => false, getMutedUsers = () => [];
  const cacheEvents = async () => {}, saveToInstantCache = () => {};
  // Starting the live connection stops the old one first.
  const startRealtimeSubscription = () => stopSubscriptions();
  const passesFeedFilters = (e) => !isMuted(e);
  const settle = () => { if ($muteListStore.muteList) events = withoutHidden(events); };
  const during = (load) => async (list) => { answer = list; await load(); settle(); };
  ${code}
  return {
    shown: () => events.map((e) => ({ id: e.id, by: getRepostedBy(e) })),
    load: (list) => { events = dedupeAndSort(list.filter(passesFeedFilters)); },
    live: (list) => list.filter(passesFeedFilters).forEach(handleRealtimeEvent),
    queue: () => processBatch(),
    frame: () => { const due = frames; frames = []; due.forEach((f) => f()); settle(); },
    scroll: (atTop) => { isScrolledToTop = atTop; if (atTop) loadPendingPosts(); settle(); },
    older: (list) => { loadMoreCooldownUntil = 0; hasMore = true; return during(loadMore)(list); },
    relays: during(fetchFreshData),
    minute: during(runContentRefresh),
    background: during(async () => {
      filterMode = 'following';
      await fetchFreshAndMerge();
      filterMode = 'global';
    }),
    mute: (value) => {
      $muteListStore = { muteList: { pubkeys: [{ type: 'pubkey', value }], words: [], tags: [], threads: [] } };
      settle();
    }
  };`
) as (...deps: unknown[]) => Feed;
const newFeed = () =>
  makeFeed(NDKEvent, isEventMutedBy, isPubkeyMuted, NoteCopies, keepPantrySource);

const hex = (n: number) => n.toString(16).padStart(64, '0');
const [FRIEND, OTHER, MUTED] = [hex(201), hex(202), hex(203)];
const raw = (n: number) => ({
  id: hex(n),
  kind: 1,
  pubkey: hex(100 + n),
  content: `note ${n}`,
  tags: [],
  created_at: 1000 + n,
  sig: ''
});
const note = (n: number) => new NDKEvent(undefined, raw(n));
let reposts = 1000;
const repost = (n: number, by = FRIEND, time = 2000) =>
  new NDKEvent(undefined, {
    id: hex(++reposts),
    kind: 6,
    pubkey: by,
    content: JSON.stringify(raw(n)),
    tags: [
      ['e', hex(n)],
      ['p', hex(100 + n)]
    ],
    created_at: time,
    sig: ''
  });
const anchor = () =>
  new NDKEvent(undefined, { ...raw(9), created_at: Math.floor(Date.now() / 1000) - 50 });
const count = (feed: Feed, n: number) => feed.shown().filter((e) => e.id === hex(n)).length;
const show = async (feed: Feed) => {
  await feed.queue();
  feed.frame();
};

describe('a note that comes from two places at once is listed once', () => {
  it('a repost in the one-minute refresh, while the note waits in the live queue', async () => {
    const feed = newFeed();
    feed.load([anchor()]);
    feed.live([note(1)]);
    await feed.minute([repost(1)]);
    await show(feed);
    expect(count(feed, 1)).toBe(1);
  });

  it('two reposts of a note in one refresh, and the same repost sent live after it', async () => {
    const feed = newFeed();
    feed.load([anchor()]);
    const first = repost(1);
    await feed.minute([first, repost(1, OTHER)]);
    feed.live([first]);
    await show(feed);
    expect(feed.shown().filter((e) => e.id === hex(1))).toEqual([{ id: hex(1), by: FRIEND }]);
  });

  it('the refresh behind a saved feed, while the note waits in the live queue', async () => {
    const feed = newFeed();
    feed.load([anchor()]);
    feed.live([repost(1)]);
    await feed.queue(); // due on the next frame
    await feed.background([note(1)]);
    feed.frame();
    // The copy already on screen stays.
    expect(feed.shown().filter((e) => e.id === hex(1))).toEqual([{ id: hex(1), by: null }]);
  });

  it('the live connection restarts after that, and an older page has the note again', async () => {
    const feed = newFeed();
    feed.load([anchor()]);
    feed.live([note(1)]);
    await feed.background([note(1)]);
    await feed.older([repost(1)]);
    expect(count(feed, 1)).toBe(1);
  });

  it('a queued note the restart dropped is let in later', async () => {
    const feed = newFeed();
    feed.load([anchor()]);
    feed.live([note(1)]);
    await feed.background([note(2)]);
    expect(count(feed, 1)).toBe(0);
    feed.live([note(1)]);
    await show(feed);
    expect(count(feed, 1)).toBe(1);
  });

  it('while the reader is further down the page', async () => {
    const feed = newFeed();
    feed.load([anchor()]);
    feed.scroll(false);
    feed.live([note(1)]);
    await feed.minute([repost(1)]);
    await feed.background([note(1), note(2)]);
    await show(feed);
    expect(count(feed, 1)).toBe(0);
    feed.scroll(true);
    expect(feed.shown()).toHaveLength(3);
  });

  it('live posts still go in by time', async () => {
    const feed = newFeed();
    feed.load([anchor(), note(2)]);
    feed.live([note(1), note(3), repost(4)]);
    await show(feed);
    expect(feed.shown().map((e) => e.id)).toEqual([9, 4, 3, 2, 1].map(hex));
  });
});

/** Same numbers on every run, so a failure can be repeated from its seed. */
const random = (seed: number) => () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;

it('500 random orders of every source, with a late mute list', async () => {
  const steps = ['live', 'older', 'relays', 'minute', 'background', 'queue', 'frame', 'scroll'];
  for (let seed = 1; seed <= 500; seed++) {
    const next = random(seed * 7919);
    const pick = (n: number) => Math.floor(next() * n);
    const feed = newFeed();
    const log: string[] = [];
    const check = () => {
      const ids = feed.shown().map((e) => e.id);
      expect(new Set(ids).size, `seed ${seed}: ${log.join(' ')}`).toBe(ids.length);
    };
    const some = () =>
      Array.from({ length: 1 + pick(4) }, () => {
        const n = 1 + pick(4);
        const by = [FRIEND, OTHER, MUTED, null][pick(4)];
        return by ? repost(n, by, 2000 + pick(500)) : note(n);
      });
    feed.load([anchor(), ...some()]);
    const muteAt = pick(12);
    for (let k = 0; k < 12; k++) {
      if (k === muteAt) feed.mute(MUTED);
      const step = steps[pick(steps.length)];
      log.push(step);
      if (step === 'queue') await feed.queue();
      else if (step === 'frame') feed.frame();
      else if (step === 'scroll') feed.scroll(next() < 0.5);
      else await feed[step as 'live' | 'older' | 'relays' | 'minute' | 'background'](some());
      check();
    }
    await show(feed);
    await show(feed);
    feed.scroll(true);
    check();
  }
});
