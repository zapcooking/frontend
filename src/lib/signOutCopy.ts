/** The words for the question asked before signing out deletes what isn't sent. */
import type { KitchenKind } from './kitchenSaveStatus';
import { signOutCopy as postsCopy } from './unsentItems';

const NAMES: Record<KitchenKind, string> = {
  planner: 'meal plan',
  grocery: 'grocery lists',
  pantry: 'pantry'
};
/** "meal plan, grocery lists and pantry", in the order given. */
function named(unsaved: readonly KitchenKind[]): string {
  const names = unsaved.map((what) => NAMES[what]);
  const last = names.pop() ?? '';
  return names.length ? `${names.join(', ')} and ${last}` : last;
}

export type SignOutStep =
  /** Only posts, votes or pack deletions are unsent. */
  | 'posts'
  /** Some changes aren't saved. */
  | 'ask'
  | 'saving'
  /** Some still couldn't be saved. */
  | 'failed'
  /** Every change is saved now. */
  | 'saved'
  /** The only changes left are copies that can't be opened. */
  | 'unopened'
  /** Looking for a backup of the Spark wallet. */
  | 'checking'
  /** No backup of it was found. */
  | 'wallet';

export interface SignOutState {
  step: SignOutStep;
  /** How many posts, votes and pack deletions are unsent. */
  posts: number;
  unsaved: readonly KitchenKind[];
  /** Some kept copies can't be opened, whatever else is left. */
  unopened: boolean;
}

export const SAVING = 'Saving… Keep Zap Cooking open.';
export const SAVED = 'Your changes are saved.';

export function signOutText({ step, posts, unsaved }: SignOutState): string {
  const items = `You have ${posts} unsent ${posts === 1 ? 'item' : 'items'}`;
  const names = named(unsaved);
  switch (step) {
    case 'posts':
      return postsCopy(posts);
    case 'ask':
      return posts
        ? `${items}, and some changes to your ${names} aren't saved yet. Signing out now deletes all of these from this device.`
        : `Some changes to your ${names} aren't saved yet. Signing out now deletes them from this device.`;
    case 'saving':
      return SAVING;
    case 'failed': {
      const then = 'Try again, or stay signed in and open My Kitchen to see why.';
      return posts
        ? `${items}, and some changes to your ${names} still aren't saved. ${then} Signing out now deletes all of these from this device.`
        : `Some changes to your ${names} still aren't saved. ${then} Signing out now deletes them from this device.`;
    }
    case 'saved':
      return posts ? `${SAVED} ${postsCopy(posts)}` : SAVED;
    case 'unopened':
      return posts
        ? `${items}, and some unsaved changes on this device couldn't be opened. Signing out now deletes all of these from this device.`
        : "Some unsaved changes on this device couldn't be opened. Signing out deletes them.";
    case 'checking':
      return 'Checking for a backup of your Spark wallet…';
    case 'wallet':
      return 'Your Spark wallet may not be backed up. Signing out deletes its recovery phrase from this browser. Without a backup, the money in it is lost for good.';
  }
}

/** Added to the "Forget this login" confirmation. Nothing unsent: nothing added. */
export function forgetText(left: {
  unsaved: readonly KitchenKind[];
  unopened: number;
  /** A Spark recovery phrase is saved here. It stays, but only this login opens it. */
  wallet?: boolean;
}): string[] {
  const lines: string[] = [];
  if (left.unsaved.length) {
    lines.push(
      `Some changes to your ${named(left.unsaved)} aren't saved yet. Forgetting this login deletes them from this device. To save them, cancel and sign in first.`
    );
  }
  if (left.unopened) {
    lines.push(
      "Some unsaved changes on this device couldn't be opened. Forgetting this login deletes them."
    );
  }
  if (left.wallet) {
    lines.push(
      'This browser also has a Spark wallet for this login. Only this login can open its recovery phrase. If you lose both the login and any backup of the wallet, the money in it is lost for good.'
    );
  }
  return lines;
}

/** The button that saves, or null when there's nothing to save. */
export function saveButton({ step, posts, unopened }: SignOutState): string | null {
  if (step === 'failed') return 'Try again';
  if (step !== 'ask') return null;
  return posts || unopened ? 'Save changes' : 'Save and sign out';
}

/** The button that signs out, whatever is left. Null while there's nothing to decide yet. */
export function signOutButton({ step }: SignOutState): string | null {
  if (step === 'checking') return null;
  if (step === 'wallet') return 'Sign out anyway';
  return step === 'posts' || step === 'saved' ? 'Sign out' : 'Delete and sign out';
}
