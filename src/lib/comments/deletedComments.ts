/**
 * Which comments on a recipe their own authors deleted, perhaps in another app.
 *
 * A recipe's comments are found by the recipe's address, but a deletion request
 * (kind 5, NIP-09) names them by id. So relays are asked about the ids as they
 * come in, and again about all of them when there are more: one subscription at
 * a time, open for as long as the page is.
 */
import { NDKSubscriptionCacheUsage } from '@nostr-dev-kit/ndk';
import type NDK from '@nostr-dev-kit/ndk';
import type { NDKEvent, NDKSubscription } from '@nostr-dev-kit/ndk';
import { getEventHash } from 'nostr-tools/pure';
import { genuine } from '$lib/kitchenPage/genuine';
import type { NostrEvent } from '$lib/relayCollect';

/** Ids in one filter. */
const CHUNK = 100;
/** Comments come in from several relays, moments apart. */
const WAIT_MS = 300;
/** How long relays get to answer before a request is stopped anyway, in half seconds. */
const PATIENCE = 20;

export interface DeletedCommentsWatch {
  add(comments: readonly NDKEvent[]): void;
  stop(): void;
}

/** Copies from NDK's cache have no signature. The id still fits one author only. */
function isIntact(comment: NostrEvent): boolean {
  try {
    return getEventHash(comment) === comment.id;
  } catch {
    return false;
  }
}

/**
 * NDK never closes a request on a relay that was still answering when it was
 * stopped, so this waits for the answers.
 */
function stopOnceAnswered(sub: NDKSubscription, tries = PATIENCE): void {
  if (tries === 0 || sub.eosesSeen.size >= (sub.relayFilters?.size ?? 0)) sub.stop();
  else setTimeout(() => stopOnceAnswered(sub, tries - 1), 500);
}

/** Calls `onDeleted` with the id of each comment its own author asked to delete. */
export function watchDeletedComments(
  ndk: NDK,
  onDeleted: (id: string) => void
): DeletedCommentsWatch {
  const comments = new Map<string, NDKEvent>();
  const deleted = new Set<string>();
  let sub: NDKSubscription | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  function onRequest(event: NDKEvent) {
    if (stopped || event.kind !== 5) return;
    const own = event.tags.flatMap(([name, id]) =>
      name === 'e' && !deleted.has(id) && comments.get(id)?.pubkey === event.pubkey ? [id] : []
    );
    // Relays can send anything, so the signature is checked here.
    if (own.length === 0 || !genuine(event.rawEvent() as NostrEvent)) return;
    for (const id of own) {
      if (deleted.has(id) || !isIntact(comments.get(id)!.rawEvent() as NostrEvent)) continue;
      deleted.add(id);
      onDeleted(id);
    }
  }

  function ask() {
    timer = null;
    const ids = [...comments.keys()];
    const filters = [];
    for (let i = 0; i < ids.length; i += CHUNK) {
      filters.push({ kinds: [5], '#e': ids.slice(i, i + CHUNK) });
    }
    const previous = sub;
    // Only relays: NDK's cache keeps requests without their signatures. Not
    // grouped: NDK would add it to the previous one, and not ask a relay that is
    // still answering that.
    sub = ndk.subscribe(filters, {
      closeOnEose: false,
      groupable: false,
      cacheUsage: NDKSubscriptionCacheUsage.ONLY_RELAY
    });
    sub.on('event', onRequest);
    if (previous) stopOnceAnswered(previous);
  }

  return {
    add(more) {
      if (stopped) return;
      const before = comments.size;
      for (const c of more) if (c.id && !comments.has(c.id)) comments.set(c.id, c);
      if (comments.size > before && timer === null) timer = setTimeout(ask, WAIT_MS);
    },
    stop() {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (sub) stopOnceAnswered(sub);
      sub = null;
    }
  };
}
