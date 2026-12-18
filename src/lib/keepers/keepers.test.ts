import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiscoveredRecipe } from '$lib/services/recipeDiscoveryService';
import { contextFromSuggestion, parseCookingContext } from '$lib/souschef/cook/context';
import { readNourishEvidence, type NourishReadDeps } from '$lib/souschef/cook/load';
import { computeContentHash } from '$lib/nourish/nourishRelay';
import type { NourishMacros } from '$lib/nourish/types';
import { candidateFromEvent } from '$lib/services/recipeDiscoveryService';
import type NDK from '@nostr-dev-kit/ndk';
import {
  fetchCurrentRecipes,
  findKeepers,
  findOtherRecipes,
  loadKeeperList,
  type KeeperDeps
} from './find';
import { mealTotal } from './mealNutrition';
import { asksForKeepers, describeKeeperRequest, parseKeeperRequest } from './request';
import { minutesText, strictMinutes, strictTotalMinutes } from './time';
import type { Keeper } from './keepers';

vi.mock('$app/environment', () => ({ browser: false }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('') };
});

const FRIDAY = new Date(2026, 11, 18, 12);
const SATURDAY = new Date(2026, 11, 19, 12);
const R = 'What can I make for two in 25 minutes tonight?';
const HOME = { householdServings: 4 };
const parse = (text: string, profile = {}, now = FRIDAY, dinnerByDefault = true) =>
  parseKeeperRequest(text, profile, { now, dinnerByDefault });

describe('strict recipe times', () => {
  const cases: Array<[string, number | null]> = [
    ['10 minutes', 10],
    ['20 Min', 20],
    ['15', 15],
    ['0 min', 0],
    ['** 10 mins', 10],
    ['~20 min', 20],
    ['10 mins.', 10],
    ['1 hour 30 minutes', 90],
    ['1 hour and 10 minutes', 70],
    ['1 hr 15 min', 75],
    ['1h', 60],
    ['1.5 hours', 90],
    ['1½ hours', 90],
    ['1 1/2 hours', 90],
    ['15-20 min', 20],
    ['25–30 min', 30],
    ['3-4 hours', 240],
    // Anything not plainly stated is unknown, never its first number.
    ['45 minutes + 4 hours hrs proofing', null],
    ['15 minutes, 1-24 hours marinating', null],
    ['30 min - 1 hour', null],
    ['5 minutes (+ 1 day)', null],
    ['1 hour 45 from scratch, 45 if using chicken stock', null],
    ['1 day', null],
    ['30 sec', null],
    ['1:30', null],
    ['varies', null],
    ['NA', null],
    ['', null]
  ];
  for (const [raw, want] of cases) {
    it(`${raw || '(empty)'} → ${want}`, () => expect(strictMinutes(raw)).toBe(want));
  }
  it('needs both parts', () => {
    expect(strictTotalMinutes({ prepTime: '5 min', cookTime: '15 min' })).toBe(20);
    expect(strictTotalMinutes({ prepTime: '10 min', cookTime: '0 min' })).toBe(10);
    expect(strictTotalMinutes({ prepTime: '5 min' })).toBeNull();
    expect(strictTotalMinutes({ cookTime: '15 min' })).toBeNull();
  });
  it('words', () => {
    expect([minutesText(1), minutesText(20), minutesText(60), minutesText(90)]).toEqual([
      '1 minute',
      '20 minutes',
      '1 hour',
      '1 hour 30 minutes'
    ]);
  });
});

describe('reading the request', () => {
  it('request R: dinner, 25 minutes, two servings over a household of four', () => {
    expect(parse(R, HOME)).toEqual({
      meal: 'dinner',
      maxMinutes: { value: 25, from: 'request' },
      servings: { value: 2, from: 'request' }
    });
  });
  const limits: Array<[string, number | undefined]> = [
    ['a 25-minute dinner', 25],
    ['dinner in half an hour', 30],
    ['dinner in an hour', 60],
    ['dinner in an hour and a half', 90],
    ['dinner in 1 hour 15 minutes', 75],
    ['dinner in 1.5 hours', 90],
    ['dinner in twenty-five minutes', 25],
    ['dinner in fifteen mins', 15],
    ['10 minutes of prep, 30 minutes in total', 10],
    ['a stew that takes more than 60 minutes', undefined],
    ['dinner for 2', undefined]
  ];
  for (const [text, want] of limits) {
    it(`time: ${text}`, () => expect(parse(text).maxMinutes?.value).toBe(want));
  }
  const servings: Array<[string, number | undefined]> = [
    ['dinner for two', 2],
    ['dinner for the two of us', 2],
    ['dinner for 6 people', 6],
    ['dinner just for me', 1],
    ['dinner for 20 minutes', undefined],
    ['dinner for 3 nights', undefined],
    ['dinner tonight', undefined]
  ];
  for (const [text, want] of servings) {
    it(`servings: ${text}`, () => expect(parse(text).servings?.value).toBe(want));
  }
  it('servings fall back to the saved household, then to nothing', () => {
    expect(parse('dinner', HOME).servings).toEqual({ value: 4, from: 'saved' });
    expect(parse('dinner').servings).toBeNull();
  });
  it('quick: 30 minutes, or a shorter saved weeknight limit', () => {
    const quick = (weeknightMaxMinutes?: number) =>
      parse('a quick dinner', { weeknightMaxMinutes }, SATURDAY).maxMinutes;
    expect(quick()).toEqual({ value: 30, from: 'quick' });
    expect(quick(60)).toEqual({ value: 30, from: 'quick' });
    expect(quick(20)).toEqual({ value: 20, from: 'saved' });
  });
  it('the weeknight limit applies to Monday–Friday dinners only', () => {
    const saved = { weeknightMaxMinutes: 40 };
    expect(parse('dinner', saved, FRIDAY).maxMinutes?.value).toBe(40);
    expect(parse('dinner', saved, SATURDAY).maxMinutes).toBeNull();
    expect(parse('dinner tomorrow', saved, FRIDAY).maxMinutes).toBeNull();
    expect(parse('dinner on Saturday', saved, FRIDAY).maxMinutes).toBeNull();
    expect(parse('a weeknight dinner', saved, SATURDAY).maxMinutes?.value).toBe(40);
    expect(parse('lunch', saved, FRIDAY).maxMinutes).toBeNull();
    expect(parse('dinner in 60 minutes', saved, FRIDAY).maxMinutes?.value).toBe(60);
  });
  it('Find a dinner means dinner unless another meal or course is named', () => {
    expect(parse('').meal).toBe('dinner');
    expect(parse('lunch for two').meal).toBe('lunch');
    expect(parse('a dessert for two').meal).toBeNull();
    expect(parse('something we liked', {}, FRIDAY, false).meal).toBeNull();
  });
  it('says which limits were applied', () => {
    expect(describeKeeperRequest(parse(R, HOME))).toEqual([
      'Dinner',
      '25 minutes or less',
      '2 servings'
    ]);
    expect(describeKeeperRequest(parse('dinner', { ...HOME, weeknightMaxMinutes: 40 }))).toEqual([
      'Dinner',
      '40 minutes or less (your weeknight limit)',
      '4 servings (your household)'
    ]);
  });
});

describe('which typed messages ask for a past favorite', () => {
  for (const text of [
    'What’s a quick dinner we liked?',
    "What's a quick dinner we liked?",
    'Show me my keepers',
    'a dinner the kids really loved',
    'What did we like?',
    'What should we make again?',
    'Find something to make again',
    'a dinner we’d make again',
    'Make again'
  ])
    it(`yes: ${text}`, () => expect(asksForKeepers(text)).toBe(true));
  for (const text of [
    R,
    'How do I make rice again?',
    'How do I remove my keepers?',
    'Delete my keepers',
    'What’s a dinner we didn’t like?',
    'We liked the curry. Can I use less salt?',
    'I’d like a quick dinner',
    'What apples are good keepers for winter?',
    'Make it again but vegan',
    'Something like pizza',
    ''
  ])
    it(`no: ${text || '(empty)'}`, () => expect(asksForKeepers(text)).toBe(false));
});

// ── Lookup ──

const PK = 'a'.repeat(64);
const address = (d: string) => `30023:${PK}:${d}`;
function recipe(
  d: string,
  opts: { prep?: string; cook?: string; tags?: string[]; note?: string } = {}
) {
  const details = [
    opts.prep && `- ⏲️ Prep time: ${opts.prep}`,
    opts.cook && `- 🍳 Cook time: ${opts.cook}`,
    '- 🍽️ Servings: 4'
  ].filter(Boolean);
  return {
    kind: 30023,
    pubkey: PK,
    created_at: 1,
    content: `## Details\n\n${details.join('\n')}\n\n## Ingredients\n\n- 1 cup rice\n\n## Directions\n\n1. Cook the rice${opts.note ?? ''}.\n`,
    tags: [
      ['d', d],
      ['title', d.toUpperCase()],
      ['t', 'zapcooking'],
      ...(opts.tags ?? []).map((t) => ['t', t])
    ]
  };
}
type Ev = ReturnType<typeof recipe>;
const A = recipe('a', { prep: '5 min', cook: '15 min', tags: ['zapcooking-dinner'] });
const B = recipe('b', { prep: '10 min', cook: '15 min' });
const C = recipe('c', { prep: '15 min', cook: '30 min' });

function deps(events: Ev[], community: Ev[] = events): KeeperDeps {
  return {
    fetchCurrent: async (as) =>
      new Map(
        events.map((e) => [address(e.tags[0][1]), e] as const).filter(([a]) => as.includes(a))
      ),
    discoverCommunity: async () =>
      community
        .map((e) => candidateFromEvent(e as never))
        .filter((r): r is DiscoveredRecipe => !!r),
    hash: computeContentHash
  };
}
const keeper = async (e: Ev): Promise<Keeper> => ({
  a: address(e.tags[0][1]),
  hash: await computeContentHash(e.content),
  on: '2026-12-11'
});
const titles = (rs: Array<{ title: string }>) => rs.map((r) => r.title);

describe('finding Keepers', () => {
  const request = parse(R, HOME);

  it('before saving: no Keepers, and A and B only under other recipes', async () => {
    expect(await findKeepers([], request, deps([A, B, C]))).toEqual({
      matches: [],
      notLoaded: 0,
      unclearTime: 0
    });
    expect(titles(await findOtherRecipes([], request, deps([A, B, C])))).toEqual(['A', 'B']);
  });
  it('after saving A: A is the Keeper at 20 minutes, and B stays an other recipe', async () => {
    const saved = [await keeper(A)];
    const r = await findKeepers(saved, request, deps([A, B, C]));
    expect(r.matches).toMatchObject([{ title: 'A', minutes: 20, changed: false }]);
    expect(titles(await findOtherRecipes(saved, request, deps([A, B, C])))).toEqual(['B']);
  });
  it('a 15-minute limit fits none, and keeps the Keeper', async () => {
    const r = await findKeepers([await keeper(A)], parse('dinner in 15 minutes'), deps([A]));
    expect(r).toEqual({
      matches: [],
      notLoaded: 0,
      unclearTime: 0
    });
  });
  it('a missing or partly stated time is never offered for a timed request', async () => {
    const none = recipe('none');
    const prepOnly = recipe('prep', { prep: '5 min' });
    const saved = [await keeper(none), await keeper(prepOnly)];
    expect(await findKeepers(saved, request, deps([none, prepOnly]))).toEqual({
      matches: [],
      notLoaded: 0,
      unclearTime: 2
    });
    // Only Keepers for the right meal count as left out.
    expect(
      (await findKeepers(saved, parse('snack in 20 minutes'), deps([none, prepOnly]))).unclearTime
    ).toBe(0);
    expect(await findOtherRecipes([], request, deps([none, prepOnly]))).toEqual([]);
    // With no limit they are offered, with the time unknown.
    const anyTime = await findKeepers(saved, parse('dinner on Saturday'), deps([none, prepOnly]));
    expect(anyTime.matches.map((m) => m.minutes)).toEqual([null, null]);
    expect(anyTime.unclearTime).toBe(0);
  });
  it('most recently saved first', async () => {
    const saved = [await keeper(A), await keeper(B)];
    expect(titles((await findKeepers(saved, request, deps([A, B]))).matches)).toEqual(['B', 'A']);
  });
  it('uses the tag rule for dinner', async () => {
    const cake = recipe('cake', { prep: '5 min', cook: '5 min', tags: ['dessert'] });
    expect((await findKeepers([await keeper(cake)], request, deps([cake]))).matches).toEqual([]);
  });
  it('an edited recipe is filtered on its current details and marked as changed', async () => {
    const saved = [await keeper(A)];
    const edited = recipe('a', { prep: '5 min', cook: '18 min', note: ' slowly' });
    expect((await findKeepers(saved, request, deps([edited]))).matches).toMatchObject([
      { minutes: 23, changed: true }
    ]);
    const slower = recipe('a', { prep: '5 min', cook: '50 min' });
    expect((await findKeepers(saved, request, deps([slower]))).matches).toEqual([]);
  });
  it('missing, blanked and silent relays: not suggested, and listed by address name', async () => {
    const saved = [await keeper(A)];
    const blank = { ...A, content: '', tags: [...A.tags, ['deleted', 'true']] };
    const silent = { ...deps([]), fetchCurrent: () => Promise.reject(new Error('timeout')) };
    for (const d of [deps([]), deps([blank]), silent]) {
      expect(await findKeepers(saved, request, d)).toEqual({
        matches: [],
        notLoaded: 1,
        unclearTime: 0
      });
      expect(await loadKeeperList(saved, d)).toEqual([{ keeper: saved[0], recipe: null }]);
    }
  });
  it('a community copy from this device that relays no longer have is not offered', async () => {
    expect(titles(await findOtherRecipes([], request, deps([B], [A, B])))).toEqual(['B']);
  });
  it('at most three other recipes', async () => {
    const many = ['a', 'b', 'c', 'd', 'e'].map((d) => recipe(d, { prep: '1 min', cook: '1 min' }));
    expect(await findOtherRecipes([], request, deps(many))).toHaveLength(3);
  });
});

describe('reading recipes from relays', () => {
  const a = `30023:${'a'.repeat(64)}:late`;
  const event = {
    kind: 30023,
    pubkey: 'a'.repeat(64),
    content: 'x',
    created_at: 1,
    tags: [['d', 'late']]
  };
  function fakeNdk() {
    const on: Record<string, (e?: unknown) => void> = {};
    const stop = vi.fn();
    const ndk = {
      subscribe: () => ({ on: (k: string, f: () => void) => (on[k] = f), stop, start() {} })
    };
    return { ndk: ndk as unknown as NDK, emit: (k: string, e?: unknown) => on[k](e), stop };
  }
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('keeps a recipe that a slower relay sends after NDK says the rest are done', async () => {
    const f = fakeNdk();
    const read = fetchCurrentRecipes(f.ndk, [a]);
    f.emit('eose');
    await vi.advanceTimersByTimeAsync(1500);
    expect(f.stop).not.toHaveBeenCalled();
    f.emit('event', event);
    expect([...(await read).keys()]).toEqual([a]);
    expect(f.stop).toHaveBeenCalledTimes(1);
  });
  it('finishes at once when everything has arrived, and gives up on a missing one', async () => {
    const found = fakeNdk();
    const read = fetchCurrentRecipes(found.ndk, [a]);
    found.emit('event', event);
    found.emit('eose');
    expect((await read).size).toBe(1);
    const missing = fakeNdk();
    const none = fetchCurrentRecipes(missing.ndk, [a]);
    missing.emit('eose');
    await vi.advanceTimersByTimeAsync(3000);
    expect((await none).size).toBe(0);
    expect(missing.stop).toHaveBeenCalledTimes(1);
  });
});

describe('opening a suggestion in Sous Chef', () => {
  const open = (servings: Parameters<typeof contextFromSuggestion>[0]['servings'], y = '4') =>
    contextFromSuggestion({ a: address('a'), recipeServings: y, servings });
  it('request, then household, then yield', () => {
    expect(open({ value: 2, from: 'request' })).toMatchObject({
      servings: 2,
      servingsSource: 'session'
    });
    expect(open({ value: 4, from: 'saved' })).toMatchObject({
      servings: 4,
      servingsSource: 'household'
    });
    expect(open(null)).toMatchObject({ servings: 4, servingsSource: 'recipe-yield' });
    expect(open(null, '4-6')).toMatchObject({ servings: null, servingsSource: 'recipe-yield' });
  });
  it('survives being stored, and refuses gated recipes', () => {
    const ctx = open({ value: 2, from: 'request' });
    expect(parseCookingContext(JSON.parse(JSON.stringify(ctx)))).toEqual(ctx);
    expect(
      contextFromSuggestion({ a: `35000:${PK}:x`, recipeServings: '4', servings: null })
    ).toBeNull();
  });
});

describe('Nourish for this meal', () => {
  const macros: NourishMacros = {
    perServing: { kcal: 520, protein_g: 42, carbs_g: 48, fat_g: 14 },
    servingsUsed: 4,
    servingsParsed: true,
    confidence: 'estimate',
    method: 'llm-per100g-v1'
  };
  const base = { macros, recipeYield: '4', servings: 2, swapped: false };
  it('per serving × servings', () => {
    expect(mealTotal(base)).toEqual({
      servings: 2,
      kcal: 1040,
      protein_g: 84,
      carbs_g: 96,
      fat_g: 28
    });
  });
  it('no total without one stated yield, with assumed servings, or with swaps', () => {
    expect(mealTotal({ ...base, recipeYield: null })).toBeNull();
    expect(mealTotal({ ...base, recipeYield: '4-6' })).toBeNull();
    expect(mealTotal({ ...base, macros: { ...macros, servingsParsed: false } })).toBeNull();
    expect(mealTotal({ ...base, swapped: true })).toBeNull();
    expect(mealTotal({ ...base, servings: null })).toBeNull();
    expect(mealTotal({ ...base, macros: null })).toBeNull();
  });

  const r = { pubkey: PK, identifier: 'a', content: 'new text' };
  const reads = (device: string, published: string): NourishReadDeps => ({
    readDevice: () => ({ macros, contentHash: device }),
    fetchPublished: async () => ({ macros, contentHash: published }),
    hash: async (c) => c
  });
  it('an outdated device copy gives way to a current published one, only when asked', async () => {
    const d = reads('old text', 'new text');
    expect(await readNourishEvidence(r, d)).toMatchObject({ source: 'device', current: false });
    expect(await readNourishEvidence(r, d, { preferCurrent: true })).toMatchObject({
      source: 'nourish',
      current: true
    });
    expect(
      await readNourishEvidence(r, reads('old text', 'older'), { preferCurrent: true })
    ).toMatchObject({ current: false });
  });
});
