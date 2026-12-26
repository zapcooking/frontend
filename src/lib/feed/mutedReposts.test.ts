import { readFileSync } from 'node:fs';
import { NDKEvent } from '@nostr-dev-kit/ndk';
import ts from 'typescript';
import { beforeEach, describe, expect, it } from 'vitest';
import { isEventMutedBy, isPubkeyMuted, type MuteList } from '../muteFilter';
import { keepPantrySource } from '../relayHints';
import { NoteCopies } from './noteCopies';

/**
 * A muted person's repost can be the first copy of a note the feed shows, and
 * the mute list can arrive after it. These run the feed's own functions, lifted
 * out of the component by name; the rest of the feed isn't here.
 */
const source = readFileSync('src/components/FoodstrFeedOptimized.svelte', 'utf8');
const lift = (name: string) => {
  const start = source.search(new RegExp(`\\n  function ${name}\\(`));
  if (start < 0) throw new Error(`${name} is no longer in the feed`);
  return source.slice(start, source.indexOf('\n  }\n', start) + 5);
};
const code = ts.transpileModule(
  [
    'forgetSeen',
    'keepCopy',
    'withoutHidden',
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
    'handleRealtimeEvent'
  ]
    .map(lift)
    .join('\n'),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }
).outputText;

interface Feed {
  shown: () => { by: string | null; content: string; time: number }[];
  load: (events: NDKEvent[]) => void;
  saved: (events: NDKEvent[]) => void;
  live: (event: NDKEvent) => void;
  older: (events: NDKEvent[]) => void;
  mutes: (list: Partial<MuteList>) => void;
  remove: (id: string) => void;
  reload: () => void;
}
const makeFeed = new Function(
  'NDKEvent',
  'isEventMutedBy',
  'isPubkeyMuted',
  'NoteCopies',
  'keepPantrySource',
  `const $ndk = undefined, $userPublickey = 'me', $hiddenPosts = new Set();
  let $muteListStore = { muteList: null }, events = [], pendingEvents = [];
  const seenEventIds = new Set(), noteCopies = new NoteCopies();
  // Signatures and missing notes are repostedNote.test.ts; here every copy is good.
  const signedCopy = (e) => (e.content ? JSON.parse(e.content) : null);
  const repostOriginals = { get: () => null, clear() {} };
  const olderReposts = new Set();
  let listOpenedAt = 0;
  const debouncedBatchProcess = () => { events = [...pendingEvents, ...events]; pendingEvents = []; settle(); };
  const passesFeedFilters = (e) => !isMuted(e);
  const settle = () => { if ($muteListStore.muteList || $hiddenPosts.size) events = withoutHidden(events); };
  ${code}
  return {
    shown: () => events.map((e) => ({ by: getRepostedBy(e), content: e.content, time: getEventSortTime(e) })),
    load: (list) => { events = dedupeAndSort([...list.filter(passesFeedFilters), ...events]); settle(); },
    saved: (list) => { events = list; list.forEach((e) => seenEventIds.add(e.id)); settle(); },
    live: (e) => { if (passesFeedFilters(e)) handleRealtimeEvent(e); },
    older: (list) => {
      const page = list.map((e) => expandRepostEvent(e)).filter((e) => passesFeedFilters(e) && isFirstCopy(e));
      events = [...events, ...page]; settle();
    },
    mutes: (list) => { $muteListStore = { muteList: { pubkeys: [], words: [], tags: [], threads: [], ...list } }; settle(); },
    remove: (id) => { $hiddenPosts.add(id); settle(); },
    reload: () => { events = []; forgetSeen(); }
  };`
) as (...deps: unknown[]) => Feed;

const hex = (c: string) => c.repeat(64);
const [AUTHOR, MUTED, FRIEND] = [hex('f'), hex('d'), hex('e')];
const raw = {
  id: hex('1'),
  kind: 1,
  pubkey: AUTHOR,
  content: 'tomato soup',
  tags: [['t', 'soup']],
  created_at: 100,
  sig: ''
};
const note = () => new NDKEvent(undefined, raw);
const repost = (id: string, by: string, time: number, content = JSON.stringify(raw)) =>
  new NDKEvent(undefined, {
    id: hex(id),
    kind: 6,
    pubkey: by,
    content,
    tags: [
      ['e', raw.id],
      ['p', AUTHOR]
    ],
    created_at: time,
    sig: ''
  });
const muting = (...pubkeys: string[]) => ({
  pubkeys: pubkeys.map((value) => ({ type: 'pubkey' as const, value }))
});

describe('a note first shown as a muted person’s repost, when the mute list arrives', () => {
  let feed: Feed;
  beforeEach(() => {
    feed = makeFeed(NDKEvent, isEventMutedBy, isPubkeyMuted, NoteCopies, keepPantrySource);
  });
  const asNote = [{ by: null, content: 'tomato soup', time: 100 }];
  const byFriend = [{ by: FRIEND, content: 'tomato soup', time: 200 }];

  it('stays as the note itself', () => {
    feed.load([repost('2', MUTED, 300), note()]);
    expect(feed.shown()[0].by).toBe(MUTED);
    feed.mutes(muting(MUTED));
    expect(feed.shown()).toEqual(asNote);
  });
  it('stays as a repost by someone who isn’t muted, at that repost’s time', () => {
    feed.load([
      repost('2', MUTED, 300),
      repost('3', FRIEND, 200),
      new NDKEvent(undefined, { ...raw, id: hex('9'), content: 'bread', created_at: 250 })
    ]);
    feed.mutes(muting(MUTED));
    expect(feed.shown().map((e) => e.time)).toEqual([250, 200]);
    expect(feed.shown()[1]).toEqual(byFriend[0]);
  });
  it('goes when there is no other copy, and a later one shows it', () => {
    feed.load([repost('2', MUTED, 300)]);
    feed.mutes(muting(MUTED));
    expect(feed.shown()).toEqual([]);
    feed.live(repost('4', MUTED, 400));
    expect(feed.shown()).toEqual([]);
    feed.live(repost('3', FRIEND, 200));
    expect(feed.shown()).toEqual(byFriend);
    feed.live(note());
    expect(feed.shown()).toEqual(byFriend);
  });
  it('finds copies that came live, or in an older page', () => {
    for (const add of ['live', 'older', 'load'] as const) {
      feed.reload();
      feed.mutes({});
      feed.load([repost('2', MUTED, 300)]);
      if (add === 'live') feed.live(note());
      else feed[add]([note()]);
      expect(feed.shown(), add).toHaveLength(1);
      feed.mutes(muting(MUTED));
      expect(feed.shown(), add).toEqual(asNote);
    }
  });
  it('finds a repost that came live', () => {
    feed.load([repost('2', MUTED, 300)]);
    feed.live(repost('3', FRIEND, 200));
    expect(feed.shown()[0].by).toBe(MUTED);
    feed.mutes(muting(MUTED));
    expect(feed.shown()).toEqual(byFriend);
  });
  it('works for posts saved from an earlier visit', () => {
    const saved = Object.assign({}, raw, { _repostedBy: MUTED, _repostCreatedAt: 300 });
    feed.saved([saved as unknown as NDKEvent]);
    feed.mutes(muting(MUTED));
    expect(feed.shown()).toEqual([]);
    feed.live(note());
    expect(feed.shown()).toEqual(asNote);
  });
  it('works for older posts, and never shows a note twice', () => {
    feed.older([repost('2', MUTED, 300), repost('3', FRIEND, 200), note()]);
    expect(feed.shown()).toHaveLength(1);
    feed.mutes(muting(MUTED));
    expect(feed.shown()).toEqual(byFriend);
  });
  it('goes when everyone who reposted it is muted', () => {
    feed.load([repost('2', MUTED, 300), repost('3', FRIEND, 200)]);
    feed.mutes(muting(MUTED, FRIEND));
    expect(feed.shown()).toEqual([]);
  });

  it('stays hidden when its author, words, tag or thread are muted', () => {
    const lists: Partial<MuteList>[] = [
      muting(MUTED, AUTHOR),
      { ...muting(MUTED), words: [{ type: 'word', value: 'tomato' }] },
      { ...muting(MUTED), tags: [{ type: 'tag', value: 'soup' }] },
      { ...muting(MUTED), threads: [{ type: 'thread', value: raw.id }] }
    ];
    for (const list of lists) {
      feed.reload();
      feed.mutes({});
      // The last names the note without its text, so words can't be checked on it.
      feed.load([repost('2', MUTED, 300), note(), repost('3', FRIEND, 200, '')]);
      feed.mutes(list);
      expect(feed.shown()).toEqual([]);
      feed.live(repost('4', FRIEND, 400, ''));
      expect(feed.shown()).toEqual([]);
    }
  });
  it('stays gone when it was deleted here', () => {
    feed.load([repost('2', MUTED, 300), note()]);
    feed.remove(raw.id);
    feed.mutes(muting(MUTED));
    expect(feed.shown()).toEqual([]);
    feed.live(repost('3', FRIEND, 200));
    expect(feed.shown()).toEqual([]);
  });
  it('prefers a copy with the note’s text', () => {
    feed.load([repost('2', MUTED, 300), repost('3', FRIEND, 200, ''), note()]);
    feed.mutes(muting(MUTED));
    expect(feed.shown()).toEqual(asNote);
  });
  it('forgets copies when the feed starts again', () => {
    feed.load([repost('2', MUTED, 300), note()]);
    feed.reload();
    feed.load([repost('2', MUTED, 300)]);
    feed.mutes(muting(MUTED));
    expect(feed.shown()).toEqual([]);
  });
});
