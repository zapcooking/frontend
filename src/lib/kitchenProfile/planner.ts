/**
 * Cooking preferences → "Plan with Cheffy" form defaults.
 *
 * The profile prefills the planner's servings input, prefills max minutes
 * only for weeknight-dinner plans (see `maxMinutesForSelection`), and
 * a saved "pantry first" preference turns on **local** pantry ranking
 * (see `$lib/mealplan/planRequest`). It never switches on the Use My
 * Pantry chip, which is the manual, per-plan choice that sends pantry
 * names to the AI provider. Whatever the cook sets in the form for this
 * plan wins; nothing here writes back to the profile, the meal-plan
 * payload or the grocery contract.
 */

import type { KitchenProfile } from './profile';
import type { MealPlanDayKey, MealSlotKey } from '$lib/mealplan/schema';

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

const WEEKNIGHTS: readonly MealPlanDayKey[] = ['mon', 'tue', 'wed', 'thu', 'fri'];

/**
 * True when every selected slot is a Monday–Friday dinner: dinner is the
 * only meal slot and no weekend day is selected. The saved limit is a
 * weeknight dinner limit, and the planner has one max-time field for the
 * whole plan, so any other slot in the plan means the limit doesn't fit.
 */
export function isWeeknightDinnerSelection(
  days: readonly MealPlanDayKey[],
  mealSlots: readonly MealSlotKey[]
): boolean {
  return (
    days.length > 0 &&
    mealSlots.length > 0 &&
    mealSlots.every((s) => s === 'dinner') &&
    days.every((d) => WEEKNIGHTS.includes(d))
  );
}

/**
 * Who owns the max-time input for this plan. It starts as `'profile'` when
 * the modal opens; any edit by the cook (typing, changing, clearing) makes
 * it `'cook'` for the rest of the plan.
 */
export type MaxMinutesSource = 'profile' | 'cook';

/**
 * The max-time value after the selection changes. A cook-owned value is
 * returned unchanged (including a cleared one). A profile-owned value is
 * the saved limit for weeknight-dinner selections and '' otherwise.
 * Nothing here writes back to the profile.
 */
export function maxMinutesForSelection(
  defaults: PlannerProfileDefaults,
  selection: { days: readonly MealPlanDayKey[]; mealSlots: readonly MealSlotKey[] },
  current: { value: string | number | null; source: MaxMinutesSource }
): string | number | null {
  if (current.source === 'cook') return current.value;
  return isWeeknightDinnerSelection(selection.days, selection.mealSlots) ? defaults.maxMinutes : '';
}

/**
 * - `maxMinutes`: the saved weeknight limit fills Max time for this plan.
 * - `maxMinutesNotApplied`: a limit is saved but the plan isn't weeknight
 *   dinners only, so Max time was left unset.
 */
export type PlannerProfileHint = 'servings' | 'maxMinutes' | 'maxMinutesNotApplied' | 'pantryRanking';

/**
 * Which form values still come from the saved preferences. A field the
 * cook changed for this plan drops out, so the "from your preferences"
 * note never claims a value it no longer controls. Pantry ranking drops
 * out when the cook turns on Use My Pantry: the manual path takes over.
 */
export function plannerFieldsFromProfile(
  defaults: PlannerProfileDefaults,
  // Number inputs bound with bind:value hand back numbers (or null), not strings.
  form: {
    servings: unknown;
    maxMinutes: unknown;
    maxMinutesSource: MaxMinutesSource;
    manualUsePantry: boolean;
  }
): PlannerProfileHint[] {
  const out: PlannerProfileHint[] = [];
  const text = (v: unknown) => (v == null ? '' : String(v).trim());
  if (defaults.servings && text(form.servings) === defaults.servings) out.push('servings');
  if (defaults.maxMinutes && form.maxMinutesSource === 'profile') {
    out.push(text(form.maxMinutes) === defaults.maxMinutes ? 'maxMinutes' : 'maxMinutesNotApplied');
  }
  if (defaults.pantryFirst && !form.manualUsePantry) out.push('pantryRanking');
  return out;
}

/**
 * One line for the plan preview when saved preferences shaped the plan:
 * "Planned for 4 · Weeknight dinners under 30 min." Only fields still
 * coming from the preferences (a value the cook changed for this plan is
 * theirs, not the profile's). Null when none did.
 */
export function plannerProfileSummary(
  hints: readonly PlannerProfileHint[],
  form: { servings: unknown; maxMinutes: unknown }
): string | null {
  const parts: string[] = [];
  const text = (v: unknown) => (v == null ? '' : String(v).trim());
  if (hints.includes('servings') && text(form.servings)) parts.push(`Planned for ${text(form.servings)}`);
  if (hints.includes('maxMinutes') && text(form.maxMinutes)) {
    parts.push(`Weeknight dinners under ${text(form.maxMinutes)} min`);
  }
  return parts.length ? `${parts.join(' · ')}.` : null;
}
