import { readFileSync } from 'node:fs';
import { NDKEvent } from '@nostr-dev-kit/ndk';
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keepPantrySource } from '../relayHints';
import { NoteCopies } from './noteCopies';
import { RepostOriginals, signedCopy } from './repostedNote';

const [authorKey, friendKey] = [generateSecretKey(), generateSecretKey()];
const [AUTHOR, FRIEND] = [authorKey, friendKey].map(getPublicKey);
const post = (content: string, kind = 1, tags: string[][] = []) =>
  finalizeEvent({ kind, created_at: 1000, tags, content }, authorKey);
let at = 2000;
/** A repost of `note`, holding `copy`. */
const repost = (note: Event, copy: unknown = note, tags = [['e', note.id], ['p', AUTHOR]]) =>
  new NDKEvent(
    undefined,
    finalizeEvent(
      { kind: 6, created_at: ++at, tags, content: copy ? JSON.stringify(copy) : '' },
      friendKey
    )
  );

const soup = post('tomato soup');
const bread = post('bread');
const changed = { ...soup, content: 'something else' };

describe('the copy inside a repost', () => {
  it('is used when its author signed it', () => {
    expect(signedCopy(repost(soup))).toMatchObject({ id: soup.id, content: 'tomato soup' });
  });
  it('is used when the repost names no note', () => {
    expect(signedCopy(repost(soup, soup, []))?.id).toBe(soup.id);
  });
  it('is not used when it was changed, or has no signature', () => {
    expect(signedCopy(repost(soup, changed))).toBeNull();
    expect(signedCopy(repost(soup, { ...soup, pubkey: FRIEND }))).toBeNull();
    expect(signedCopy(repost(soup, { ...soup, sig: '' }))).toBeNull();
    expect(signedCopy(repost(soup, { ...soup, sig: undefined }))).toBeNull();
  });
  it('is not used under another id', () => {
    expect(signedCopy(repost(soup, { ...bread, id: soup.id }))).toBeNull();
  });
  it('is not used when the repost names another note', () => {
    expect(signedCopy(repost(soup, bread))).toBeNull();
  });
  it('is not there when the text is something else', () => {
    for (const content of ['', 'hello', 'null', '7', '[]', '{}']) {
      expect(signedCopy({ content, tags: [['e', soup.id]] }), content).toBeNull();
    }
  });
});

/** The feed's own functions, lifted out of the component by name. */
const source = readFileSync('src/components/FoodstrFeedOptimized.svelte', 'utf8');
const lift = (name: string) => {
  const start = source.search(new RegExp(`\\n  function ${name}\\(`));
  if (start < 0) throw new Error(`${name} is no longer in the feed`);
  return source.slice(start, source.indexOf('\n  }\n', start) + 5);
};
const code = ts.transpileModule(
  [
    'keepCopy',
    'getRepostedBy',
    'applyRepostMetadata',
    'buildExpandedEmbeddedRepostEvent',
    'expandRepostEvent',
    'showFoundRepost',
    'handleRealtimeEvent'
  ]
    .map(lift)
    .join('\n'),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }
).outputText;

interface View {
  filterMode?: string;
  authorPubkey?: string;
  authorScope?: string;
  followed?: string[];
  muted?: string[];
}
interface Feed {
  live: (e: NDKEvent) => void;
  shown: () => { id: string; content: string; author: string; by: string | null }[];
  show: (view: View) => void;
  restart: () => void;
}
const makeFeed = new Function(
  'NDKEvent',
  'NoteCopies',
  'keepPantrySource',
  'RepostOriginals',
  'signedCopy',
  'fetchNotes',
  `const $ndk = undefined, isDestroyed = false, events = [], pendingEvents = [];
  let filterMode = 'following', authorPubkey, authorScope = 'all';
  let followedPubkeysForRealtime = [], muted = [];
  // Where a repost goes is olderReposts.test.ts.
  const listOpenedAt = 0, olderReposts = new Set();
  const seenEventIds = new Set(), includeEventCache = new Map(), noteCopies = new NoteCopies();
  const debouncedBatchProcess = () => events.push(...pendingEvents.splice(0));
  const isReply = (e) => e.kind === 1 && e.tags.some((t) => t[0] === 'e');
  const getMutedUsers = () => muted;
  // The food test: remembered by id, and false while the note is missing.
  const passesFeedFilters = (e) => {
    if (!includeEventCache.has(e.id)) includeEventCache.set(e.id, !!expandRepostEvent(e));
    return includeEventCache.get(e.id);
  };
  const repostOriginals = new RepostOriginals(
    fetchNotes, () => [filterMode, authorPubkey, authorScope].join(' '), showFoundRepost
  );
  ${code}
  return {
    live: handleRealtimeEvent,
    shown: () => events.map((e) => ({ id: e.id, content: e.content, author: e.pubkey, by: getRepostedBy(e) })),
    show: (view) => {
      ({ filterMode = 'following', authorPubkey, authorScope = 'all' } = view);
      followedPubkeysForRealtime = view.followed ?? []; muted = view.muted ?? [];
    },
    restart: () => { seenEventIds.clear(); repostOriginals.clear(); }
  };`
) as (...deps: unknown[]) => Feed;

describe('a repost in the feed', () => {
  let relays: Event[];
  let asked: string[][];
  let feed: Feed;
  beforeEach(() => {
    vi.useFakeTimers();
    relays = [soup, bread];
    asked = [];
    const fetchNotes = async (ids: string[]) => {
      asked.push(ids);
      await new Promise((done) => setTimeout(done, 500));
      return relays;
    };
    feed = makeFeed(
      NDKEvent,
      NoteCopies,
      keepPantrySource,
      RepostOriginals,
      signedCopy,
      fetchNotes
    );
  });
  afterEach(() => vi.useRealTimers());
  const wait = () => vi.advanceTimersByTimeAsync(1000);
  const shownSoup = { id: soup.id, content: 'tomato soup', author: AUTHOR, by: FRIEND };

  it('shows its signed copy at once and asks for nothing', async () => {
    feed.live(repost(soup));
    expect(feed.shown()).toEqual([shownSoup]);
    await wait();
    expect(asked).toEqual([]);
  });

  it('shows the original when the copy was changed or is missing', async () => {
    for (const copy of [changed, { ...bread, id: soup.id }, bread, null]) {
      const before = feed.shown().length;
      feed.live(repost(soup, copy));
      expect(feed.shown()).toHaveLength(before);
      await wait();
      expect(feed.shown().slice(before)).toEqual([shownSoup]);
      feed.restart();
    }
  });

  it('shows nothing when the original isn’t found, and asks once', async () => {
    relays = [];
    feed.live(repost(soup, changed));
    await wait();
    feed.live(repost(soup, changed));
    await wait();
    expect(feed.shown()).toEqual([]);
    expect(asked).toEqual([[soup.id]]);
  });

  it('checks what the relays answer too', async () => {
    relays = [changed as Event, bread];
    feed.live(repost(soup, null));
    await wait();
    expect(feed.shown()).toEqual([]);
  });

  it('asks for a page of notes in one request, each once, and lists each once', async () => {
    feed.live(repost(soup, null));
    feed.live(repost(soup, changed));
    feed.live(repost(bread, null));
    await wait();
    expect(asked).toEqual([[soup.id, bread.id]]);
    expect(feed.shown().map((e) => e.id)).toEqual([soup.id, bread.id]);
  });

  it('shows nothing of a kind the feed doesn’t list', async () => {
    feed.live(repost(post('an article', 30023, [['d', 'x']])));
    await wait();
    expect(feed.shown()).toEqual([]);
    expect(asked).toEqual([]);
  });

  it('follows the rules of the view', async () => {
    const reply = post('thanks', 1, [['e', soup.id]]);
    relays = [soup, reply];
    const views: [View, Event, boolean][] = [
      [{ filterMode: 'global' }, soup, true],
      [{ filterMode: 'global' }, reply, false],
      [{ filterMode: 'global', followed: [FRIEND] }, soup, false],
      [{ filterMode: 'global', followed: [AUTHOR] }, soup, false],
      [{ filterMode: 'global', authorPubkey: FRIEND, followed: [FRIEND] }, soup, true],
      [{ filterMode: 'global', authorPubkey: FRIEND, authorScope: 'replies' }, soup, false],
      [{ filterMode: 'following', followed: [FRIEND] }, soup, true],
      [{ filterMode: 'following' }, reply, true],
      [{ filterMode: 'following', muted: [AUTHOR] }, soup, false],
      [{ filterMode: 'following', muted: [FRIEND] }, soup, false]
    ];
    for (const [view, note, shows] of views) {
      feed.restart();
      feed.show(view);
      const before = feed.shown().length;
      feed.live(repost(note, null));
      await wait();
      expect(feed.shown().length - before, JSON.stringify(view)).toBe(shows ? 1 : 0);
    }
  });

  it('isn’t put in another list opened in the meantime', async () => {
    feed.live(repost(soup, null));
    await vi.advanceTimersByTimeAsync(100);
    feed.show({ filterMode: 'global' });
    await wait();
    expect(feed.shown()).toEqual([]);
    // The note is known now, so a repost there is listed at once.
    feed.live(repost(soup, null));
    expect(feed.shown()).toEqual([shownSoup]);
  });

  it('isn’t put in a list that started again', async () => {
    feed.live(repost(soup, null));
    await vi.advanceTimersByTimeAsync(100);
    feed.restart();
    await wait();
    expect(feed.shown()).toEqual([]);
  });
});
