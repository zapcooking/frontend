/**
 * Cooking preferences in the Nourish result (private UI only).
 *
 * Takes the existing per-serving macro estimate and presents it for the
 * cook's household. It never changes scores, macros, prompt version,
 * relay payloads or publishing: it only reads what the card already has.
 * `null` means "personalization adds nothing here": show the standard card.
 */

import type { NourishMacros } from '$lib/nourish/types';
import { honestFigures } from '$lib/nourish/macrosDisplay';

export interface HouseholdMacrosView {
  household: number;
  /** Per-serving estimate × household, whole numbers (kcal to the nearest 10). */
  totals: { kcal: number; protein_g: number; carbs_g: number; fat_g: number };
  /** How the recipe's yield compares, when the recipe states one. */
  yield: { recipeServings: number; fit: 'exact' | 'extra' | 'short' } | null;
  rough: boolean;
}

export function householdMacrosView(
  macros: NourishMacros | null | undefined,
  householdServings: number | null | undefined
): HouseholdMacrosView | null {
  if (!macros?.perServing) return null;
  if (typeof householdServings !== 'number' || !Number.isInteger(householdServings)) return null;
  // One serving is exactly what the card already shows.
  if (householdServings <= 1) return null;

  const per = honestFigures(macros.perServing);
  const h = householdServings;
  const totals = {
    kcal: Math.round((per.kcal * h) / 10) * 10,
    protein_g: per.protein_g * h,
    carbs_g: per.carbs_g * h,
    fat_g: per.fat_g * h
  };

  // Yield comparison only when the recipe's servings were actually parsed,
  // not the engine's assumed default.
  let yieldInfo: HouseholdMacrosView['yield'] = null;
  if (macros.servingsParsed && macros.servingsUsed > 0) {
    const r = macros.servingsUsed;
    yieldInfo = { recipeServings: r, fit: r === h ? 'exact' : r > h ? 'extra' : 'short' };
  }

  return { household: h, totals, yield: yieldInfo, rough: macros.confidence === 'rough' };
}

export function householdYieldCopy(v: HouseholdMacrosView): string | null {
  if (!v.yield) return null;
  const { recipeServings: r, fit } = v.yield;
  if (fit === 'exact') return `The recipe makes ${r} servings, just right for your household.`;
  if (fit === 'extra') {
    const left = r - v.household;
    return `The recipe makes ${r} servings, so ${left} ${left === 1 ? 'serving' : 'servings'} left over.`;
  }
  return `The recipe makes ${r} servings. Scale it up for ${v.household}.`;
}
