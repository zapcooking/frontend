/**
 * "This meal" on the Cook page: the existing per-serving estimate times the
 * servings being cooked. Null when that would mislead: the recipe states no
 * single yield, Nourish had to assume one, or the meal has swaps.
 */
import { honestFigures } from '$lib/nourish/macrosDisplay';
import type { NourishMacros } from '$lib/nourish/types';
import { parseServings } from '$lib/nourish/servings';

export interface MealTotal {
  servings: number;
  kcal: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
}

export function mealTotal(input: {
  macros: NourishMacros | null;
  recipeYield: string | null;
  servings: number | null;
  /** Swaps were approved for this meal, including a note that couldn't be matched to the recipe. */
  swapped: boolean;
}): MealTotal | null {
  const { macros, servings, swapped } = input;
  if (!macros?.servingsParsed || !servings || swapped) return null;
  const y = parseServings(input.recipeYield);
  if (!y.parsed || (y.lo !== undefined && y.lo !== y.hi)) return null;
  // From the figures on screen, so "per serving" times the servings always adds up.
  const per = honestFigures(macros.perServing);
  return {
    servings,
    kcal: per.kcal * servings,
    protein_g: per.protein_g * servings,
    carbs_g: per.carbs_g * servings,
    fat_g: per.fat_g * servings
  };
}
