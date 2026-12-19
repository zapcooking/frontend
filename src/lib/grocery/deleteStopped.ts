import { nameList } from '$lib/nameList';

/** One version of a list: its date (seconds) and event id. */
export interface ListVersion {
  at: number;
  /** '' when not known. */
  id: string;
}

/** Nothing on relays yet. */
export const NO_VERSION: ListVersion = { at: 0, id: '' };
/** Decided as relays do: by date, then the lowest id. */
export const isNewerVersion = (a: ListVersion, b: ListVersion): boolean =>
  a.at > b.at || (a.at === b.at && !!b.id && a.id < b.id);

/** A delete the cook confirmed: which lists, and the versions they were looking at. */
export interface ConfirmedDelete {
  ids: readonly string[];
  versions: ReadonlyMap<string, ListVersion>;
  /** What each list was called then. */
  titles: ReadonlyMap<string, string>;
}

/** Why nothing was deleted, or may not have been. The arrays hold titles. */
export type DeleteStopped =
  | { why: 'lists'; newer: string[]; locked: string[] }
  /** Too few relays answered. */
  | { why: 'unchecked' }
  /** The signer refused, or couldn't be reached. */
  | { why: 'refused' }
  /** It was sent, but no relay said it took it. */
  | { why: 'unconfirmed' };

export type DeleteResult =
  { deleted: true } | { deleted: false; stopped: DeleteStopped; confirmed: ConfirmedDelete };

/** Not for a newer version: the cook has to see it, and confirm again. */
export const canTryAgain = (stopped: DeleteStopped): boolean =>
  stopped.why !== 'lists' || stopped.newer.length === 0;

export function deleteStoppedText(stopped: DeleteStopped): string {
  if (stopped.why === 'unchecked') {
    return "Nothing was deleted, because your lists couldn't be checked. Check your connection and try again.";
  }
  if (stopped.why === 'refused') {
    return "Nothing was deleted, because your signer didn't approve it. Check your signer and try again.";
  }
  if (stopped.why === 'unconfirmed') {
    return "The delete couldn't be confirmed. Check your connection and try again.";
  }
  const { newer, locked } = stopped;
  const text = ['Nothing was deleted.'];
  if (newer.length) {
    text.push(`${nameList(newer)} ${newer.length > 1 ? 'were' : 'was'} changed somewhere else.`);
  }
  if (locked.length) {
    text.push(
      locked.length > 1
        ? `${nameList(locked)} have newer versions that couldn't be unlocked.`
        : `${nameList(locked)} has a newer version that couldn't be unlocked.`
    );
  }
  if (newer.length && locked.length) {
    text.push('Check your signer and the latest versions before you delete them.');
  } else if (newer.length > 1) {
    text.push('Check the latest versions before you delete them.');
  } else if (newer.length) {
    text.push('Check the latest version before you delete it.');
  } else {
    text.push('Check your signer and try again.');
  }
  return text.join(' ');
}
