export type SavedState = 'gone' | 'saving' | 'failed' | 'saved';

/** "Saved" is only for a list that's still here, with every change on a relay. */
export function savedState(isHere: boolean, isUnsaved: boolean, hasFailed: boolean): SavedState {
  if (!isHere) return 'gone';
  if (hasFailed) return 'failed';
  return isUnsaved ? 'saving' : 'saved';
}

/** The Cook+ offer: only under a saved list, for a cook we know isn't a member, until Not now. */
export const showOffer = (status: SavedState, notMember: boolean, isClosed: boolean): boolean =>
  status === 'saved' && notMember && !isClosed;
