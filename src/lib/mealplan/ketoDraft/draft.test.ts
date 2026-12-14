/**
 * The keto dinner draft end to end on fixtures: saved + community
 * discovery, Nourish evidence (device cache, published analyses, missing,
 * rough, stale, unparsed servings), a one-week override, and an occupied
 * dinner slot. Real discovery/lookup/draft code; only the data sources
 * are fixtures, and fetch is a tripwire.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The default (network) deps are never used here: every source is injected.
vi.mock('$app/environment', () => ({ browser: false }));
vi.mock('$lib/services/recipeDiscoveryService', () => ({ discoverRecipesForPlanning: vi.fn() }));
vi.mock('$lib/nourish/nourishDiscovery', () => ({ ensurePantryRelaySet: vi.fn() }));
import {
  A,
  COMMUNITY,
  MONDAY_MORNING,
  SAVED,
  WEEK,
  deviceCache,
  fakeHash,
  publishedAnalyses,
  weekWithWednesdayDinner
} from '../../../test/fixtures/ketoDinnerDraft';
import { discoverKetoCandidates, type KetoDiscoveryDeps } from './discover';
import { buildKetoDraft, gapMessage, mealFromAdaptation, nextUnusedMatch, type KetoDraft } from './draft';
import { evidenceLines } from './evidence';
import { parseKetoDinnerRequest, resolveKetoDraftSettings } from './request';
import type { KitchenProfile } from '$lib/kitchenProfile/profile';

const fetchSpy = vi.fn();

beforeEach(() => {
  fetchSpy.mockReset();
  vi.stubGlobal('fetch', fetchSpy);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function deps(): Promise<KetoDiscoveryDeps & { published: ReturnType<typeof vi.fn> }> {
  const device = await deviceCache();
  const pub = await publishedAnalyses();
  const published = vi.fn(async (coords: Array<{ a: string }>) => {
    const out = new Map();
    for (const c of coords) if (pub.has(c.a)) out.set(c.a, pub.get(c.a));
    return out;
  });
  return {
    discover: async (source) => (source === 'saved' ? SAVED : COMMUNITY),
    nourish: {
      readDevice: (pubkey, d) => device.get(`${pubkey}:${d}`) ?? null,
      fetchPublished: published
    },
    hash: fakeHash,
    published
  };
}

const SAVED_PROFILE: KitchenProfile = { householdServings: 4, weeknightMaxMinutes: 45 };

async function draftFor(message: string, profile: KitchenProfile = SAVED_PROFILE): Promise<{ draft: KetoDraft; settings: ReturnType<typeof resolveKetoDraftSettings> }> {
  const ask = parseKetoDinnerRequest(message);
  expect(ask).not.toBeNull();
  const settings = resolveKetoDraftSettings(ask!, profile, MONDAY_MORNING);
  const d = await deps();
  const candidates = await discoverKetoCandidates({ deps: d });
  return { draft: buildKetoDraft({ settings, candidates, plan: weekWithWednesdayDinner() }), settings };
}

describe('discovery: saved + community, real coordinates, evidence', () => {
  it('tags origin (saved wins over the same recipe in the community feed) and keeps real coordinates', async () => {
    const d = await deps();
    const candidates = await discoverKetoCandidates({ deps: d });
    const byA = new Map(candidates.map((c) => [c.a, c]));
    expect(candidates).toHaveLength(9); // 3 saved + 6 community, salmon once
    expect(byA.get(A.S1)!.origin).toBe('saved');
    expect(byA.get(A.C1)!.origin).toBe('community');
    for (const c of candidates) expect(c.a).toMatch(/^30023:[0-9a-f]{64}:[a-z-]+$/);
  });

  it('reads the device cache first and asks the published analyses only for the rest', async () => {
    const d = await deps();
    await discoverKetoCandidates({ deps: d });
    const asked = (d.published.mock.calls[0][0] as Array<{ a: string }>).map((c) => c.a);
    expect(asked).not.toContain(A.S1); // usable on this device already
    expect(asked).toContain(A.S2);
    expect(fetchSpy).not.toHaveBeenCalled(); // no /api/nourish, no AI provider
  });

  it('records each kind of evidence honestly', async () => {
    const candidates = await discoverKetoCandidates({ deps: await deps() });
    const ev = (a: string) => candidates.find((c) => c.a === a)!.evidence;
    expect(ev(A.S1).authorTag).toBe('keto');
    expect(ev(A.S1).carbs).toMatchObject({ grams: 6, source: 'device', stale: false });
    expect(ev(A.S2).carbs).toMatchObject({ grams: 14, source: 'nourish', stale: false });
    expect(ev(A.C1)).toEqual({ authorTag: 'low-carb', carbs: null });
    expect(ev(A.C3).carbs).toMatchObject({ confidence: 'rough' });
    expect(ev(A.C4).carbs).toMatchObject({ servingsParsed: false });
    expect(ev(A.C5).carbs).toMatchObject({ stale: true });
  });
});

describe('draft with saved preferences, no carb limit', () => {
  it('fills open weekday dinners, keeps the occupied Wednesday, and never repeats a recipe', async () => {
    const { draft, settings } = await draftFor('Keto-friendly dinners this week please');
    expect(settings).toMatchObject({
      weekId: WEEK,
      days: ['mon', 'tue', 'wed', 'thu', 'fri'],
      servings: { value: 4, from: 'saved' },
      maxMinutes: { value: 45, from: 'saved' },
      carbLimit: null
    });
    expect(draft.meals.map((m) => [m.day, m.a])).toEqual([
      ['mon', A.S1], // estimate 6 g + author tag
      ['tue', A.S2], // estimate 14 g
      ['thu', A.C5], // tag only (its estimate is stale), alphabetical among tag-only
      ['fri', A.C3] // tag only (its estimate is rough)
    ]);
    expect(draft.gaps).toEqual([{ day: 'wed', reason: 'occupied', existing: 'White Chicken Chili' }]);
    expect(new Set(draft.meals.map((m) => m.a)).size).toBe(draft.meals.length);
  });

  it('leaves out over-time, over-carb and breakfast recipes, and shows why', async () => {
    const { draft } = await draftFor('Keto-friendly dinners this week please');
    const all = [...draft.matches, ...draft.unverified, ...draft.over].map((c) => c.a);
    expect(all).not.toContain(A.S3); // 75 min > 45 min
    expect(draft.overTime).toBe(1);
    expect(all).not.toContain(A.C6); // breakfast
    expect(draft.over.map((c) => c.a)).toEqual([A.C2]); // 52 g
    expect(draft.unverified.map((c) => c.a)).toEqual([A.C4]); // untagged, estimate unusable
  });

  it('shows the evidence that exists, including missing nutrition data', async () => {
    const { draft } = await draftFor('Keto-friendly dinners this week please');
    const carbonara = draft.matches.find((c) => c.a === A.C1)!;
    expect(evidenceLines(carbonara.evidence)).toEqual([
      'The author tagged it “low-carb” (not checked by Zap Cooking).',
      'No Nourish nutrition estimate yet.'
    ]);
    const salmon = draft.meals[0];
    expect(evidenceLines(salmon.evidence!)).toEqual([
      'The author tagged it “keto” (not checked by Zap Cooking).',
      'Nourish estimates about 6 g total carbs per serving.'
    ]);
  });

  it('explains the occupied slot', async () => {
    const { draft } = await draftFor('Keto-friendly dinners this week please');
    expect(gapMessage(draft.gaps[0], { carbLimit: null, matchCount: 5, openSlots: 4, adaptationCount: 1 })).toBe(
      'Wednesday dinner already has “White Chicken Chili”. It stays as it is.'
    );
  });
});

describe('one-week override with a strict total-carb limit', () => {
  const message = 'Keto dinners for 6 this week, under 15g carbs each, in 40 minutes';

  it('the message wins for this draft; saved values are untouched', async () => {
    const profile: KitchenProfile = { ...SAVED_PROFILE, dietaryGoal: { id: 'keto', maxCarbsPerServing: 25 } };
    const { settings } = await draftFor(message, profile);
    expect(settings.servings).toEqual({ value: 6, from: 'request' });
    expect(settings.maxMinutes).toEqual({ value: 40, from: 'request' });
    expect(settings.carbLimit).toEqual({ value: 15, from: 'request' });
    expect(profile).toEqual({ ...SAVED_PROFILE, dietaryGoal: { id: 'keto', maxCarbsPerServing: 25 } });
  });

  it('only recipes with a usable estimate within the limit are matches', async () => {
    const { draft } = await draftFor(message);
    expect(draft.matches.map((c) => c.a)).toEqual([A.S1, A.S2]);
    // Tag-only, missing, rough and stale are not matches under a limit.
    expect(draft.unverified.map((c) => c.a).sort()).toEqual([A.C1, A.C3, A.C5].sort());
    // The 45-minute sheet-pan chicken is over this week's 40-minute limit.
    expect(draft.overTime).toBe(2);
    const carbonara = draft.unverified.find((c) => c.a === A.C1)!;
    expect(evidenceLines(carbonara.evidence, 15)).toContain(
      'Not checked against your 15 g limit: no usable carb estimate.'
    );
  });

  it('drafts the matches, keeps Wednesday, and explains the open Thursday and Friday', async () => {
    const { draft } = await draftFor(message);
    expect(draft.meals.map((m) => [m.day, m.a])).toEqual([
      ['mon', A.S1],
      ['tue', A.S2]
    ]);
    expect(draft.gaps.map((g) => [g.day, g.reason])).toEqual([
      ['wed', 'occupied'],
      ['thu', 'no-match'],
      ['fri', 'no-match']
    ]);
    const ctx = { carbLimit: 15, matchCount: draft.matches.length, openSlots: draft.openSlots, adaptationCount: draft.adaptations.length };
    expect(gapMessage(draft.gaps[1], ctx)).toBe(
      'Thursday is still open. Not enough recipes have a usable Nourish estimate within 15 g total carbs per serving (2 matches for 4 open dinners). You can pick an adaptation instead; it won’t count as a match.'
    );
  });

  it('offers adaptations that never carry the original estimate', async () => {
    const { draft } = await draftFor(message);
    const idea = draft.adaptations.find((x) => x.a === A.C2)!;
    expect(idea.adaptation.swaps).toEqual([
      { from: 'rice', to: 'cauliflower rice' },
      { from: 'sugar', to: null }
    ]);
    const meal = mealFromAdaptation('thu', idea);
    expect(meal.kind).toBe('adaptation');
    expect(meal.evidence).toBeNull();
    expect(JSON.stringify(meal)).not.toMatch(/"grams"|carbs_g|52/);
  });

  it('"Try another match" cycles through unused matches only', async () => {
    const { draft } = await draftFor('Keto-friendly dinners this week please');
    const next = nextUnusedMatch(draft, draft.meals, draft.meals[0]);
    expect(next?.a).toBe(A.C1); // the one match not already drafted
  });
});

describe('the week', () => {
  it('skips weekdays that have passed and says so', async () => {
    const ask = parseKetoDinnerRequest('keto dinners this week')!;
    const thursday = new Date(2026, 11, 17, 8);
    const s = resolveKetoDraftSettings(ask, {}, thursday);
    expect(s.days).toEqual(['thu', 'fri']);
    expect(s.pastDays).toEqual(['mon', 'tue', 'wed']);
    const draft = buildKetoDraft({ settings: s, candidates: [], plan: null });
    expect(draft.gaps.filter((g) => g.reason === 'past').map((g) => g.day)).toEqual(['mon', 'tue', 'wed']);
  });

  it('on a weekend, "this week" drafts the coming week', () => {
    const s = resolveKetoDraftSettings(parseKetoDinnerRequest('keto dinners this week')!, {}, new Date(2026, 11, 19, 10));
    expect(s).toMatchObject({ weekId: '2026-W52', rolledToNextWeek: true, pastDays: [] });
    expect(s.days).toEqual(['mon', 'tue', 'wed', 'thu', 'fri']);
  });
});
