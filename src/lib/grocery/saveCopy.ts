/** The words for a grocery list whose changes aren't saved, or were combined with newer ones. */
import { nameList } from '$lib/nameList';

/** Why the cook's changes to a list stay here, unsaved. */
export type NotSaved =
  /** A newer version couldn't be unlocked. */
  | 'locked'
  /** Too few relays answered, or none took the save. */
  | 'unconfirmed'
  /** The signer refused, or couldn't be reached. */
  | 'refused'
  /** It changed somewhere else twice while this was saving. */
  | 'changed'
  /** It was deleted somewhere else, so the cook has to choose. */
  | 'deleted';

export interface ListNotice {
  why?: NotSaved;
  /** It changed during the save, so the signer is asking about it again. */
  signingAgain?: true;
  /** Names of items removed here that the last save kept: they were changed somewhere else. */
  kept?: string[];
}

export const NOT_SAVED: Record<NotSaved, string> = {
  locked:
    "A newer version of this list couldn't be unlocked, so your changes aren't saved. Check your signer and try again.",
  unconfirmed: "Your changes to this list aren't saved yet. Check your connection and try again.",
  refused:
    "Your signer didn't approve this save, so your changes to this list aren't saved. Check your signer and try again.",
  changed:
    "This list changed somewhere else while it was saving, so your changes aren't saved yet. Try again.",
  deleted:
    "This list couldn't be found, so your changes aren't saved. It may have been deleted somewhere else. If you remove it, your changes will be lost."
};

export const SIGNING_AGAIN =
  'This list changed somewhere else, so your signer will ask you to approve this save again.';

export const keptText = (names: readonly string[]): string =>
  names.length === 1
    ? `${nameList(names)} is still on this list, because it was changed somewhere else. You can remove it again.`
    : `${nameList(names)} are still on this list, because they were changed somewhere else. You can remove them again.`;

/** On the page with every list. */
export const unsavedText = (titles: readonly string[]): string =>
  titles.length === 1
    ? `${nameList(titles)} has changes that aren't saved. Open it to see why.`
    : `${nameList(titles)} have changes that aren't saved. Open each one to see why.`;
