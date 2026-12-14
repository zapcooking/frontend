/**
 * Approval helpers for the keto dinner draft. Pure.
 *
 * The cook approves two things separately:
 * 1. **Meal-plan updates**: drafted dinners go into open slots only
 *    (`applyGeneratedPlan` with `fill-empty`, which re-checks occupancy at
 *    apply time). An adaptation also adds a line to that day's notes,
 *    because the frozen meal-plan schema has no field for it.
 * 2. **Grocery additions**: ingredients for the drafted dinners only,
 *    scaled to the planned servings where that's reliable and labeled
 *    unscaled where it isn't, merged into the week's grocery list. Pantry
 *    items stay off the list under the same rules as "Add Week to Grocery List".
 */

import type { ConsolidationRow } from '$lib/grocery/consolidation';
import { scaleIngredientLine } from '$lib/ingredientScaling';
import { parseServings } from '$lib/nourish/servings';
import { parseIngredient } from '$lib/utils/ingredientParser';
import type { MealPlan } from '../schema';
import { adaptationDayNote, adaptIngredientLines } from './adaptations';
import type { DraftMeal } from './draft';

/** Meals still placeable now: the slot is empty in the current plan. */
export function placeableMeals(meals: readonly DraftMeal[], plan: MealPlan | null | undefined): DraftMeal[] {
  return meals.filter((m) => !plan?.days?.[m.day]?.slots?.[m.slot]);
}

/** The day's notes with the adaptation line added once. Existing notes are kept. */
export function notesWithAdaptation(existing: string | undefined, meal: DraftMeal): string | null {
  if (meal.kind !== 'adaptation' || !meal.adaptation) return null;
  const line = adaptationDayNote(meal.title, meal.adaptation);
  const current = (existing || '').trim();
  if (current.includes(line)) return current;
  return current ? `${current}\n${line}` : line;
}

/**
 * Occurrence id for a grocery row. A dinner that is on the plan right now
 * uses its slot (`wed:dinner`), so removing it from the planner later
 * drops its groceries, as for any planned meal. A dinner approved for
 * groceries only gets a draft id, so planner edits don't remove it.
 */
export function groceryOccurrenceId(meal: DraftMeal, plan: MealPlan | null | undefined): string {
  const slot = plan?.days?.[meal.day]?.slots?.[meal.slot];
  return slot?.type === 'recipe' && slot.a === meal.a ? `${meal.day}:${meal.slot}` : `keto-draft:${meal.day}`;
}

/**
 * How a dinner's grocery amounts relate to the planned servings.
 *
 * - `scaled`: amounts adjusted from the recipe's yield to the planned servings.
 * - `same`: the recipe already makes the planned servings.
 * - `unknown-yield` / `range-yield` / `no-planned`: amounts stay as written.
 *
 * Scaling reuses the recipe page's `scaleIngredientLine`. A line keeps its
 * original amount (and is labeled unscaled) when scaling it isn't safe:
 * the parser would read a different ingredient name or no amount from the
 * scaled line, which is what happens with ranges like "2-3 cloves".
 */
export type ScalingStatus = 'scaled' | 'same' | 'unknown-yield' | 'range-yield' | 'no-planned';

export interface MealScaling {
  day: DraftMeal['day'];
  a: string;
  title: string;
  /** Servings the cook is planning for, or null when none is set. */
  planned: number | null;
  /** The recipe's yield as written, or null when it doesn't say. */
  recipeYield: string | null;
  status: ScalingStatus;
  /** planned ÷ yield, when `scaled`. */
  factor: number | null;
  /** Lines with an amount that kept it as written. */
  unscaledLines: string[];
}

export function mealScaling(meal: DraftMeal, planned: number | null | undefined): Omit<MealScaling, 'unscaledLines'> {
  const base = {
    day: meal.day,
    a: meal.a,
    title: meal.title,
    planned: planned ?? null,
    recipeYield: meal.servings?.trim() || null,
    factor: null
  };
  const y = parseServings(meal.servings);
  if (!y.parsed) return { ...base, status: 'unknown-yield' };
  if (y.lo !== undefined && y.hi !== undefined && y.lo !== y.hi) return { ...base, status: 'range-yield' };
  if (!planned) return { ...base, status: 'no-planned' };
  if (planned === y.n) return { ...base, status: 'same' };
  return { ...base, status: 'scaled', factor: planned / y.n };
}

/** The line scaled by `factor`, or as written when that isn't safe. */
export function scaleLineSafely(line: string, factor: number): { line: string; scaled: boolean; hasAmount: boolean } {
  const before = parseIngredient(line);
  if (!before.quantity) return { line, scaled: false, hasAmount: false };
  const scaledLine = scaleIngredientLine(line, factor);
  if (scaledLine === line) return { line, scaled: false, hasAmount: true };
  const after = parseIngredient(scaledLine);
  if (!after.quantity || after.name !== before.name) return { line, scaled: false, hasAmount: true };
  return { line: scaledLine, scaled: true, hasAmount: true };
}

/** Key tying a grocery source back to the line it came from. */
export function groceryLineKey(occurrenceId: string, ingredientName: string): string {
  return `${occurrenceId}\u0000${ingredientName}`;
}

export interface DraftGroceryRows {
  rows: ConsolidationRow[];
  scaling: MealScaling[];
  /** `groceryLineKey`s of rows whose amount is as written, not scaled to the plan. */
  unscaled: Set<string>;
}

/**
 * Grocery rows for the drafted dinners; adaptations use their swapped
 * lines. Amounts are scaled to `planned` servings where that's reliable,
 * and every amount that isn't is recorded so the preview can label it.
 */
export function draftGroceryRows(
  meals: readonly DraftMeal[],
  linesByA: ReadonlyMap<string, string[]>,
  plan: MealPlan | null | undefined,
  planned?: number | null
): DraftGroceryRows {
  const rows: ConsolidationRow[] = [];
  const scaling: MealScaling[] = [];
  const unscaled = new Set<string>();
  for (const meal of meals) {
    const lines = linesByA.get(meal.a);
    if (!lines?.length) continue;
    const used = meal.kind === 'adaptation' && meal.adaptation ? adaptIngredientLines(lines, meal.adaptation) : lines;
    const occurrenceId = groceryOccurrenceId(meal, plan);
    const s: MealScaling = { ...mealScaling(meal, planned), unscaledLines: [] };
    scaling.push(s);
    for (const raw of used) {
      let line = raw;
      let asWritten = false;
      if (s.status === 'scaled' && s.factor !== null) {
        const r = scaleLineSafely(raw, s.factor);
        line = r.line;
        asWritten = r.hasAmount && !r.scaled;
      } else if (s.status !== 'same') {
        asWritten = Boolean(parseIngredient(raw).quantity);
      }
      const ingredient = parseIngredient(line);
      if (!ingredient.name) continue;
      if (asWritten) {
        if (s.status === 'scaled') s.unscaledLines.push(raw);
        unscaled.add(groceryLineKey(occurrenceId, ingredient.name));
      }
      rows.push({
        ingredient: { name: ingredient.name, quantity: ingredient.quantity },
        recipeId: meal.a,
        recipeTitle: meal.title,
        occurrenceId
      });
    }
  }
  return { rows, scaling, unscaled };
}

/** Does this grocery item include an amount that wasn't scaled to the plan? */
export function hasUnscaledAmount(
  item: { sources?: readonly { occurrenceId: string; originalName?: string; quantity?: string }[] },
  unscaled: ReadonlySet<string>
): boolean {
  return (item.sources ?? []).some(
    (src) => Boolean(src.quantity) && unscaled.has(groceryLineKey(src.occurrenceId, src.originalName ?? ''))
  );
}

/** What the preview says about a dinner's amounts. Copy is tested. */
export function scalingMessage(s: MealScaling): string {
  const planned = s.planned ? `Planned for ${s.planned}` : 'No serving count set';
  const yieldText = s.recipeYield ? `recipe serves ${s.recipeYield}` : 'recipe yield unknown';
  const head = `${s.title}: ${planned}, ${yieldText}.`;
  switch (s.status) {
    case 'scaled': {
      const n = s.unscaledLines.length;
      return `${head} Amounts scaled to ${s.planned} servings${
        n ? `, except ${n} ${n === 1 ? 'line' : 'lines'} that couldn’t be scaled reliably (unscaled)` : ''
      }.`;
    }
    case 'same':
      return `${head} Amounts as written.`;
    case 'unknown-yield':
      return `${head} Amounts are unscaled, as written in the recipe.`;
    case 'range-yield':
      return `${head} The yield is a range, so amounts are unscaled, as written in the recipe.`;
    case 'no-planned':
      return `${head} Amounts are unscaled, for the recipe’s full yield.`;
  }
}
