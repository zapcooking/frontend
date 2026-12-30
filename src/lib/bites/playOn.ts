import type { MuteListState } from '$lib/muteListStore';

export interface Viewer {
  signedIn: boolean;
  mutes: MuteListState;
  /** They reported something. */
  reported: boolean;
  /** A clip in the feed is shown to its creator only. */
  ownerOnly: boolean;
}

/**
 * In /bites, does one tap start the next clips too? Only for a viewer with
 * nothing muted, nothing reported and no `ownerOnly` clip in the feed. A mute
 * list that isn't here, or not all of it, counts as having something in it. For
 * everyone else each clip waits for its own tap.
 *
 * This is the only place that decides it: `return true` is one tap for everyone.
 */
export function oneTapIsEnough({ signedIn, mutes, reported, ownerOnly }: Viewer): boolean {
  return !reported && !ownerOnly && (!signedIn || nothingMuted(mutes));
}

function nothingMuted({ muteList, loading, error, lastFetched }: MuteListState): boolean {
  // `error` alone isn't enough: a mute made after a failed load clears it.
  if (!muteList || loading || error || !lastFetched || muteList.unreadable) return false;
  const { pubkeys, words, tags, threads } = muteList;
  return !(pubkeys.length || words.length || tags.length || threads.length);
}
