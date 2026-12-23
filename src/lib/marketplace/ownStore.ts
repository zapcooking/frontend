import type { NDKEvent } from '@nostr-dev-kit/ndk';
import { collect, type NostrEvent } from '$lib/relayCollect';
import { parseKitchenEvent } from './kitchens';
import { pageAnswered } from './memberSellers';
import { MARKETPLACE_RELAYS } from './products';
import { PRODUCT_KIND, PRODUCT_KIND_LEGACY, STALL_KIND } from './types';

/** `null` = a relay didn't answer, so we can't say. Never read it as "no". */
export interface OwnStore {
  store: boolean | null;
  listings: boolean | null;
}

export type StoreAccess = 'open' | 'closed' | 'unknown';

/**
 * New stores aren't open: My Store is for members who already have a store or
 * a listing, of any age. "Closed" needs every relay to have said there's none.
 */
export function storeAccess(own: OwnStore): StoreAccess {
  if (own.store || own.listings) return 'open';
  return own.store === false && own.listings === false ? 'closed' : 'unknown';
}

const TIMEOUT_MS = 6000;
/** Once a store or listing is found, wait this much longer for the other relay. */
const GRACE_MS = 800;

/**
 * Does this person have a store, and any listing? Asked of the marketplace
 * relays directly: the pages' own loaders turn a failed load into an empty
 * list, and leave out listings older than six months.
 */
export async function fetchOwnStore(
  pubkey: string,
  opts: { relays?: readonly string[]; timeoutMs?: number } = {}
): Promise<OwnStore> {
  const relays = opts.relays ?? MARKETPLACE_RELAYS;
  const mine = (e: NostrEvent) => e.pubkey === pubkey;
  const isStore = (e: NostrEvent) =>
    e.kind === STALL_KIND && !!parseKitchenEvent(e as unknown as NDKEvent)?.name;
  const isListing = (e: NostrEvent) => e.kind === PRODUCT_KIND || e.kind === PRODUCT_KIND_LEGACY;

  const controller = new AbortController();
  let grace: ReturnType<typeof setTimeout> | undefined;
  const answers = await Promise.all(
    relays.map(async (url) => {
      const result = await collect(
        url,
        { p: { kinds: [STALL_KIND, PRODUCT_KIND, PRODUCT_KIND_LEGACY], authors: [pubkey] } },
        { timeoutMs: opts.timeoutMs ?? TIMEOUT_MS, signal: controller.signal }
      );
      const events = (result.events.p ?? []).filter(mine);
      if (events.some((e) => isStore(e) || isListing(e)))
        grace ??= setTimeout(() => controller.abort(), GRACE_MS);
      return { events, answered: pageAnswered(result) };
    })
  );
  clearTimeout(grace);
  const none = relays.length > 0 && answers.every((a) => a.answered) ? false : null;
  const events = answers.flatMap((a) => a.events);
  return {
    store: events.some(isStore) || none,
    listings: events.some(isListing) || none
  };
}
