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
import {
  buildKetoDraft,
  gapMessage,
  mealFromAdaptation,
  mealFromUnverified,
  nextUnusedMatch,
  type KetoCandidateInput,
  type KetoDraft
} from './draft';
import {
  DEFAULT_CARB_FILTER_LABEL,
  classifyKetoFit,
  evidenceLines,
  type KetoEvidence
} from './evidence';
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
    // Only usable estimates under 20 g fill slots: tagged-only recipes never do.
    expect(draft.meals.map((m) => [m.day, m.a])).toEqual([
      ['mon', A.S1], // estimate 6 g + author tag
      ['tue', A.S2] // estimate 14 g
    ]);
    expect(draft.gaps).toEqual([
      { day: 'wed', reason: 'occupied', existing: 'White Chicken Chili' },
      { day: 'thu', reason: 'no-match' },
      { day: 'fri', reason: 'no-match' }
    ]);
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

  it('keeps author-tagged recipes without a usable estimate visible as unverified options, not matches', async () => {
    const { draft } = await draftFor('Keto-friendly dinners this week please');
    // Missing (C1), rough (C3) and stale (C5) estimates; all tagged by their authors.
    expect(draft.tagged.map((c) => c.a)).toEqual([A.C5, A.C3, A.C1]);
    expect(draft.matches.map((c) => c.a)).not.toContain(A.C1);
    expect(draft.meals.some((m) => m.kind !== 'match')).toBe(false);
    // The cook can pick one explicitly; it stays labeled and keeps its evidence.
    const picked = mealFromUnverified('thu', draft.tagged.find((c) => c.a === A.C1)!);
    expect(picked).toMatchObject({ day: 'thu', a: A.C1, kind: 'unverified', evidence: { authorTag: 'low-carb', carbs: null } });
  });

  it('labels the default filter exactly', () => {
    expect(DEFAULT_CARB_FILTER_LABEL).toBe('Under 20 g estimated total carbs per serving');
  });

  it('shows the evidence that exists, including missing nutrition data', async () => {
    const { draft } = await draftFor('Keto-friendly dinners this week please');
    const carbonara = draft.tagged.find((c) => c.a === A.C1)!;
    expect(evidenceLines(carbonara.evidence)).toEqual([
      'The author tagged it “low-carb” (not checked by Zap Cooking).',
      'No Nourish nutrition estimate yet.',
      'Unverified: not checked against the default (under 20 g) without a usable estimate, so it’s never filled in for you.'
    ]);
    const salmon = draft.meals[0];
    expect(evidenceLines(salmon.evidence!)).toEqual([
      'The author tagged it “keto” (not checked by Zap Cooking).',
      'Nourish estimates about 6 g total carbs per serving.',
      'Meets the default: under 20 g total carbs per serving.'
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
    expect(settings.carbLimit).toEqual({ value: 15, from: 'request', atMost: false });
    expect(profile).toEqual({ ...SAVED_PROFILE, dietaryGoal: { id: 'keto', maxCarbsPerServing: 25 } });
  });

  it('only recipes with a usable estimate within the limit are matches', async () => {
    const { draft } = await draftFor(message);
    expect(draft.matches.map((c) => c.a)).toEqual([A.S1, A.S2]);
    // Tag-only, missing, rough and stale are not matches under a limit: unverified options at most.
    expect(draft.tagged.map((c) => c.a).sort()).toEqual([A.C1, A.C3, A.C5].sort());
    // The 45-minute sheet-pan chicken is over this week's 40-minute limit.
    expect(draft.overTime).toBe(2);
    const carbonara = draft.tagged.find((c) => c.a === A.C1)!;
    expect(evidenceLines(carbonara.evidence, { grams: 15, atMost: false })).toContain(
      'Unverified: not checked against your limit (under 15 g) without a usable estimate, so it’s never filled in for you.'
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
    const ctx = {
      carbLimit: { grams: 15, atMost: false },
      matchCount: draft.matches.length,
      openSlots: draft.openSlots,
      adaptationCount: draft.adaptations.length,
      unverifiedOptionCount: draft.tagged.length
    };
    expect(gapMessage(draft.gaps[1], ctx)).toBe(
      'Thursday is still open. Not enough recipes have a usable Nourish estimate under 15 g total carbs per serving (2 matches for 4 open dinners). You can pick an unverified option or an adaptation instead; neither counts as a match.'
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
    expect(nextUnusedMatch(draft, draft.meals, draft.meals[0])).toBeNull(); // both matches drafted
    const next = nextUnusedMatch(draft, [draft.meals[0]], draft.meals[0]);
    expect(next?.a).toBe(A.S2); // never an unverified option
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

describe('"under" is <, "at most" is ≤', () => {
  const at = (grams: number): KetoEvidence => ({
    authorTag: null,
    carbs: { grams, confidence: 'estimate', servingsParsed: true, stale: false, source: 'device' }
  });

  it('checks the boundary in both directions, and the default is "under 20"', () => {
    expect(classifyKetoFit(at(20)).fit).toBe('over');
    expect(classifyKetoFit(at(19)).fit).toBe('match');
    expect(classifyKetoFit(at(20), { grams: 20, atMost: false }).fit).toBe('over');
    expect(classifyKetoFit(at(20), { grams: 20, atMost: true }).fit).toBe('match');
    expect(classifyKetoFit(at(21), { grams: 20, atMost: true }).fit).toBe('over');
    expect(evidenceLines(at(20), { grams: 20, atMost: true })).toContain(
      'Meets your limit: at most 20 g total carbs per serving.'
    );
    expect(evidenceLines(at(20))).toContain('Doesn’t meet the default: under 20 g total carbs per serving.');
  });

  it('end to end: the 14 g fajita bowl is out "under 14g" and in "at most 14g"', async () => {
    const under = await draftFor('Keto dinners this week, under 14g carbs');
    expect(under.settings.carbLimit).toEqual({ value: 14, from: 'request', atMost: false });
    expect(under.draft.matches.map((c) => c.a)).toEqual([A.S1]);
    expect(under.draft.over.map((c) => c.a)).toContain(A.S2);
    const atMost = await draftFor('Keto dinners this week, at most 14g carbs');
    expect(atMost.settings.carbLimit).toEqual({ value: 14, from: 'request', atMost: true });
    expect(atMost.draft.matches.map((c) => c.a)).toEqual([A.S1, A.S2]);
  });

  it('a tagged recipe is never a strict-limit match, at any limit', () => {
    const tagged: KetoEvidence = { authorTag: 'keto', carbs: null };
    for (const limit of [{ grams: 100, atMost: true }, { grams: 5, atMost: false }, null]) {
      expect(classifyKetoFit(tagged, limit).fit).toBe('tagged');
    }
    const c: KetoCandidateInput = {
      a: A.C1,
      title: 'Zucchini Noodle Carbonara',
      tags: ['low-carb'],
      ingredients: [],
      origin: 'community',
      evidence: tagged
    };
    const settings = resolveKetoDraftSettings(parseKetoDinnerRequest('keto dinners this week, at most 100g carbs')!, {}, MONDAY_MORNING);
    const draft = buildKetoDraft({ settings, candidates: [c], plan: null });
    expect(draft.meals).toEqual([]);
    expect(draft.tagged.map((x) => x.a)).toEqual([A.C1]);
  });
});
