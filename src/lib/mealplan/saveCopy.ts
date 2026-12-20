/** The words for a week whose changes aren't saved. Android uses the same ones. */
import type { Spot } from './combine';
import type { MealPlan, MealPlanDayKey, MealSlotKey } from './schema';

export const DAY_LABELS: Record<MealPlanDayKey, string> = {
  mon: 'Monday',
  tue: 'Tuesday',
  wed: 'Wednesday',
  thu: 'Thursday',
  fri: 'Friday',
  sat: 'Saturday',
  sun: 'Sunday'
};
export const SLOT_LABELS: Record<MealSlotKey, string> = {
  breakfast: 'Breakfast',
  lunch: 'Lunch',
  dinner: 'Dinner',
  snack: 'Snack'
};

/** Why the cook's changes to a week stay here, unsaved. */
export type NotSaved =
  /** Too few relays answered, or none took the save. */
  | 'unconfirmed'
  /** The signer refused, or couldn't be reached. */
  | 'refused'
  /** It changed somewhere else twice while this was saving. */
  | 'changed'
  /** A newer version couldn't be unlocked. */
  | 'locked'
  /** It was changed in a newer version of the app, so nothing can be added to it here. */
  | 'newer-app';

export interface WeekNotice {
  why?: NotSaved;
  /** Both sides changed these, so the cook has to choose. */
  conflicts?: Spot[];
  /** The week as it would be if the cook chose the other version, so they can see it first. */
  other?: MealPlan;
  /** It changed during the save, so the signer is asking about it again. */
  signingAgain?: true;
}

export const NOT_SAVED: Record<NotSaved, string> = {
  unconfirmed: "Your changes to this week aren't saved yet. Check your connection and try again.",
  refused:
    "Your signer didn't approve this save, so your changes to this week aren't saved. Check your signer and try again.",
  changed:
    "This week changed somewhere else while it was saving, so your changes aren't saved yet. Try again.",
  locked:
    "A newer version of this week couldn't be unlocked, so your changes aren't saved. Check your signer and try again.",
  'newer-app':
    "Your changes to this week can't be saved, because it was changed in a newer version of Zap Cooking. If you use the newer one, your changes will be lost."
};

export const SIGNING_AGAIN =
  'This week changed somewhere else, so your signer will ask you to approve this save again.';

const spotName = ({ day, slot }: Spot): string =>
  !day ? 'Week notes' : `${DAY_LABELS[day]} ${slot ? SLOT_LABELS[slot].toLowerCase() : 'notes'}`;

export function conflictText(conflicts: readonly Spot[]): string {
  if (conflicts.length > 1) {
    return `These were changed here and somewhere else: ${conflicts.map(spotName).join(', ')}. Your changes to this week aren't saved yet. Choose one version for all of them. All other changes will be kept.`;
  }
  const were = conflicts[0].slot ? 'was' : 'were';
  return `${spotName(conflicts[0])} ${were} changed here and somewhere else, so your changes to this week aren't saved yet. Choose which version to keep. All other changes will be kept.`;
}
