import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';

// Link preview cards: our relay's copy is used when public relays have none.

const h = vi.hoisted(() => ({ race: vi.fn(), collect: vi.fn() }));
vi.mock('./recipePackOg.server', () => ({ raceRelays: h.race }));
vi.mock('$lib/relayCollect', () => ({ collect: h.collect }));

import { fetchRecipeEventForOg } from './recipeOg.server';
import {
  resolveReadsOgMeta,
  resolveRecipeOgMeta,
  FALLBACK_ARTICLE_OG
} from './recipeOgHtml.server';
import { FALLBACK_RECIPE_OG } from './recipeOgMeta';
import { HIDDEN_RECIPE_DTAG_PREFIXES } from './consts';
import { DEFAULT_READS_MODERATION } from './reads/moderationConfig';

const key = generateSecretKey();
const pubkey = getPublicKey(key);
const signed = (kind: number, at: number, tags: string[][], content = '') =>
  JSON.parse(JSON.stringify(finalizeEvent({ kind, created_at: at, tags, content }, key)));
const plum = signed(
  30023,
  100,
  [
    ['d', 'plum-cake'],
    ['title', 'Plum Cake']
  ],
  'Plums'
);
const link = nip19.naddrEncode({ kind: 30023, pubkey, identifier: 'plum-cake' });

let ours: any[];
let publicRelays: any[];

beforeEach(() => {
  ours = [plum];
  publicRelays = [];
  h.race.mockReset().mockResolvedValue(null);
  h.collect.mockReset().mockImplementation(async (url: string, subs: Record<string, any>) => {
    const has = url === 'wss://feed.zap.cooking' ? ours : publicRelays;
    const keys = Object.keys(subs);
    return {
      events: Object.fromEntries(
        keys.map((k) => [
          k,
          has.filter(
            (e) => subs[k].kinds.includes(e.kind) && (!subs[k].ids || subs[k].ids.includes(e.id))
          )
        ])
      ),
      done: Object.fromEntries(keys.map((k) => [k, true])),
      closed: {}
    };
  });
});

describe('a recipe only our relay has', () => {
  it('gets its own card, by address or by event id', async () => {
    expect((await resolveRecipeOgMeta(link)).ogTitle).toContain('Plum Cake');
    expect((await resolveRecipeOgMeta(plum.id)).ogTitle).toContain('Plum Cake');
  });

  it('gets the plain card if its author deleted it', async () => {
    publicRelays = [signed(5, 200, [['a', `30023:${pubkey}:plum-cake`]])];
    expect(await resolveRecipeOgMeta(link)).toBe(FALLBACK_RECIPE_OG);
    expect(await resolveRecipeOgMeta(plum.id)).toBe(FALLBACK_RECIPE_OG);
  });

  it('gets the plain card if we block its author', async () => {
    const lists = { ...DEFAULT_READS_MODERATION, blockedPubkeys: [pubkey] };
    expect(await resolveRecipeOgMeta(link, lists)).toBe(FALLBACK_RECIPE_OG);
    expect(await resolveRecipeOgMeta(plum.id, lists)).toBe(FALLBACK_RECIPE_OG);
  });

  it('gets the plain card if we hide it, without asking any relay', async () => {
    const identifier = `${HIDDEN_RECIPE_DTAG_PREFIXES[0]}x`;
    const hidden = nip19.naddrEncode({ kind: 30023, pubkey, identifier });
    expect(await resolveRecipeOgMeta(hidden)).toBe(FALLBACK_RECIPE_OG);
    expect(h.collect).not.toHaveBeenCalled();
    expect(h.race).not.toHaveBeenCalled();
  });
});

it('a public copy is used without waiting for our relay', async () => {
  h.collect.mockImplementation(() => new Promise(() => {}));
  h.race.mockResolvedValue({
    ...plum,
    tags: [
      ['d', 'plum-cake'],
      ['title', 'Public Plum Cake']
    ]
  });
  expect((await fetchRecipeEventForOg(link))?.tags).toContainEqual(['title', 'Public Plum Cake']);
});

describe('an article only our relay has', () => {
  it('gets its own card', async () => {
    expect((await resolveReadsOgMeta(link)).ogTitle).toContain('Plum Cake');
  });

  it('gets the plain card if its author deleted it', async () => {
    publicRelays = [signed(5, 200, [['a', `30023:${pubkey}:plum-cake`]])];
    expect(await resolveReadsOgMeta(link)).toBe(FALLBACK_ARTICLE_OG);
  });

  it('gets the plain card if we block its author, or a word in it', async () => {
    const author = { ...DEFAULT_READS_MODERATION, blockedPubkeys: [pubkey] };
    expect(await resolveReadsOgMeta(link, author)).toBe(FALLBACK_ARTICLE_OG);
    const word = { ...DEFAULT_READS_MODERATION, denylist: ['plums'] };
    expect(await resolveReadsOgMeta(link, word)).toBe(FALLBACK_ARTICLE_OG);
  });
});

describe('when the 4 seconds run out', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const after = <T>(ms: number, value: T) =>
    new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
  const settle = async <T>(card: Promise<T>) => {
    let done = false;
    void card.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(3999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
    return card;
  };
  /** Ours is newer, and one public relay never answers the deletion check. */
  const slowCheck = () => {
    const answer = h.collect.getMockImplementation()!;
    h.collect.mockImplementation(async (url: string, subs: object, opts: { timeoutMs: number }) => {
      if (url !== 'wss://nos.lol') return answer(url, subs);
      const none = Object.fromEntries(Object.keys(subs).map((k) => [k, []]));
      return after(opts.timeoutMs, { events: none, done: {}, closed: {} });
    });
  };
  const older = (dTag = 'plum-cake') => ({
    ...plum,
    created_at: 50,
    tags: [
      ['d', dTag],
      ['title', 'Older Plum Cake']
    ]
  });

  for (const [what, resolve] of [
    ['recipe', resolveRecipeOgMeta],
    ['article', resolveReadsOgMeta]
  ] as const) {
    it(`a ${what} already found on a public relay is used`, async () => {
      slowCheck();
      h.race.mockImplementation(() => after(2500, older()));
      expect((await settle(resolve(link))).ogTitle).toContain('Older Plum Cake');
    });
  }

  it('the newer copy is still used when its check finishes in time', async () => {
    slowCheck();
    h.race.mockImplementation(() => after(1500, older()));
    const card = resolveRecipeOgMeta(link);
    await vi.advanceTimersByTimeAsync(3500);
    const { ogTitle } = await card;
    expect(ogTitle).toContain('Plum Cake');
    expect(ogTitle).not.toContain('Older');
  });

  it('gets the plain card if nothing was found', async () => {
    h.race.mockImplementation(() => new Promise(() => {}));
    h.collect.mockImplementation(() => new Promise(() => {}));
    expect(await settle(resolveRecipeOgMeta(link))).toBe(FALLBACK_RECIPE_OG);
  });

  it('a public copy we hide or block still gets the plain card', async () => {
    slowCheck();
    h.race.mockImplementation((f: { ids?: string[] }) =>
      f.ids ? after(100, null) : after(2500, older(`${HIDDEN_RECIPE_DTAG_PREFIXES[0]}x`))
    );
    expect(await settle(resolveRecipeOgMeta(plum.id))).toBe(FALLBACK_RECIPE_OG);
    h.race.mockImplementation(() => after(2500, older()));
    const lists = { ...DEFAULT_READS_MODERATION, denylist: ['older plum'] };
    expect(await settle(resolveReadsOgMeta(link, lists))).toBe(FALLBACK_ARTICLE_OG);
  });
});
