/** The words for grocery lists that relays returned but couldn't be unlocked. */
import { weekDates } from '$lib/mealplan/week';

export const NO_SIGNER =
  "Your grocery lists couldn't be unlocked. Check your signer and try again.";
export const NEWER_LOCKED =
  "A newer version of this list couldn't be unlocked, so your change isn't saved. Try again before you leave this page.";
export const SECOND_LIST = 'If you continue, you could end up with two lists for that week.';
export const DINNER_ONLY = 'You can still change the dinner. Your groceries will stay as they are.';
export const REVIEW_LOCKED =
  "One of your grocery lists is locked, so your groceries won't change. If it's the list for this dinner's week, it won't include the new dinner's ingredients.";

/** On the grocery page. `shown`: how many lists did unlock. */
export function lockedText(locked: number, shown: number): string {
  if (locked === 1) {
    return `${shown ? 'One of your grocery lists' : 'Your grocery list'} couldn't be unlocked, so it isn't shown. It hasn't been changed.`;
  }
  return `${shown ? `${locked} of your` : 'Your'} grocery lists couldn't be unlocked, so they aren't shown. They haven't been changed.`;
}

/** Where a locked list stops something from being done for a week. */
export function lockedForWeekText(locked: number, weekId: string): string {
  const dates = weekDates(weekId);
  return locked === 1
    ? `One of your grocery lists couldn't be unlocked, and it may be the one for ${dates}.`
    : `${locked} of your grocery lists couldn't be unlocked, and one may be for ${dates}.`;
}

export const continueLabel = (locked: number) =>
  locked === 1 ? 'Continue without it' : 'Continue without them';
