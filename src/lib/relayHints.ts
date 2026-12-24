/**
 * Pure helpers for Nostr event-tag relay hints (NIP-10, NIP-18, NIP-22,
 * NIP-25, NIP-53).
 *
 * Kept free of Svelte/NDK/network imports so pure tag builders (`tagUtils`,
 * `streams/chat`, etc.) and unit tests can share one strict validation rule.
 */
import { outboxKey, PANTRY_URL } from '$lib/outboxRelays';
import { parseCoordinate } from '$lib/coordinate';

// Plain wss:// URLs only: a hint is signed into our event, and a relay list
// belongs to someone else. Reject whitespace, quotes, angle brackets,
// backslashes, non-wss schemes, and oversized strings.
const RELAY_HINT_RE = /^wss:\/\/[^\s"'<>\\]{1,200}$/i;
const HEX64_RE = /^[0-9a-f]{64}$/i;
const PANTRY_KEY = outboxKey(PANTRY_URL);

export type RelayHintMap = Record<string, string>;

/** True when `value` is a 64-character hex pubkey or event id. */
export function isHex64(value: unknown): value is string {
  return typeof value === 'string' && HEX64_RE.test(value);
}

/**
 * True when `url` is a safe, public `wss://` relay hint suitable for signing
 * into a public Nostr event tag.
 *
 * Rejects `ws://`, `http://`, `javascript:`, whitespace/quotes/angle brackets,
 * oversized URLs, malformed hosts, and Zap Cooking's private NIP-29 group
 * relay (`wss://pantry.zap.cooking`).
 */
export function isValidRelayHint(url: unknown): url is string {
  if (typeof url !== 'string' || !RELAY_HINT_RE.test(url)) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'wss:' || !parsed.hostname) return false;
  } catch {
    return false;
  }
  if (outboxKey(url) === PANTRY_KEY) return false;
  return true;
}

/** Return `url` if it is a valid public `wss://` relay hint, otherwise `''`. */
export function sanitizeRelayHint(url: unknown): string {
  return isValidRelayHint(url) ? url : '';
}

/** First valid public `wss://` relay hint in `urls`, or `''`. */
export function firstValidRelayHint(urls: readonly unknown[] | null | undefined): string {
  if (!urls) return '';
  for (const url of urls) {
    if (isValidRelayHint(url)) return url;
  }
  return '';
}

/**
 * Own-property lookup into a pubkey -> relay hint map.
 * Ignores inherited prototype properties (e.g. `constructor`, `toString`)
 * and rejects any invalid hint URL.
 */
export function lookupRelayHint(
  hints: RelayHintMap | null | undefined,
  pubkey: string | null | undefined
): string {
  if (!pubkey || !hints || typeof hints !== 'object') return '';
  if (!Object.prototype.hasOwnProperty.call(hints, pubkey)) return '';
  return sanitizeRelayHint(hints[pubkey]);
}

/**
 * Keep a valid `wss://` relay hint already named on a parent tag; otherwise
 * fall back to the author's resolved hint from `hints`.
 */
export function keepOrLookupRelayHint(
  existing: unknown,
  pubkey: string | null | undefined,
  hints?: RelayHintMap | null
): string {
  return sanitizeRelayHint(existing) || lookupRelayHint(hints, pubkey);
}

/**
 * Observed relay URLs attached to an NDKEvent (where the client actually saw
 * the event arrive), used only as a fallback when an author has no NIP-65
 * write relay list.
 */
export function observedEventRelays(
  event:
    | { relay?: { url?: string }; onRelays?: Array<{ url?: string }> }
    | null
    | undefined
): string[] {
  if (!event) return [];
  const out: string[] = [];
  try {
    if (typeof event.relay?.url === 'string') out.push(event.relay.url);
  } catch {
    // Ignore detached NDKEvent getter failures.
  }
  try {
    const onRelays = event.onRelays;
    if (Array.isArray(onRelays)) {
      for (const r of onRelays) {
        if (typeof r?.url === 'string') out.push(r.url);
      }
    }
  } catch {
    // NDKEvent.onRelays throws when ndk.subManager is absent.
  }
  return out;
}

/**
 * Collect the pubkeys whose NIP-65 write relays should be resolved for tag
 * relay hints when replying to / commenting on `event` (and optional
 * `parentEvent`).
 */
export function replyHintAuthors(
  event: { pubkey?: string; author?: { pubkey?: string; hexpubkey?: string }; tags?: string[][] } | null | undefined,
  parentEvent?: { pubkey?: string; author?: { pubkey?: string; hexpubkey?: string }; tags?: string[][] } | null
): string[] {
  const out = new Set<string>();
  const add = (pk: unknown) => {
    if (isHex64(pk)) out.add(pk);
  };
  const inspect = (
    ev:
      | { pubkey?: string; author?: { pubkey?: string; hexpubkey?: string }; tags?: string[][] }
      | null
      | undefined
  ) => {
    if (!ev) return;
    add(ev.author?.hexpubkey || ev.author?.pubkey || ev.pubkey);
    const tags = ev.tags || [];
    const rootE = tags.find((t) => t[0] === 'e' && t[3] === 'root' && t[1]);
    if (rootE) add(rootE[4]);
    const rootUpperE = tags.find((t) => t[0] === 'E' && t[1]);
    if (rootUpperE) add(rootUpperE[3]);
    const rootUpperP = tags.find((t) => t[0] === 'P' && t[1]);
    if (rootUpperP) add(rootUpperP[1]);
    const rootUpperA = tags.find((t) => t[0] === 'A' && t[1]);
    if (rootUpperA) add(parseCoordinate(rootUpperA[1])?.pubkey);
  };
  inspect(event);
  inspect(parentEvent);
  return [...out];
}

/** True when the Pantry, the members' relay, is the only relay in `urls`. */
export function onlyPantry(urls: string[]): boolean {
  return urls.length > 0 && urls.every((url) => outboxKey(url) === PANTRY_KEY);
}

/** A post taken out of a repost that came only from the Pantry is a Pantry post too. */
export function keepPantrySource<T>(repost: Parameters<typeof observedEventRelays>[0], inner: T): T {
  if (onlyPantry(observedEventRelays(repost))) {
    (inner as { _pantryRepost?: true })._pantryRepost = true;
  }
  return inner;
}
