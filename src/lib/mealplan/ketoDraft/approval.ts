/**
 * Approval helpers for the keto dinner draft. Pure.
 *
 * The cook approves two things separately:
 * 1. **Meal-plan updates**: drafted dinners go into open slots only
 *    (`applyGeneratedPlan` with `fill-empty`, which re-checks occupancy at
 *    apply time). An adaptation also adds a line to that day's notes,
 *    because the frozen meal-plan schema has no field for it.
 * 2. **Grocery additions**: ingredients for the drafted dinners only,
 *    merged into the week's grocery list. Pantry items stay off the list
 *    under the same rules as "Add Week to Grocery List".
 */

import type { ConsolidationRow } from '$lib/grocery/consolidation';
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

/** Grocery rows for the drafted dinners; adaptations use their swapped lines. */
export function draftGroceryRows(
  meals: readonly DraftMeal[],
  linesByA: ReadonlyMap<string, string[]>,
  plan: MealPlan | null | undefined
): ConsolidationRow[] {
  const rows: ConsolidationRow[] = [];
  for (const meal of meals) {
    const lines = linesByA.get(meal.a);
    if (!lines?.length) continue;
    const used = meal.kind === 'adaptation' && meal.adaptation ? adaptIngredientLines(lines, meal.adaptation) : lines;
    const occurrenceId = groceryOccurrenceId(meal, plan);
    for (const line of used) {
      const ingredient = parseIngredient(line);
      if (!ingredient.name) continue;
      rows.push({
        ingredient: { name: ingredient.name, quantity: ingredient.quantity },
        recipeId: meal.a,
        recipeTitle: meal.title,
        occurrenceId
      });
    }
  }
  return rows;
}
