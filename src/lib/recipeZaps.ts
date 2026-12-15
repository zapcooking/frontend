/**
 * Zap receipt fetching for recipe pages
 *
 * Both TotalZaps and TopZappers need the kind:9735 receipts for a
 * recipe event. Fetching through the NDK pool with an explicit relay
 * set reuses already-connected pool relays, deduplicates concurrent
 * callers via an in-flight map + short TTL cache, queries both #e and
 * addressable #a tags, and returns the seen receipt IDs so live
 * subscriptions can seed their dedup set without double-counting.
 */

import { get } from 'svelte/store';
import { ndk } from '$lib/nostr';
import type { NDKEvent, NDKFilter } from '@nostr-dev-kit/ndk';
import { extractZapAmountSats } from '$lib/zapAmount';

// Active aggregator relays with strong kind:9735 zap receipt coverage
// (blocked/unreliable nostr.wine and offchain.pub removed).
export const ZAP_AGGREGATOR_RELAYS = [
  'wss://nos.lol',
  'wss://relay.primal.net',
  'wss://relay.nostr.net'
];

export interface ZapTally {
  totalSats: number;
  zapCount: number;
  /** Sender pubkey -> summed sats (senders with 0-sats receipts omitted). */
  satsByZapper: Map<string, number>;
  /** Receipt event IDs already included in this tally (for live-sub dedup). */
  zapIds: Set<string>;
}

const TALLY_CACHE_TTL_MS = 30_000;
const inFlightTallies = new Map<string, Promise<ZapTally>>();
const tallyCache = new Map<string, { tally: ZapTally; timestamp: number }>();

function cloneTally(source: ZapTally): ZapTally {
  return {
    totalSats: source.totalSats,
    zapCount: source.zapCount,
    satsByZapper: new Map(source.satsByZapper),
    zapIds: new Set(source.zapIds)
  };
}

export function clearZapTallyCache(): void {
  inFlightTallies.clear();
  tallyCache.clear();
}

/**
 * Fetch and tally zap receipts for an event from the aggregator relays.
 * Deduplicates concurrent calls for the same target and caches briefly
 * so sibling components (TotalZaps + TopZappers) share one relay query.
 * Never throws — returns whatever arrived before the timeout.
 */
export async function fetchZapTally(
  eventId: string,
  limit = 500,
  timeoutMs = 6000,
  aTag?: string,
  forceRefresh = false
): Promise<ZapTally> {
  const cacheKey = aTag ? `${eventId}|${aTag}` : eventId;

  if (!forceRefresh) {
    const cached = tallyCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < TALLY_CACHE_TTL_MS) {
      return cloneTally(cached.tally);
    }

    const inFlight = inFlightTallies.get(cacheKey);
    if (inFlight) {
      return cloneTally(await inFlight);
    }
  }

  const run = (async (): Promise<ZapTally> => {
    const tally: ZapTally = {
      totalSats: 0,
      zapCount: 0,
      satsByZapper: new Map(),
      zapIds: new Set()
    };
    const $ndk = get(ndk);
    if (!$ndk) return tally;

    try {
      const { NDKRelaySet } = await import('@nostr-dev-kit/ndk');
      const relaySet = NDKRelaySet.fromRelayUrls(ZAP_AGGREGATOR_RELAYS, $ndk, true);
      const filters: NDKFilter[] = [{ kinds: [9735], '#e': [eventId], limit }];
      if (aTag) {
        filters.push({ kinds: [9735], '#a': [aTag], limit });
      }

      const events = await Promise.race([
        $ndk.fetchEvents(filters, { closeOnEose: true }, relaySet),
        new Promise<Set<NDKEvent>>((resolve) => setTimeout(() => resolve(new Set()), timeoutMs))
      ]);

      for (const zapEvent of events) {
        if (!zapEvent.id || tally.zapIds.has(zapEvent.id)) continue;
        tally.zapIds.add(zapEvent.id);

        const { sats } = extractZapAmountSats(zapEvent);
        if (sats <= 0) continue;

        tally.totalSats += sats;
        tally.zapCount++;

        // Sender pubkey lives in the zap request (description tag), not on
        // the receipt itself.
        const descTag = zapEvent.tags.find((t) => t[0] === 'description');
        if (descTag?.[1]) {
          try {
            const zapRequest = JSON.parse(descTag[1]);
            if (zapRequest.pubkey) {
              tally.satsByZapper.set(
                zapRequest.pubkey,
                (tally.satsByZapper.get(zapRequest.pubkey) || 0) + sats
              );
            }
          } catch {
            // Ignore malformed description tags
          }
        }
      }

      tallyCache.set(cacheKey, { tally: cloneTally(tally), timestamp: Date.now() });
    } catch (error) {
      console.debug('[RecipeZaps] Fetch failed, keeping partial tally:', error);
    }

    return tally;
  })();

  inFlightTallies.set(cacheKey, run);
  try {
    return cloneTally(await run);
  } finally {
    if (inFlightTallies.get(cacheKey) === run) {
      inFlightTallies.delete(cacheKey);
    }
  }
}
