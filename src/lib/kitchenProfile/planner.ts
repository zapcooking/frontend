/**
 * Cooking preferences → "Plan with Cheffy" form defaults.
 *
 * The profile only prefills controls the planner already has: servings,
 * max minutes and the "Use My Pantry" planning mode. Whatever the cook
 * sets in the form for this plan wins; nothing here writes back to the
 * profile, the meal-plan payload or the grocery contract.
 */

import type { KitchenProfile } from './profile';

export interface PlannerProfileDefaults {
  /** Form string for the servings input ('' = leave empty). */
  servings: string;
  /** Form string for the max-minutes input ('' = leave empty). */
  maxMinutes: string;
  /** Turn on "Use My Pantry" at open. */
  usePantry: boolean;
}

export function plannerDefaultsFromProfile(
  profile: KitchenProfile | null | undefined
): PlannerProfileDefaults {
  return {
    servings: profile?.householdServings !== undefined ? String(profile.householdServings) : '',
    maxMinutes:
      profile?.weeknightMaxMinutes !== undefined ? String(profile.weeknightMaxMinutes) : '',
    usePantry: profile?.pantryFirst === true
  };
}

export type PlannerProfileHint = 'servings' | 'maxMinutes' | 'usePantry';

/**
 * Which form values still equal the prefilled preference. A field the cook
 * changed for this plan drops out, so the "from your preferences" note
 * never claims a value it no longer controls.
 */
export function plannerFieldsFromProfile(
  defaults: PlannerProfileDefaults,
  // Number inputs bound with bind:value hand back numbers (or null), not strings.
  form: { servings: unknown; maxMinutes: unknown; usePantry: boolean }
): PlannerProfileHint[] {
  const out: PlannerProfileHint[] = [];
  const text = (v: unknown) => (v == null ? '' : String(v).trim());
  if (defaults.servings && text(form.servings) === defaults.servings) out.push('servings');
  if (defaults.maxMinutes && text(form.maxMinutes) === defaults.maxMinutes) {
    out.push('maxMinutes');
  }
  if (defaults.usePantry && form.usePantry) out.push('usePantry');
  return out;
}
