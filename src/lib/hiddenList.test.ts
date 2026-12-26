/** The "hide everywhere" list: which posts it hides, and what stays. Made-up keys only. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import { nip19 } from 'nostr-tools';

// The filter remembers what went by only in a browser.
vi.hoisted(() => vi.stubGlobal('window', { addEventListener: () => {} }));

import {
  BLOCKED_PUBKEYS,
  blockedEventIds,
  hiddenListVersion,
  isBlockedEvent,
  isBlockedPubkey,
  isSpamPubkey,
  setHiddenList,
  setOwnPubkey,
  type BlockableEvent
} from './blockedAccounts';
import { isBlockedLink } from './blockedLinks';
import { hiddenPosts } from './deletedPosts';
import { addressOf, hashOf, parseHiddenList, readTarget } from './hiddenList';
import { isBlockedReadsPointer, naddrFromEvent } from './reads/moderation';
import { whyNotABite } from './bites/rules';

const BAD = 'b'.repeat(64);
const COOK = 'a'.repeat(64);
const BAD_POST = '1'.repeat(64);
const none = new Set<string>();
const nothing = { accounts: [], posts: [], addresses: [] };
const soup = addressOf(30023, COOK, 'Soup: hot');

let n = 0;
const note = (over: BlockableEvent = {}): BlockableEvent => ({
  id: (++n).toString(16).padStart(64, '0'),
  pubkey: COOK,
  kind: 1,
  tags: [],
  content: 'made-up',
  ...over
});
const hide = (list: { accounts?: string[]; posts?: string[]; addresses?: string[] }) =>
  setHiddenList({
    accounts: (list.accounts ?? []).map(hashOf),
    posts: (list.posts ?? []).map(hashOf),
    addresses: (list.addresses ?? []).map(hashOf)
  });

beforeEach(() => {
  setOwnPubkey('');
  setHiddenList(nothing);
});

it('hashes the way docs/hidden-list.md tells the apps to', () => {
  // printf '%s' aaaa… | shasum -a 256
  expect(hashOf(COOK)).toBe('ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb');
  expect(soup).toBe(`30023:${COOK}:Soup: hot`);
});

describe('which events are hidden', () => {
  const badPost = note({ id: BAD_POST });
  const recipe = note({ kind: 30023, tags: [['d', 'Soup: hot']] });
  const cases: [string, BlockableEvent, boolean][] = [
    ["a hidden account's note", note({ pubkey: BAD }), true],
    ['its comment', note({ pubkey: BAD, kind: 1111 }), true],
    ['a repost of it', note({ kind: 6, content: JSON.stringify(note({ pubkey: BAD })) }), true],
    ['an empty repost of it', note({ kind: 6, content: '', tags: [['p', BAD]] }), true],
    ['a zap from it', note({ kind: 9735, tags: [['P', BAD]] }), true],
    ['a note that mentions it', note({ tags: [['p', BAD]] }), false],
    ['a hidden post', badPost, true],
    ['a repost of it', note({ kind: 6, content: JSON.stringify(badPost) }), true],
    ['a kind 16 repost of it', note({ kind: 16, content: JSON.stringify(badPost) }), true],
    ['an empty repost of it', note({ kind: 6, content: '', tags: [['e', BAD_POST]] }), true],
    ['a quote of it, which keeps its own words', note({ tags: [['q', BAD_POST]] }), false],
    ["the same cook's other posts", note(), false],
    ['a hidden recipe', recipe, true],
    ['an edit of it, with a new id', { ...recipe, id: 'e'.repeat(64) }, true],
    ['a repost of it', note({ kind: 16, content: '', tags: [['a', soup]] }), true],
    ["the same cook's other recipe", note({ kind: 30023, tags: [['d', 'bread']] }), false],
    ['a broken repost', note({ kind: 6, content: '{oops' }), false]
  ];
  for (const [name, event, hidden] of cases) {
    it(`${hidden ? 'hides' : 'keeps'} ${name}`, () => {
      expect(isBlockedEvent(event)).toBe(false);
      hide({ accounts: [BAD], posts: [BAD_POST], addresses: [soup] });
      expect(isBlockedEvent(event)).toBe(hidden);
      setHiddenList(nothing);
      expect(isBlockedEvent(event)).toBe(false);
    });
  }

  it('reads keys and ids in any case', () => {
    hide({ accounts: [BAD], posts: [BAD_POST] });
    expect(isBlockedPubkey(BAD.toUpperCase())).toBe(true);
    for (const junk of [undefined, null, 7, '', COOK]) expect(isBlockedPubkey(junk)).toBe(false);
  });
});

it('leaves private messages and relay lists of a hidden account alone', () => {
  hide({ accounts: [BAD] });
  for (const kind of [4, 1059, 10002, 10050])
    expect(isBlockedEvent(note({ pubkey: BAD, kind }))).toBe(false);
  expect(isSpamPubkey(BAD)).toBe(false);
  // The spam accounts stay blocked there, as before.
  const [spam] = BLOCKED_PUBKEYS;
  expect(isBlockedEvent(note({ pubkey: spam, kind: 4 }))).toBe(true);
  expect(isSpamPubkey(spam)).toBe(true);
});

it('never keeps someone from their own records', () => {
  const plan = note({ pubkey: BAD, kind: 30078, tags: [['d', 'plan']] });
  const follows = note({ pubkey: BAD, kind: 3 });
  const post = note({ pubkey: BAD, id: BAD_POST });
  hide({ accounts: [BAD], posts: [BAD_POST], addresses: [addressOf(30078, BAD, 'plan')] });
  for (const event of [plan, follows, post]) expect(isBlockedEvent(event)).toBe(true);
  setOwnPubkey(BAD);
  for (const event of [plan, follows, post]) expect(isBlockedEvent(event)).toBe(false);
  // Sharing someone else's hidden post doesn't make it theirs.
  hide({ posts: [BAD_POST] });
  const shared = note({ pubkey: BAD, kind: 6, content: JSON.stringify(note({ id: BAD_POST })) });
  expect(isBlockedEvent(shared)).toBe(true);
  setOwnPubkey(COOK);
  expect(isBlockedEvent(note({ pubkey: BAD, id: BAD_POST }))).toBe(true);
});

describe('posts already on screen', () => {
  it('go when their author is hidden, though an empty repost came by later', () => {
    const post = note({ pubkey: BAD });
    const empty = (who: string) =>
      note({
        kind: 6,
        pubkey: who,
        content: '',
        tags: [
          ['e', post.id!],
          ['p', BAD]
        ]
      });
    isBlockedEvent(empty(COOK));
    isBlockedEvent(post);
    isBlockedEvent(empty(COOK));
    hide({ accounts: [BAD] });
    expect(get(hiddenPosts).has(post.id!)).toBe(true);

    // Someone whose own post is hidden still sees it, whoever reposts it.
    setOwnPubkey(BAD);
    hide({ posts: [post.id!] });
    isBlockedEvent(empty(COOK));
    hide({ posts: [post.id!, 'f'.repeat(64)] });
    expect(get(hiddenPosts).has(post.id!)).toBe(false);
    setOwnPubkey('');
  });

  it('go when the list arrives, and come back on an undo', () => {
    const carried = note({ pubkey: BAD });
    const theirs = note({ pubkey: BAD });
    const fine = note();
    for (const e of [theirs, fine, note({ kind: 6, content: JSON.stringify(carried) })])
      expect(isBlockedEvent(e)).toBe(false);
    hide({ accounts: [BAD] });
    // The feed shows a reposted note under the note's own id.
    expect(get(hiddenPosts).has(theirs.id!)).toBe(true);
    expect(get(hiddenPosts).has(carried.id!)).toBe(true);
    expect(get(hiddenPosts).has(fine.id!)).toBe(false);
    setHiddenList(nothing);
    expect(get(hiddenPosts).has(theirs.id!)).toBe(false);
    expect(get(blockedEventIds).has(carried.id!)).toBe(false);
  });
});

it('covers links, article pointers and Bites', () => {
  const recipe = { id: 'c'.repeat(64), kind: 30023, pubkey: COOK, tags: [['d', 'Soup: hot']] };
  const naddr = naddrFromEvent(recipe)!;
  const links = [
    `/${nip19.npubEncode(BAD)}`,
    `/${nip19.noteEncode(BAD_POST)}`,
    `/${nip19.neventEncode({ id: BAD_POST })}`,
    `/${BAD_POST}`,
    `/recipe/${naddr}`
  ];
  const pointers = [{ pubkey: BAD }, { eventId: BAD_POST, pubkey: COOK }, { pubkey: COOK, naddr }];
  const clip = {
    id: BAD_POST,
    kind: 22,
    pubkey: COOK,
    content: '',
    created_at: 1,
    sig: '',
    tags: [
      ['imeta', 'url https://made-up.example/a.mp4', 'm video/mp4'],
      ['t', 'foodstr']
    ]
  };
  const verdicts = () => [
    ...links.map((l) => isBlockedLink(l, none)),
    ...pointers.map((p) => isBlockedReadsPointer(p)),
    whyNotABite(clip, 100) !== null
  ];
  expect(verdicts()).toEqual(Array(9).fill(false));
  hide({ accounts: [BAD], posts: [BAD_POST], addresses: [soup] });
  expect(verdicts()).toEqual(Array(9).fill(true));
  expect(isBlockedLink(`/${nip19.npubEncode(COOK)}`, none)).toBe(false);
});

it('has a version that changes with the list, whatever its order', () => {
  expect(hiddenListVersion()).toBe('');
  hide({ accounts: [BAD, COOK] });
  const first = hiddenListVersion();
  hide({ accounts: [COOK, BAD] });
  expect(hiddenListVersion()).toBe(first);
  hide({ posts: [BAD, COOK] });
  expect(hiddenListVersion()).not.toBe(first);
});

describe('reading the list', () => {
  const good = { version: 1, accounts: [hashOf(BAD)], posts: [], addresses: [] };
  it('takes a whole list', () => {
    expect(parseHiddenList(good)).toEqual({ accounts: [hashOf(BAD)], posts: [], addresses: [] });
    expect(parseHiddenList({ version: 1, ...nothing })).toEqual(nothing);
  });
  const broken: [string, unknown][] = [
    ['nothing', null],
    ['an error answer', { error: 'unavailable' }],
    ['an empty object', {}],
    ['a part missing', { version: 1, accounts: [], posts: [] }],
    ['a newer format', { ...good, version: 2 }],
    ['something that is not a hash', { ...good, posts: ['soup'] }]
  ];
  for (const [name, data] of broken)
    it(`refuses ${name}`, () => expect(parseHiddenList(data)).toBeNull());
});

describe('what an admin pastes', () => {
  const naddr = nip19.naddrEncode({ kind: 30023, pubkey: COOK, identifier: 'Soup: hot' });
  const cases: [string, string, unknown][] = [
    ['an npub', nip19.npubEncode(BAD), { type: 'account', value: BAD }],
    ['an nprofile', nip19.nprofileEncode({ pubkey: BAD }), { type: 'account', value: BAD }],
    ['a note', ` nostr:${nip19.noteEncode(BAD_POST)}\n`, { type: 'post', value: BAD_POST }],
    [
      'a link to a post',
      `https://zap.cooking/${nip19.neventEncode({ id: BAD_POST, kind: 1 })}?utm=x`,
      { type: 'post', value: BAD_POST }
    ],
    ['a link to a recipe', `https://zap.cooking/recipe/${naddr}`, { type: 'address', value: soup }],
    ['an address', soup, { type: 'address', value: soup }],
    ['bare hex, which could be either', BAD, { problem: 'unclear' }],
    [
      'an nevent of a recipe, which an edit would get around',
      nip19.neventEncode({ id: BAD_POST, kind: 30023 }),
      { problem: 'needs-address' }
    ],
    ['a mistyped npub', nip19.npubEncode(BAD).slice(0, -1) + 'x', { problem: 'unknown' }],
    ['some other page', 'https://zap.cooking/recipes', { problem: 'unknown' }]
  ];
  for (const [name, text, expected] of cases)
    it(name, () => expect(readTarget(text)).toEqual(expected));
});
