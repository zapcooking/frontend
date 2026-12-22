/**
 * Copy for "What Cheffy remembers": each confirmed preference, where it
 * applies (scope) and how it was learned. Pure, so the wording is tested.
 */

import type { KitchenMemoryNote, KitchenProfileField } from './profile';

/** Where each saved preference is used. Matches what the features actually do. */
export const KITCHEN_PROFILE_SCOPES: Record<KitchenProfileField, string> = {
  householdServings:
    'Recipe ideas in Cheffy (when you turn on “Use my cooking preferences”), Plan with Cheffy servings, and the Nourish household view.',
  weeknightMaxMinutes:
    'Dinners only: Cheffy requests about dinner or tonight (when you turn on “Use my cooking preferences”), and meal plans made only of Monday–Friday dinners.',
  pantryFirst:
    'Recipe ideas in Cheffy (when you turn on “Use my cooking preferences”) and meal-plan ranking on this device. Your pantry list is never sent with it.',
  dietaryGoal:
    'Keto dinner drafts in the Meal Planner, matched on this device. Cheffy sends it only when you also turn on “Share my dietary goal”, and Plan with Cheffy asks first. Carb figures are Nourish estimates of total carbs, not net carbs.',
  swaps:
    'Recipe ideas in Cheffy (when you turn on “Use my cooking preferences”), and a reminder beside the ingredient in Sous Chef.'
};

/** Added to the dietary goal's scope while the Nourish carb line is on. */
export const CARB_LINE_SCOPE =
  "Nourish also compares a recipe's estimated carbs with your limit, on this device.";

function formatDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  });
}

/** "How it was learned" line. A preference saved before notes existed has none. */
export function learnedFrom(note: KitchenMemoryNote | undefined): string {
  if (!note) return 'Saved before Cheffy kept track of how preferences were learned.';
  const on = formatDay(note.on);
  switch (note.source) {
    case 'preferences':
      return `You set this in Preferences on ${on}.`;
    case 'cheffy':
      return `You told Cheffy and tapped Remember on ${on}. The chat itself isn't kept.`;
    case 'suggestion':
      return `You accepted a suggestion based on your own weeknight dinner picks on ${on}.`;
    case 'cheffy-auto':
      return `You told Cheffy on ${on}, and Cheffy remembered it automatically. The chat itself isn't kept.`;
  }
}
