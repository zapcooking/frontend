/**
 * Evidence for "is this dinner keto-friendly?", per recipe. Pure.
 *
 * Two kinds of evidence exist, and the draft shows whichever is there:
 *
 * - **The author's tag** (`keto`, `low-carb`, …). Self-declared, not checked.
 * - **Nourish's estimate of total carbs per serving** (prompt v4 macros).
 *   An estimate counts for matching only when it is usable: normal
 *   confidence (not `rough`), the recipe states its servings (not the
 *   engine's assumed 4), and it was made for the recipe text as it is now
 *   (content hash matches).
 *
 * Missing data is shown as missing, never as a fit. Net carbs are not
 * part of this: Nourish estimates total carbs only.
 */

import type { NourishMacros } from '$lib/nourish/types';

/** Nourish's own low-carb bucket (`carbs:under20`): the default bar when no limit is set. */
export const KETO_DEFAULT_CARBS = 20;

const KETO_TAGS = new Set([
  'keto',
  'ketogenic',
  'keto-friendly',
  'ketofriendly',
  'low-carb',
  'lowcarb',
  'low carb',
  'lchf'
]);

export interface CarbEstimate {
  /** Estimated total carbs per serving, whole grams (Nourish's honest rounding). */
  grams: number;
  confidence: 'estimate' | 'rough';
  /** The recipe stated its servings; otherwise the per-serving figure assumes 4. */
  servingsParsed: boolean;
  /** Made for an earlier version of the recipe text (or the version can't be checked). */
  stale: boolean;
  /** Where it was read: this device's Nourish cache or the published Nourish analysis. */
  source: 'device' | 'nourish';
}

export interface KetoEvidence {
  /** The author's tag as written, e.g. "keto". Null when none. */
  authorTag: string | null;
  carbs: CarbEstimate | null;
}

/** The first keto-ish tag the author put on the recipe (tags only, not the title). */
export function authorKetoTag(tags: readonly string[] | undefined): string | null {
  for (const raw of tags ?? []) {
    const t = String(raw || '')
      .trim()
      .toLowerCase()
      .replace(/^#/, '');
    if (KETO_TAGS.has(t)) return raw.trim().replace(/^#/, '');
  }
  return null;
}

/**
 * A carb estimate from Nourish macros, or null when there are none.
 * `recipeHash` is the SHA-256 of the recipe content as discovered now;
 * `scoreHash` the hash the score was made for. Either missing counts as
 * stale, the same rule as `isNourishStale`.
 */
export function carbEstimateFromMacros(
  macros: NourishMacros | null | undefined,
  hashes: { recipeHash?: string | null; scoreHash?: string | null },
  source: CarbEstimate['source']
): CarbEstimate | null {
  const carbs = macros?.perServing?.carbs_g;
  if (typeof carbs !== 'number' || !Number.isFinite(carbs) || carbs < 0) return null;
  const stale = !hashes.recipeHash || !hashes.scoreHash || hashes.recipeHash !== hashes.scoreHash;
  return {
    grams: Math.round(carbs),
    confidence: macros?.confidence === 'rough' ? 'rough' : 'estimate',
    servingsParsed: macros?.servingsParsed === true,
    stale,
    source
  };
}

/** The grams usable for matching, or null. */
export function usableCarbs(e: KetoEvidence): number | null {
  const c = e.carbs;
  if (!c || c.stale || c.confidence !== 'estimate' || !c.servingsParsed) return null;
  return c.grams;
}

/**
 * - `match`: shown as a match and can be drafted.
 * - `over`: a usable estimate is above the bar. Not drafted.
 * - `unverified`: not enough evidence to call it a match. Not drafted.
 */
export type KetoFit = 'match' | 'over' | 'unverified';

export interface KetoFitResult {
  fit: KetoFit;
  /** What the match rests on. */
  basis: 'estimate' | 'tag' | null;
}

/**
 * With a strict limit, only a usable estimate within it is a match: a tag
 * alone, a rough estimate or a missing one is `unverified`. Without a limit,
 * a usable estimate under Nourish's 20 g bucket is a match, and so is the
 * author's tag when there's no usable estimate; a usable estimate at or
 * above 20 g is `over`, whatever the tag says.
 */
export function classifyKetoFit(e: KetoEvidence, carbLimit?: number | null): KetoFitResult {
  const grams = usableCarbs(e);
  if (typeof carbLimit === 'number') {
    if (grams === null) return { fit: 'unverified', basis: null };
    return grams <= carbLimit ? { fit: 'match', basis: 'estimate' } : { fit: 'over', basis: null };
  }
  if (grams !== null) {
    return grams < KETO_DEFAULT_CARBS
      ? { fit: 'match', basis: 'estimate' }
      : { fit: 'over', basis: null };
  }
  return e.authorTag ? { fit: 'match', basis: 'tag' } : { fit: 'unverified', basis: null };
}

/**
 * What the draft says about a recipe: every piece of evidence that exists,
 * and plainly what's missing. Copy is tested.
 */
export function evidenceLines(e: KetoEvidence, carbLimit?: number | null): string[] {
  const lines: string[] = [];
  if (e.authorTag) lines.push(`The author tagged it “${e.authorTag}” (not checked by Zap Cooking).`);
  const c = e.carbs;
  if (!c) {
    lines.push('No Nourish nutrition estimate yet.');
  } else if (c.stale) {
    lines.push(
      'Nourish has an estimate for an earlier version of this recipe, so it isn’t used.'
    );
  } else if (c.confidence === 'rough') {
    lines.push(
      `Nourish has only a rough estimate (about ${c.grams} g total carbs per serving), so it isn’t used for matching.`
    );
  } else if (!c.servingsParsed) {
    lines.push(
      `Nourish estimates about ${c.grams} g total carbs per serving, assuming 4 servings because the recipe doesn’t say. Not used for matching.`
    );
  } else {
    lines.push(`Nourish estimates about ${c.grams} g total carbs per serving.`);
  }
  const fit = classifyKetoFit(e, carbLimit);
  if (typeof carbLimit === 'number') {
    if (fit.fit === 'match') lines.push(`Within your ${carbLimit} g limit.`);
    else if (fit.fit === 'over') lines.push(`Over your ${carbLimit} g limit.`);
    else lines.push(`Not checked against your ${carbLimit} g limit: no usable carb estimate.`);
  } else if (fit.fit === 'over') {
    lines.push(`That’s more than a typical keto dinner (under ${KETO_DEFAULT_CARBS} g).`);
  }
  return lines;
}
