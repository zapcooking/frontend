import { readFileSync } from 'node:fs';
import { NDKEvent } from '@nostr-dev-kit/ndk';
import ts from 'typescript';
import { beforeEach, describe, expect, it } from 'vitest';
import { keepPantrySource } from '../relayHints';
import { NoteCopies } from './noteCopies';

/**
 * A repost without a copy of its note waits for the original. When that comes,
 * a repost from before the list was opened goes to its place by date: it isn't
 * a new post, so it never brings up the "new posts" button. These run the
 * feed's own functions, lifted out of the component by name.
 */
const source = readFileSync('src/components/FoodstrFeedOptimized.svelte', 'utf8');
const lift = (name: string) => {
  const start = source.search(new RegExp(`\\n  (async )?function ${name}\\(`));
  if (start < 0) throw new Error(`${name} is no longer in the feed`);
  return source.slice(start, source.indexOf('\n  }\n', start) + 5);
};
/** What the button counts, and when it shows. */
const counted = source.match(/\$: newPostCount = (.+);/)?.[1];
const button = source.match(/\{#if (showNewPostsButton && .+)\}/)?.[1];
const code = ts.transpileModule(
  [
    'forgetSeen',
    'keepCopy',
    'getRepostedBy',
    'getEventSortTime',
    'applyRepostMetadata',
    'buildExpandedEmbeddedRepostEvent',
    'expandRepostEvent',
    'showFoundRepost',
    'isOlderRepost',
    'placeBelowScreen',
    'dedupeAndSort',
    'handleRealtimeEvent',
    'processBatch',
    'loadPendingPosts',
    'handleFeedScroll'
  ]
    .map(lift)
    .join('\n'),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }
).outputText;

interface Feed {
  /** The note numbers in the list, top first. */
  shown: () => number[];
  /** The number on the button, or null without one. */
  button: () => number | null;
  load: (list: NDKEvent[]) => void;
  /** The next page, in the order the relays sent it. */
  more: (list: NDKEvent[]) => void;
  live: (e: NDKEvent) => Promise<void>;
  /** The original of a waiting repost is here. `meanwhile` runs before the list changes. */
  found: (repost: NDKEvent, note: object, meanwhile?: () => void) => Promise<void>;
  scroll: (top: number) => void;
}
const makeFeed = new Function(
  'NDKEvent',
  'NoteCopies',
  'keepPantrySource',
  `const $ndk = undefined, isDestroyed = false, authorPubkey = '', authorScope = '';
  let events = [], pendingEvents = [], pendingNewEvents = [], followedPubkeysForRealtime = [];
  let isScrolledToTop = true, showNewPostsButton = false, rafScheduled = false, lastEventTime = 0;
  let scrollThrottleTimer = null, listOpenedAt = 0, filterMode = 'following', frames = [];
  const seenEventIds = new Set(), includeEventCache = new Map(), noteCopies = new NoteCopies();
  const olderReposts = new Set(), notes = new Map();
  const signedCopy = () => null;
  const repostOriginals = { get: (e) => notes.get(e.id) ?? null, clear() {} };
  const debouncedBatchProcess = () => {}, cacheEvents = async () => {};
  const isReply = () => false, getMutedUsers = () => [], passesFeedFilters = () => true;
  const requestAnimationFrame = (f) => frames.push(f), setTimeout = () => null;
  // The page: posts of 100 pixels each, in a scroller 300 high.
  class HTMLElement {
    scrollTop = 0;
    getBoundingClientRect() { return { top: 0, bottom: 300 }; }
  }
  const scrollTarget = new HTMLElement(), window = { scrollTo() { scrollTarget.scrollTop = 0; } };
  const feedScrollTop = (el) => el.scrollTop, isAtTop = (top) => top < 100;
  const renderEnterTargets = {
    values: () => events.map((e, i) => ({
      eventId: e.id,
      node: { getBoundingClientRect: () => ({ top: i * 100 - scrollTarget.scrollTop }) }
    }))
  };
  const draw = async () => { await processBatch(); frames.splice(0).forEach((f) => f()); };
  ${code}
  return {
    shown: () => events.map((e) => Number(e.content)),
    button: () => { const newPostCount = ${counted}; return (${button}) ? newPostCount : null; },
    load: (list) => { forgetSeen(); events = dedupeAndSort(list); },
    more: (list) => { events = [...events, ...list]; },
    live: async (e) => { handleRealtimeEvent(e); await draw(); },
    found: async (repost, note, meanwhile) => {
      notes.set(repost.id, note); showFoundRepost(repost); meanwhile?.(); await draw();
    },
    scroll: (top) => { scrollTarget.scrollTop = top; handleFeedScroll(); scrollThrottleTimer = null; }
  };`
) as (...deps: unknown[]) => Feed;

const hex = (n: number) => n.toString(16).padStart(64, '0');
const now = Math.floor(Date.now() / 1000);
const raw = (n: number, created_at: number) => ({
  id: hex(n),
  kind: 1,
  pubkey: hex(500),
  content: String(n),
  tags: [],
  created_at,
  sig: ''
});
const note = (n: number, minutesAgo: number) =>
  new NDKEvent(undefined, raw(n, now - minutesAgo * 60));
let reposts = 1000;
/** Without a copy inside; the note itself is a year old. */
const repost = (n: number, minutesAgo: number) =>
  new NDKEvent(undefined, {
    id: hex(++reposts),
    kind: 6,
    pubkey: hex(501),
    content: '',
    tags: [['e', hex(n)]],
    created_at: now - minutesAgo * 60,
    sig: ''
  });
const original = (n: number) => raw(n, now - 365 * 86400);
const SOON = -5; // five minutes from now, so after the list was opened

describe('an older repost whose note comes later', () => {
  let feed: Feed;
  beforeEach(() => {
    feed = makeFeed(NDKEvent, NoteCopies, keepPantrySource);
    // Ten posts, from 10 to 100 minutes ago.
    feed.load([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => note(n, n * 10)));
  });

  it('goes to its place on the first load, without the button', async () => {
    await feed.found(repost(20, 25), original(20));
    await feed.found(repost(21, 5), original(21));
    expect(feed.shown()).toEqual([21, 1, 2, 20, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(feed.button()).toBeNull();
  });

  it('goes to its place below the screen while the reader has scrolled', async () => {
    feed.scroll(200); // posts 3, 4 and 5 are on screen
    await feed.found(repost(20, 75), original(20));
    expect(feed.shown()).toEqual([1, 2, 3, 4, 5, 6, 7, 20, 8, 9, 10]);
    expect(feed.button()).toBeNull();
  });

  it('leaves the other posts in their order, also in a page that came out of order', async () => {
    feed.more([13, 11, 15, 12, 14, 17, 16].map((n) => note(n, n * 10)));
    const before = feed.shown();
    feed.scroll(900); // 10, 13 and 11 are on screen
    await feed.found(repost(20, 155), original(20));
    await feed.found(repost(21, 500), original(21));
    await feed.found(repost(22, 125), original(22)); // newer than 13, so it waits
    expect(feed.shown().slice(0, 12)).toEqual(before.slice(0, 12));
    expect(feed.shown().filter((n) => ![20, 21].includes(n))).toEqual(before);
    expect(feed.shown().slice(12)).toEqual([15, 12, 14, 20, 17, 16, 21]);
    expect(feed.button()).toBeNull();
  });

  it('isn’t listed twice when a refresh brought the note first', async () => {
    feed.scroll(200);
    await feed.found(repost(20, 75), original(20), () => feed.more([note(20, 105)]));
    expect(feed.shown()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 20]);
  });

  it('never moves what is on screen, and is there back at the top', async () => {
    feed.scroll(200);
    await feed.found(repost(20, 15), original(20)); // above the screen
    await feed.found(repost(21, 45), original(21)); // on it
    expect(feed.shown()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(feed.button()).toBeNull();
    feed.scroll(0);
    expect(feed.shown()).toEqual([1, 20, 2, 3, 4, 21, 5, 6, 7, 8, 9, 10]);
    expect(feed.button()).toBeNull();
  });

  it('leaves the button to the new posts', async () => {
    feed.scroll(200);
    await feed.found(repost(20, 15), original(20));
    await feed.live(note(30, SOON));
    expect(feed.button()).toBe(1);
    await feed.found(repost(31, SOON), original(31)); // reposted just now
    expect(feed.button()).toBe(2);
    expect(feed.shown()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    feed.scroll(0);
    expect(feed.shown().sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 20, 30, 31]);
    expect(feed.button()).toBeNull();
  });
});
