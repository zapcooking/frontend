/**
 * Opening a recipe or article in the browser: the fetch the page already makes,
 * plus our own relay's copy (see ownRelayRecipe.ts), with what we block left out.
 */
import type NDK from '@nostr-dev-kit/ndk';
import { NDKEvent } from '@nostr-dev-kit/ndk';
import { nip19 } from 'nostr-tools';
import { withOwnRelayCopy, type RecipeAddress } from '$lib/ownRelayRecipe';
import { isBlockedReadsPointerClient, readsModerationAvailable } from '$lib/reads/moderationClient';

export function openRecipe(
  ndk: NDK,
  address: RecipeAddress,
  publicCopy: Promise<NDKEvent | null>,
  onNewer?: (event: NDKEvent) => void
): Promise<NDKEvent | null> {
  return withOwnRelayCopy<NDKEvent>(publicCopy, address, {
    wrap: (event) => new NDKEvent(ndk, event),
    onNewer,
    relays: [...(ndk.explicitRelayUrls ?? [])],
    // Blocked authors and recipes only, not the keyword filter: it would hide
    // real recipes ("Naked & Famous") and report their authors.
    allow: async (event) =>
      (await readsModerationAvailable()) &&
      !isBlockedReadsPointerClient({
        pubkey: address.pubkey,
        eventId: event.id,
        naddr: nip19.naddrEncode(address),
        identifier: address.identifier
      })
  });
}
