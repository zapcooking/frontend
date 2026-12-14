/**
 * Cooking preferences → "Plan with Cheffy" form defaults.
 *
 * The profile prefills the planner's servings and max-minutes inputs, and
 * a saved "pantry first" preference turns on **local** pantry ranking
 * (see `$lib/mealplan/planRequest`). It never switches on the Use My
 * Pantry chip, which is the manual, per-plan choice that sends pantry
 * names to the AI provider. Whatever the cook sets in the form for this
 * plan wins; nothing here writes back to the profile, the meal-plan
 * payload or the grocery contract.
 */

import type { KitchenProfile } from './profile';

export interface PlannerProfileDefaults {
  /** Form string for the servings input ('' = leave empty). */
  servings: string;
  /** Form string for the max-minutes input ('' = leave empty). */
  maxMinutes: string;
  /** Rank pantry matches first on this device. Does not touch the Use My Pantry chip. */
  pantryFirst: boolean;
}

export function plannerDefaultsFromProfile(
  profile: KitchenProfile | null | undefined
): PlannerProfileDefaults {
  return {
    servings: profile?.householdServings !== undefined ? String(profile.householdServings) : '',
    maxMinutes:
      profile?.weeknightMaxMinutes !== undefined ? String(profile.weeknightMaxMinutes) : '',
    pantryFirst: profile?.pantryFirst === true
  };
}

export type PlannerProfileHint = 'servings' | 'maxMinutes' | 'pantryRanking';

/**
 * Which form values still come from the saved preferences. A field the
 * cook changed for this plan drops out, so the "from your preferences"
 * note never claims a value it no longer controls. Pantry ranking drops
 * out when the cook turns on Use My Pantry: the manual path takes over.
 */
export function plannerFieldsFromProfile(
  defaults: PlannerProfileDefaults,
  // Number inputs bound with bind:value hand back numbers (or null), not strings.
  form: { servings: unknown; maxMinutes: unknown; manualUsePantry: boolean }
): PlannerProfileHint[] {
  const out: PlannerProfileHint[] = [];
  const text = (v: unknown) => (v == null ? '' : String(v).trim());
  if (defaults.servings && text(form.servings) === defaults.servings) out.push('servings');
  if (defaults.maxMinutes && text(form.maxMinutes) === defaults.maxMinutes) {
    out.push('maxMinutes');
  }
  if (defaults.pantryFirst && !form.manualUsePantry) out.push('pantryRanking');
  return out;
}
