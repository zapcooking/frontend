/** Dinner changes: the words, apart from the markup so they can be tested. */
import type { MealPlanDayKey, MealSlot } from '../schema';
import type { ApprovalResult } from './save';
import type { DinnerReview, ReviewRow, RowGroup, StayingItem } from './review';

export const DAY_NAMES: Record<MealPlanDayKey, string> = {
  mon: 'Monday',
  tue: 'Tuesday',
  wed: 'Wednesday',
  thu: 'Thursday',
  fri: 'Friday',
  sat: 'Saturday',
  sun: 'Sunday'
};

export const GROUP_NAMES: Record<RowGroup, string> = {
  remove: 'Remove',
  change: 'Change amount',
  add: 'Add',
  more: 'Checked off, but you need more'
};

export const NO_LIST = 'There’s no grocery list for this week yet.';
export const UNREADABLE = 'Couldn’t read this recipe’s ingredients, so groceries won’t change.';
export const COULDNT_CHECK = 'Couldn’t check for newer changes. Nothing was changed.';
export const REVIEW_CHANGED = 'Something changed since you opened this. Here’s the latest.';

export const groceryCount = (n: number) => `${n} ${n === 1 ? 'grocery' : 'groceries'}`;

export function dinnerName(slot: MealSlot | null): string {
  if (!slot) return 'Nothing planned';
  return slot.type === 'recipe' ? slot.title || 'Recipe' : slot.text;
}

const amount = (quantity: string) => quantity || 'no amount';

export function rowText(row: ReviewRow): string {
  const unscaled = row.unscaled ? ' (unscaled)' : '';
  switch (row.group) {
    case 'remove':
      return row.from ? `${row.name}: ${row.from}` : row.name;
    case 'add':
      return row.to ? `${row.name}: ${row.to}${unscaled}` : row.name;
    case 'change':
      return `${row.name}: ${amount(row.from)} → ${amount(row.to)}${unscaled}`;
    case 'more':
      return row.from
        ? `${row.name}: you checked off ${row.from}, and now need ${row.to}${unscaled}.`
        : `${row.name}: you checked it off, and now need ${row.to}${unscaled}.`;
  }
}

/** What a screen reader hears for the checkbox: the ingredient and the change. */
export function rowLabel(row: ReviewRow): string {
  const unscaled = row.unscaled ? ', unscaled' : '';
  switch (row.group) {
    case 'remove':
      return `Remove ${row.name}${row.from ? `, ${row.from}` : ''}`;
    case 'add':
      return `Add ${row.name}${row.to ? `, ${row.to}` : ''}${unscaled}`;
    case 'change':
      return `Change ${row.name} from ${amount(row.from)} to ${amount(row.to)}${unscaled}`;
    case 'more':
      return `Put ${row.name} back on the list as ${row.to}, unchecked${unscaled}`;
  }
}

export function stayingText(item: StayingItem): string {
  const name = item.quantity ? `${item.name}: ${item.quantity}` : item.name;
  switch (item.reason) {
    case 'checked':
      return `${name}. Already checked off.`;
    case 'same-amount':
      return item.quantity
        ? `${name}. The new dinner needs it too, and the amount stays the same.`
        : `${name}. The new dinner needs it too.`;
    case 'no-sources': {
      const needs =
        item.needs === null ? '' : ` The new dinner needs ${item.needs ? item.needs : 'it'}.`;
      return `${name}. Edited elsewhere, so check this one yourself.${needs}`;
    }
  }
}

/**
 * What earlier attempts in this screen left behind. `dinner-saved`: only
 * groceries are left. The `unsure` ones may or may not have been saved.
 */
export type Progress = 'none' | 'dinner-unsure' | 'dinner-saved' | 'groceries-unsure';

export function progressAfter(before: Progress, status: ApprovalResult['status']): Progress {
  switch (status) {
    case 'dinner-unconfirmed':
      return 'dinner-unsure';
    case 'groceries-unconfirmed':
      return 'groceries-unsure';
    case 'dinner-not-saved':
      return 'none';
    case 'groceries-not-saved':
      return 'dinner-saved';
    default:
      return before;
  }
}

/** The message for a result that ends or pauses the change. `before`: what earlier attempts left. */
export function resultText(
  review: DinnerReview,
  result: Exclude<ApprovalResult, { status: 'changed' | 'account-changed' }>,
  before: Progress = 'none'
): string {
  const day = DAY_NAMES[review.day];
  switch (result.status) {
    case 'saved':
      if (review.groceries === 'no-list' || review.groceries === 'locked')
        return `${day}’s dinner is changed.`;
      return result.groceries
        ? `${day}’s dinner is changed, and ${groceryCount(result.groceries)} ${
            result.groceries === 1 ? 'is' : 'are'
          } updated.`
        : `${day}’s dinner is changed. Your grocery list is the same.`;
    case 'dinner-not-saved':
      return 'Couldn’t save. Nothing was changed.';
    case 'dinner-unconfirmed':
      return `Couldn’t confirm that ${day}’s dinner was saved. Try again to check.`;
    case 'groceries-not-saved':
      return `${day}’s dinner is changed, but your groceries weren’t updated.`;
    case 'groceries-unconfirmed':
      return `${day}’s dinner is changed, but your grocery update couldn’t be confirmed. Try again to check.`;
    case 'unconfirmed':
      // This attempt saved nothing, but an earlier one may have.
      switch (before) {
        case 'none':
          return COULDNT_CHECK;
        case 'dinner-unsure':
          return resultText(review, { status: 'dinner-unconfirmed' });
        case 'dinner-saved':
          return resultText(review, { status: 'groceries-not-saved' });
        case 'groceries-unsure':
          return resultText(review, { status: 'groceries-unconfirmed' });
      }
  }
}
