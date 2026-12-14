/**
 * Keto-friendly weekday dinner draft, built entirely on the device. Pure.
 *
 * Inputs: real recipes (saved + community catalog, each with its
 * coordinate), the evidence for each (author tag, Nourish carb estimate),
 * the draft settings and the week's current plan. Output: a draft that
 * fills open Monday–Friday dinner slots with matches only, keeps every meal
 * already planned, and explains each slot it leaves alone.
 *
 * Nothing here calls an AI provider, computes a Nourish score, or writes
 * to the planner or grocery list: approval does that, separately.
 */

import { isRecipeCoordinate, totalActiveMinutes } from '../generation';
import { DAY_KEYS, type MealPlan, type MealPlanDayKey } from '../schema';
import { isRecipeEligibleForSlot } from '../slotEligibility';
import { ketoAdaptation, type KetoAdaptation } from './adaptations';
import {
  carbBarFor,
  carbBarWords,
  classifyKetoFit,
  usableCarbs,
  type CarbBar,
  type KetoEvidence,
  type KetoFit
} from './evidence';
import type { KetoDraftSettings } from './request';

export type RecipeOrigin = 'saved' | 'community';

export interface KetoCandidateInput {
  /** Recipe coordinate `30023:<pubkey>:<d>`: a real Zap Cooking recipe. */
  a: string;
  title: string;
  tags: string[];
  ingredients: string[];
  prepTime?: string;
  cookTime?: string;
  servings?: string;
  image?: string;
  origin: RecipeOrigin;
  evidence: KetoEvidence;
  /** Share of ingredients in the pantry (0–1), only when saved pantry-first ranking is on. */
  pantryMatchRatio?: number;
}

export interface RankedCandidate extends KetoCandidateInput {
  fit: KetoFit;
  basis: 'estimate' | 'tag' | null;
  minutes: number | null;
}

export interface DraftMeal {
  day: MealPlanDayKey;
  slot: 'dinner';
  a: string;
  title: string;
  origin: RecipeOrigin;
  image?: string;
  /**
   * `match`: drafted on a usable estimate. `unverified`: an author-tagged
   * recipe with no usable estimate that the cook picked for this slot.
   * `adaptation`: the cook chose a swapped version.
   */
  kind: 'match' | 'unverified' | 'adaptation';
  /** For a match or unverified pick: its evidence. For an adaptation: null (the original's estimate doesn't apply). */
  evidence: KetoEvidence | null;
  adaptation?: KetoAdaptation;
  minutes: number | null;
  /** The recipe's stated servings, as written. */
  servings?: string;
}

export type GapReason = 'occupied' | 'past' | 'no-match';

export interface DraftGap {
  day: MealPlanDayKey;
  reason: GapReason;
  /** For `occupied`: what's already planned. */
  existing?: string;
}

export interface AdaptationIdea extends RankedCandidate {
  adaptation: KetoAdaptation;
}

export interface KetoDraft {
  meals: DraftMeal[];
  gaps: DraftGap[];
  /** All matches in rank order (drafted ones included). */
  matches: RankedCandidate[];
  /** Author-tagged, no usable estimate: unverified options the cook can pick. Never auto-filled. */
  tagged: RankedCandidate[];
  /** No tag and no usable estimate. Shown with their evidence, never offered. */
  unverified: RankedCandidate[];
  over: RankedCandidate[];
  /** Non-matches a cook can choose to adapt for a gap. Never drafted automatically. */
  adaptations: AdaptationIdea[];
  /** Left out because the stated time is over the limit. */
  overTime: number;
  /** Open slots that were asked for (not occupied, not past). */
  openSlots: number;
}

const BASIS_RANK = { both: 0, estimate: 1, tag: 2, none: 3 } as const;

const NOT_DINNER_TAGS = new Set([
  'breakfast',
  'brunch',
  'dessert',
  'desserts',
  'snack',
  'snacks',
  'drink',
  'drinks',
  'beverage',
  'smoothie',
  'baking',
  'cookies'
]);
const DINNER_TAGS = new Set(['dinner', 'supper', 'main', 'main course', 'entree', 'entrée']);

/**
 * The planner treats every recipe as fine for dinner. A dinner draft is
 * stricter: a recipe its author tagged breakfast, dessert, snack or drink
 * is left out, unless it is also tagged dinner or main.
 */
export function isDinnerCandidate(c: { title: string; tags: string[] }): boolean {
  const tags = (c.tags || []).map((t) => t.trim().toLowerCase().replace(/^#/, ''));
  if (tags.some((t) => DINNER_TAGS.has(t))) return true;
  return !tags.some((t) => NOT_DINNER_TAGS.has(t)) && isRecipeEligibleForSlot(c, 'dinner');
}

function basisRank(c: RankedCandidate): number {
  if (c.basis === 'estimate') return c.evidence.authorTag ? BASIS_RANK.both : BASIS_RANK.estimate;
  if (c.basis === 'tag') return BASIS_RANK.tag;
  return BASIS_RANK.none;
}

/**
 * Stronger evidence first (estimate and tag, then estimate, then tag
 * only), then fewer carbs, then saved before community, then pantry match
 * (saved pantry-first only), then title and coordinate so the order never
 * depends on relay timing.
 */
export function compareCandidates(x: RankedCandidate, y: RankedCandidate): number {
  const b = basisRank(x) - basisRank(y);
  if (b) return b;
  const cx = usableCarbs(x.evidence);
  const cy = usableCarbs(y.evidence);
  if (cx !== cy) {
    if (cx === null) return 1;
    if (cy === null) return -1;
    return cx - cy;
  }
  if (x.origin !== y.origin) return x.origin === 'saved' ? -1 : 1;
  const px = x.pantryMatchRatio ?? 0;
  const py = y.pantryMatchRatio ?? 0;
  if (px !== py) return py - px;
  return x.title.localeCompare(y.title) || x.a.localeCompare(y.a);
}

/** Saved beats community when the same recipe arrives from both. */
export function mergeCandidates(groups: KetoCandidateInput[][]): KetoCandidateInput[] {
  const byA = new Map<string, KetoCandidateInput>();
  for (const group of groups) {
    for (const c of group) {
      const prev = byA.get(c.a);
      if (!prev || (prev.origin === 'community' && c.origin === 'saved')) byA.set(c.a, c);
    }
  }
  return [...byA.values()];
}

/** The cook's limit as a bar, or null when none is set (the default applies). */
export function carbLimitBar(settings: Pick<KetoDraftSettings, 'carbLimit'>): CarbBar | null {
  const l = settings.carbLimit;
  return l ? { grams: l.value, atMost: l.atMost === true } : null;
}

export function rankKetoCandidates(
  candidates: readonly KetoCandidateInput[],
  settings: Pick<KetoDraftSettings, 'maxMinutes' | 'carbLimit'>
): { ranked: RankedCandidate[]; overTime: number } {
  const limit = carbLimitBar(settings);
  const maxMinutes = settings.maxMinutes?.value ?? null;
  let overTime = 0;
  const ranked: RankedCandidate[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    if (!isRecipeCoordinate(c.a) || seen.has(c.a)) continue;
    seen.add(c.a);
    if (!isDinnerCandidate(c)) continue;
    const minutes = totalActiveMinutes(c.prepTime, c.cookTime);
    // Unknown time is kept, as in the planner's own filter: it isn't a violation.
    if (maxMinutes !== null && minutes !== null && minutes > maxMinutes) {
      overTime++;
      continue;
    }
    const { fit, basis } = classifyKetoFit(c.evidence, limit);
    ranked.push({ ...c, fit, basis, minutes });
  }
  ranked.sort(compareCandidates);
  return { ranked, overTime };
}

function existingLabel(plan: MealPlan | null | undefined, day: MealPlanDayKey): string | null {
  const slot = plan?.days?.[day]?.slots?.dinner;
  if (!slot) return null;
  if (slot.type === 'recipe') return slot.title || 'a recipe';
  return slot.text;
}

/**
 * The draft. Open slots get matches in rank order, each recipe at most
 * once. Occupied dinners are kept and reported; past weekdays are
 * reported; slots left over when matches run out are reported.
 */
export function buildKetoDraft(input: {
  settings: KetoDraftSettings;
  candidates: readonly KetoCandidateInput[];
  plan: MealPlan | null | undefined;
}): KetoDraft {
  const { settings, plan } = input;
  const { ranked, overTime } = rankKetoCandidates(input.candidates, settings);
  // Only matches fill slots. Tagged recipes are offered, never auto-filled.
  const matches = ranked.filter((c) => c.fit === 'match');
  const tagged = ranked.filter((c) => c.fit === 'tagged');
  const unverified = ranked.filter((c) => c.fit === 'unverified');
  const over = ranked.filter((c) => c.fit === 'over');
  const adaptations: AdaptationIdea[] = [];
  for (const c of [...over, ...tagged, ...unverified]) {
    const adaptation = ketoAdaptation(c.ingredients);
    if (adaptation) adaptations.push({ ...c, adaptation });
  }

  const meals: DraftMeal[] = [];
  const gaps: DraftGap[] = [];
  let next = 0;
  let openSlots = 0;
  for (const day of DAY_KEYS) {
    if (settings.pastDays.includes(day)) {
      gaps.push({ day, reason: 'past' });
      continue;
    }
    if (!settings.days.includes(day)) continue;
    const existing = existingLabel(plan, day);
    if (existing !== null) {
      gaps.push({ day, reason: 'occupied', existing });
      continue;
    }
    openSlots++;
    const pick = matches[next];
    if (!pick) {
      gaps.push({ day, reason: 'no-match' });
      continue;
    }
    next++;
    meals.push(mealFromMatch(day, pick));
  }

  return { meals, gaps, matches, tagged, unverified, over, adaptations, overTime, openSlots };
}

export function mealFromMatch(day: MealPlanDayKey, c: RankedCandidate): DraftMeal {
  const meal: DraftMeal = {
    day,
    slot: 'dinner',
    a: c.a,
    title: c.title,
    origin: c.origin,
    kind: 'match',
    evidence: c.evidence,
    minutes: c.minutes
  };
  if (c.image) meal.image = c.image;
  if (c.servings) meal.servings = c.servings;
  return meal;
}

/**
 * An author-tagged recipe without a usable estimate, picked by the cook for
 * a slot. Labeled unverified; it never counts as a match.
 */
export function mealFromUnverified(day: MealPlanDayKey, c: RankedCandidate): DraftMeal {
  return { ...mealFromMatch(day, c), kind: 'unverified' };
}

/** An adaptation the cook chose for a slot. Carries no carb evidence. */
export function mealFromAdaptation(day: MealPlanDayKey, idea: AdaptationIdea): DraftMeal {
  const meal: DraftMeal = {
    day,
    slot: 'dinner',
    a: idea.a,
    title: idea.title,
    origin: idea.origin,
    kind: 'adaptation',
    evidence: null,
    adaptation: idea.adaptation,
    minutes: idea.minutes
  };
  if (idea.image) meal.image = idea.image;
  if (idea.servings) meal.servings = idea.servings;
  return meal;
}

/** The next match not already in the draft, for "Try another match" on a slot. */
export function nextUnusedMatch(
  draft: Pick<KetoDraft, 'matches'>,
  meals: readonly DraftMeal[],
  current: DraftMeal
): RankedCandidate | null {
  const used = new Set(meals.map((m) => m.a));
  const start = draft.matches.findIndex((m) => m.a === current.a);
  const ordered = start >= 0 ? [...draft.matches.slice(start + 1), ...draft.matches.slice(0, start)] : draft.matches;
  return ordered.find((m) => !used.has(m.a)) ?? null;
}

const DAY_NAMES: Record<MealPlanDayKey, string> = {
  mon: 'Monday',
  tue: 'Tuesday',
  wed: 'Wednesday',
  thu: 'Thursday',
  fri: 'Friday',
  sat: 'Saturday',
  sun: 'Sunday'
};

export function dayName(day: MealPlanDayKey): string {
  return DAY_NAMES[day];
}

/** Why a slot was left alone. Copy is tested. */
export function gapMessage(
  gap: DraftGap,
  ctx: {
    carbLimit: CarbBar | null;
    matchCount: number;
    openSlots: number;
    adaptationCount: number;
    unverifiedOptionCount?: number;
  }
): string {
  const day = DAY_NAMES[gap.day];
  if (gap.reason === 'occupied') {
    return `${day} dinner already has “${gap.existing}”. It stays as it is.`;
  }
  if (gap.reason === 'past') return `${day} has already passed this week, so it’s left as it is.`;
  const found = `${ctx.matchCount} ${ctx.matchCount === 1 ? 'match' : 'matches'} for ${ctx.openSlots} open ${ctx.openSlots === 1 ? 'dinner' : 'dinners'}`;
  const why = `Not enough recipes have a usable Nourish estimate ${carbBarWords(carbBarFor(ctx.carbLimit))} total carbs per serving (${found}).`;
  const options = [
    (ctx.unverifiedOptionCount ?? 0) > 0 ? 'an unverified option' : null,
    ctx.adaptationCount > 0 ? 'an adaptation' : null
  ].filter(Boolean);
  const pick = options.length
    ? ` You can pick ${options.join(' or ')} instead; ${options.length > 1 ? 'neither counts' : 'it won’t count'} as a match.`
    : '';
  return `${day} is still open. ${why}${pick}`;
}
