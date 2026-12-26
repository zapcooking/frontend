/**
 * Which replies in a thread their own authors deleted.
 *
 * A deletion request (kind 5, NIP-09) names events by id, and covers only those
 * its signer wrote. It can arrive before the reply it names, so each id is kept
 * with its signers, and the reply's author is compared when the list is drawn.
 */

import { NDKSubscriptionCacheUsage } from '@nostr-dev-kit/ndk';
import type NDK from '@nostr-dev-kit/ndk';
import type { NDKEvent, NDKRelaySet, NDKSubscription } from '@nostr-dev-kit/ndk';
import { createDeletionFilter } from '$lib/commentFilters';
import { genuine } from '$lib/kitchenPage/genuine';
import type { NostrEvent } from '$lib/relayCollect';

/** Event id → the accounts that asked for its deletion. */
export type DeletionSigners = ReadonlyMap<string, ReadonlySet<string>>;

/** `signers` with this request added, or `signers` itself when it adds nothing. */
export function withDeletionRequest(
  signers: DeletionSigners,
  request: NostrEvent
): DeletionSigners {
  if (request.kind !== 5) return signers;
  const added = request.tags
    .filter((t) => t[0] === 'e' && t[1] && !signers.get(t[1])?.has(request.pubkey))
    .map((t) => t[1]);
  // Relays can send anything, so the signature is checked here.
  if (added.length === 0 || !genuine(request)) return signers;
  const next = new Map(signers);
  for (const id of added) next.set(id, new Set(next.get(id)).add(request.pubkey));
  return next;
}

export const isDeletedByAuthor = (
  signers: DeletionSigners,
  reply: { id: string; pubkey: string }
): boolean => signers.get(reply.id)?.has(reply.pubkey) ?? false;

/**
 * Listens for deletion requests in the thread of `event`, and hands over the
 * signers each time one adds something. The caller stops it.
 *
 * Only relays are asked: NDK's cache keeps events without their signatures, and
 * a copy from there would keep the signed one from being passed on.
 */
export function watchDeletionRequests(
  ndk: NDK,
  event: NDKEvent,
  onChange: (signers: DeletionSigners) => void,
  relaySet?: NDKRelaySet
): NDKSubscription | null {
  const filter = createDeletionFilter(event);
  if (!filter) return null;
  let signers: DeletionSigners = new Map();
  const sub = ndk.subscribe(
    filter,
    { closeOnEose: false, cacheUsage: NDKSubscriptionCacheUsage.ONLY_RELAY },
    relaySet
  );
  sub.on('event', (request: NDKEvent) => {
    const next = withDeletionRequest(signers, request.rawEvent() as NostrEvent);
    if (next !== signers) onChange((signers = next));
  });
  return sub;
}
