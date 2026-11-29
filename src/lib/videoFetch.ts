/**
 * Fetch a NIP-71 video by its NIP-33 coordinate.
 *
 * Relay ladder per the cross-client plan: the naddr's hint relays first,
 * then the app pool's read relays; when that comes back empty the retry
 * widens with `wss://relay.divine.video` — addressable video kinds only,
 * since diVine mints 34235/34236 there and regular 21/22 posts spread
 * across general relays. Never damus, never nostr.band
 * (`videoRelayLadder` filters both).
 *
 * Addressable lookups query both 34235 and 34236: some clients mislabel
 * the kind when they build naddrs, and the family shares one coordinate
 * space. Replaceable, so the newest `created_at` wins.
 */
import { NDKEvent, NDKRelaySet } from '@nostr-dev-kit/ndk';
import type NDK from '@nostr-dev-kit/ndk';
import { ADDRESSABLE_VIDEO_KINDS, dTagOf, isAddressableVideoKind, videoRelayLadder } from './nip71';

export const VIDEO_FETCH_TIMEOUT_MS = 6000;

interface Coordinate {
  kind: number;
  pubkey: string;
  identifier: string;
}

function poolRelayUrls(ndk: NDK): string[] {
  try {
    return Array.from(ndk.pool?.relays?.keys?.() ?? []).filter((u) => u.startsWith('wss://'));
  } catch {
    return [];
  }
}

function relaySetFor(ndk: NDK, urls: string[]): NDKRelaySet | undefined {
  if (urls.length === 0) return undefined;
  try {
    // Exclusive set: the ladder IS the query surface, so hints genuinely
    // go first and the forbidden relays are never contacted. NDK falls
    // back to its default pool when the set can't be built.
    return NDKRelaySet.fromRelayUrls(urls, ndk, true);
  } catch {
    return undefined;
  }
}

async function queryCoordinate(
  ndk: NDK,
  coord: Coordinate,
  relayUrls: string[],
  timeoutMs: number
): Promise<NDKEvent | null> {
  const addressable = isAddressableVideoKind(coord.kind);
  const filter = {
    kinds: addressable ? [...ADDRESSABLE_VIDEO_KINDS] : [21, 22],
    authors: [coord.pubkey],
    '#d': [coord.identifier]
  };
  const relaySet = relaySetFor(ndk, relayUrls);
  const events = await Promise.race([
    ndk.fetchEvents(filter, { closeOnEose: true, groupable: false }, relaySet),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs))
  ]);
  // The filter already restricts kinds relay-side (both family kinds for
  // addressable coordinates); accept either, newest created_at wins.
  const matches = [...(events ?? [])].filter(
    (e) =>
      (addressable ? isAddressableVideoKind(e.kind) : e.kind === 21 || e.kind === 22) &&
      (e.author?.hexpubkey || e.pubkey) === coord.pubkey &&
      dTagOf(e.tags) === coord.identifier
  );
  if (matches.length === 0) return null;
  return matches.sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0))[0];
}

/**
 * Fetch the newest video event at `kind:pubkey:d`. Hints (from the naddr
 * or the `q` tag that named it) go first, then the app pool; a miss
 * retries once with the widened ladder — diVine's relay joins for the
 * addressable kinds. Null when both passes miss.
 */
export async function fetchVideoByCoordinate(
  ndk: NDK,
  coord: Coordinate,
  relayHints: (string | null | undefined)[] = [],
  timeoutMs = VIDEO_FETCH_TIMEOUT_MS
): Promise<NDKEvent | null> {
  if (!ndk || !coord) return null;
  const pool = poolRelayUrls(ndk);
  const addressable = isAddressableVideoKind(coord.kind);

  const first = await queryCoordinate(
    ndk,
    coord,
    videoRelayLadder({ hints: relayHints, poolUrls: pool, addressable }),
    timeoutMs
  );
  if (first) return first;

  return queryCoordinate(
    ndk,
    coord,
    videoRelayLadder({ hints: relayHints, poolUrls: pool, retry: true, addressable }),
    timeoutMs
  );
}
