/**
 * NIP-65 inbox routing helpers.
 *
 * Per NIP-65, when an event tags users via `p` tags (replies, mentions,
 * reactions, zap requests), clients SHOULD include those users' *read*
 * (inbox) relays in the publish target set so the events actually land
 * where the recipients read them.
 *
 * This module is the single source of truth for that augmentation. It
 * sits on top of `relayListCache` (which already implements SWR caching
 * with IndexedDB persistence), so the typical lookup is a memory hit.
 *
 * Callers fall into two shapes:
 *   1. Resilient queue (publishQueue.ts) — supplies its own base relay
 *      URLs from the user's relayMode and unions inbox URLs in.
 *   2. Direct publishers (publishReaction.ts, comments/postComment.ts) —
 *      with no base set, the outbox model ($lib/outboxRelays): the
 *      author's own write relays, then recipient inbox relays, then the
 *      app's relay list. (Not the NDK pool: it also holds temporary
 *      relays from other authors' outbox lists, and missed the author's
 *      own write relays.)
 *
 * Both paths cap the total at MAX_PUBLISH_RELAYS to prevent a heavily
 * p-tagged event from fanning out to dozens of relays. NDK uses fast-
 * quorum confirmation on publish, so the cap is mostly a sanity bound.
 */

import type NDK from '@nostr-dev-kit/ndk';
import type { NDKEvent, NDKRelaySet, NDKRelay } from '@nostr-dev-kit/ndk';
import { normalizeRelayUrl, relayListCache } from '$lib/relayListCache';
import { standardRelays } from '$lib/consts';
import {
  outboxRelayUrls,
  recipeListRelayUrls,
  isRecipeListEvent,
  isGroupEvent,
  PANTRY_URL
} from '$lib/outboxRelays';
import { firstValidRelayHint, type RelayHintMap } from '$lib/relayHints';

const HEX64_RE = /^[0-9a-fA-F]{64}$/;

/** Bound for the total relay set per publish. */
export const MAX_PUBLISH_RELAYS = 16;

/**
 * Bound for inbox-cache lookup. Cache is SWR-backed, so the typical
 * path resolves in microseconds. The bound is for the network-fetch
 * branch — a hung discovery relay can't stall the publish path.
 */
export const INBOX_LOOKUP_TIMEOUT_MS = 1500;

/**
 * Resolve recipient inbox (kind:10002 read) relay URLs for every
 * non-self pubkey in the event's `p` tags.
 *
 * Returns an empty array when:
 *   - The event has no `p` tags (no recipient targeting)
 *   - All `p` tags reference the event's own author
 *   - The cache lookup fails / times out (additive feature, never blocks)
 */
export async function getRecipientInboxRelays(event: NDKEvent, author?: string): Promise<string[]> {
  // The author: the event's own pubkey, or (unsigned, not filled in yet)
  // the one the caller resolved.
  const self = event.pubkey || author;
  const targets = new Set<string>();
  for (const tag of event.tags) {
    if (tag[0] !== 'p' || !tag[1] || !HEX64_RE.test(tag[1])) continue;
    // Skip self — no need to publish to our own inbox.
    if (self && tag[1] === self) continue;
    targets.add(tag[1]);
  }
  if (targets.size === 0) return [];

  try {
    const lookupPromise = relayListCache.getMany([...targets]);
    const timeoutPromise = new Promise<Map<string, { read: string[] }>>((resolve) =>
      setTimeout(() => resolve(new Map()), INBOX_LOOKUP_TIMEOUT_MS)
    );
    const lists = await Promise.race([lookupPromise, timeoutPromise]);

    const inbox = new Set<string>();
    for (const list of lists.values()) {
      if (!list || !Array.isArray(list.read)) continue;
      for (const url of list.read) inbox.add(url);
    }
    return [...inbox];
  } catch (err) {
    console.warn('[nip65Routing] inbox lookup failed:', err);
    return [];
  }
}

/** How long a publish waits for its chosen relays to finish connecting. */
export const CONNECT_WAIT_MS = 4000;

/** NDK's relay status for an open connection (NDKRelayStatus.CONNECTED and above). */
const RELAY_CONNECTED = 5;

/** What waitForConnected needs from an NDKRelay. */
export interface ConnectableRelay {
  status: number;
  once(event: 'connect', fn: () => void): unknown;
  removeListener(event: 'connect', fn: () => void): unknown;
}

/**
 * Resolves once every relay is connected, or after `maxMs`, whichever comes
 * first (already-connected relays don't wait). Never rejects.
 */
export function waitForConnected(relays: ConnectableRelay[], maxMs: number): Promise<void> {
  const pending = relays.filter((r) => r.status < RELAY_CONNECTED);
  if (pending.length === 0) return Promise.resolve();
  return new Promise((resolve) => {
    let left = pending.length;
    const handlers: [ConnectableRelay, () => void][] = [];
    const done = () => {
      clearTimeout(timer);
      for (const [r, h] of handlers) r.removeListener('connect', h);
      resolve();
    };
    const timer = setTimeout(done, maxMs);
    for (const r of pending) {
      const h = () => {
        left -= 1;
        if (left === 0) done();
      };
      handlers.push([r, h]);
      r.once('connect', h);
    }
  });
}

/** Race a lookup against INBOX_LOOKUP_TIMEOUT_MS; `fallback` on timeout or error. */
function bounded<T>(p: Promise<T>, fallback: T): Promise<T> {
  return Promise.race([
    p.catch(() => fallback),
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), INBOX_LOOKUP_TIMEOUT_MS))
  ]);
}

/** The author's own write (outbox) relays from their kind 10002; [] if unknown. */
export async function getOwnWriteRelays(pubkey: string | undefined): Promise<string[]> {
  if (!pubkey || !HEX64_RE.test(pubkey)) return [];
  const list = await bounded(relayListCache.get(pubkey), null);
  return Array.isArray(list?.write) ? list!.write : [];
}

/**
 * Resolve one author's first valid public `wss://` write relay (their NIP-65
 * outbox — where notes they authored can be found), bounded at
 * INBOX_LOOKUP_TIMEOUT_MS so a slow relay never stalls posting. Falls back
 * to `fallbackUrls` (e.g. the relay we observed the event on) when the author
 * has no valid write relay.
 */
export async function resolveAuthorRelayHint(
  pubkey: string | undefined,
  fallbackUrls?: readonly unknown[]
): Promise<string> {
  if (pubkey && HEX64_RE.test(pubkey)) {
    const list = await bounded(relayListCache.get(pubkey), null);
    const writeHint = firstValidRelayHint(list?.write);
    if (writeHint) return writeHint;
  }
  return firstValidRelayHint(fallbackUrls);
}

/**
 * Resolve a pubkey -> write-relay hint map for a batch of authors (e.g. root
 * and parent authors of a reply or comment), bounded at
 * INBOX_LOOKUP_TIMEOUT_MS. Uses a null-prototype object so lookups never
 * collide with Object.prototype keys.
 */
export async function resolveAuthorRelayHints(
  pubkeys: readonly string[],
  fallbacks?: ReadonlyMap<string, readonly unknown[]>
): Promise<RelayHintMap> {
  const valid = [...new Set(pubkeys.filter((pk) => HEX64_RE.test(pk)))];
  const hints: RelayHintMap = Object.create(null);
  if (valid.length > 0) {
    const lists = await bounded(
      relayListCache.getMany(valid),
      new Map<string, { write?: string[] }>()
    );
    for (const pk of valid) {
      const writeHint = firstValidRelayHint(lists.get(pk)?.write);
      if (writeHint) hints[pk] = writeHint;
    }
  }
  if (fallbacks) {
    for (const [pk, urls] of fallbacks) {
      if (!HEX64_RE.test(pk) || hints[pk]) continue;
      const fb = firstValidRelayHint(urls);
      if (fb) hints[pk] = fb;
    }
  }
  return hints;
}

/**
 * Outbox-model target URLs for an event the reader authored: own write
 * relays, then recipient inbox relays, then the app's relay list, capped.
 * A NIP-29 group event (an `h` tag) stays on pantry.
 */
export async function outboxTargetUrls(
  event: NDKEvent,
  author?: string,
  inbox = true
): Promise<string[]> {
  if (isGroupEvent(event.tags)) return [PANTRY_URL];
  const me = event.pubkey || author;
  if (!inbox) return isRecipeListEvent(event) ? listRelayUrls(me) : ownAndAppRelayUrls(me);
  const { getCurrentRelays } = await import('$lib/nostr');
  const [own, recipients] = await Promise.all([
    getOwnWriteRelays(me),
    getRecipientInboxRelays(event, me)
  ]);
  return outboxRelayUrls({ own, recipients, app: getCurrentRelays() });
}

/** Follow, mute and bookmark lists, deletions and reports: own write relays, then the app's relays. */
export async function ownAndAppRelayUrls(pubkey: string | undefined): Promise<string[]> {
  return ownAndAppRelayUrlsFrom(await getOwnWriteRelays(pubkey));
}

/** ownAndAppRelayUrls for an already-resolved set of own write relays. */
export async function ownAndAppRelayUrlsFrom(ownWrite: string[]): Promise<string[]> {
  const { getCurrentRelays } = await import('$lib/nostr');
  return outboxRelayUrls({ own: ownWrite, recipients: [], app: getCurrentRelays() });
}

/**
 * Where the member's recipe lists (kind 30001) live: own write relays, the
 * app's relays and RECIPE_LIST_RELAYS, minus relays that refuse lists
 * ($lib/outboxRelays recipeListRelayUrls). Lists are published here
 * (outboxRelaySet 'list') AND read from here (My Kitchen, the Saved-list
 * safety read and absence proof) — one set, so a read can never miss a
 * relay that a write reached.
 */
export async function listRelayUrls(pubkey: string | undefined): Promise<string[]> {
  return listRelayUrlsFrom(await getOwnWriteRelays(pubkey));
}

/** listRelayUrls for an already-resolved set of own write relays. */
export async function listRelayUrlsFrom(ownWrite: string[]): Promise<string[]> {
  const { getCurrentRelays } = await import('$lib/nostr');
  return recipeListRelayUrls({ own: ownWrite, app: getCurrentRelays() });
}

/**
 * listRelayUrls as an NDK relay set, for reading the member's lists through
 * NDK. Undefined (NDK's default routing) when the set can't be built.
 */
export async function listRelaySet(ndk: NDK, pubkey: string): Promise<NDKRelaySet | undefined> {
  try {
    return relaySetForUrls(ndk, await listRelayUrls(pubkey));
  } catch (e) {
    console.warn('[nip65Routing] list relay set failed, using default routing:', e);
    return undefined;
  }
}

/** An NDK relay set for exactly these URLs; undefined when none can be used. */
export async function relaySetForUrls(ndk: NDK, urls: string[]): Promise<NDKRelaySet | undefined> {
  if (urls.length === 0) return undefined;
  const { NDKRelaySet } = await import('@nostr-dev-kit/ndk');
  const pool = (
    ndk as unknown as {
      pool: { getRelay: (url: string, connect: boolean, temporary: boolean) => NDKRelay | null };
    }
  ).pool;
  const relays = urls.map((u) => pool.getRelay(u, true, true)).filter((r): r is NDKRelay => !!r);
  return relays.length ? new NDKRelaySet(new Set(relays), ndk) : undefined;
}

/**
 * The signed-in user's pubkey. Prefer the signer because `ndk.activeUser`
 * can be stale after switching accounts; fall back to it when no signer
 * user is available. Undefined when neither knows.
 */
export async function resolveAuthorPubkey(ndk: NDK): Promise<string | undefined> {
  const n = ndk as unknown as {
    activeUser?: { pubkey?: string };
    signer?: { user: () => Promise<{ pubkey?: string }> };
  };
  try {
    const pubkey = (await n.signer?.user())?.pubkey;
    if (pubkey) return pubkey;
  } catch {
    // Fall back to activeUser when the current signer cannot resolve its user.
  }
  return n.activeUser?.pubkey;
}

/**
 * Where a zap receipt should be published (the zap request's NIP-57
 * `relays` tag): the zapper's own write relays, the recipient's read
 * relays, the app's relay list — the same outbox rule as other engagement.
 *
 * `max` caps the list for callers that put it in a zap request: LNURL
 * providers reject a `relays` tag that is too long (Lightning Goats takes
 * 8, refuses 9+ as an "invalid zap request"). A capped list reserves half
 * its slots for the zapper's own relays so the recipient's still make it.
 */
export async function zapReceiptRelayUrls(
  me: string | undefined,
  recipient: string,
  max?: number
): Promise<string[]> {
  const { getCurrentRelays } = await import('$lib/nostr');
  const [own, theirs] = await Promise.all([
    getOwnWriteRelays(me),
    HEX64_RE.test(recipient)
      ? bounded(
          relayListCache.getMany([recipient]).then((m) => m.get(recipient)?.read ?? []),
          [] as string[]
        )
      : Promise.resolve([] as string[])
  ]);
  if (max === undefined) {
    return outboxRelayUrls({ own, recipients: theirs, app: getCurrentRelays() });
  }
  return outboxRelayUrls(
    { own: own.slice(0, Math.ceil(max / 2)), recipients: theirs, app: getCurrentRelays() },
    max
  );
}

/**
 * Receipt relays for an ANONYMOUS zap: the recipient's read relays plus the
 * app's fixed public defaults. Nothing from this device — not the member's
 * write relays and not the saved custom relay list (getCurrentRelays) —
 * since a personal relay in either would link the ephemeral request back to
 * whoever uses the device.
 */
export async function anonymousZapReceiptRelayUrls(recipient: string): Promise<string[]> {
  const theirs = HEX64_RE.test(recipient)
    ? await bounded(
        relayListCache.getMany([recipient]).then((m) => m.get(recipient)?.read ?? []),
        [] as string[]
      )
    : [];
  return outboxRelayUrls({ own: [], recipients: theirs, app: standardRelays });
}

/**
 * Build a deduped, capped list of relay URLs unioning a caller-supplied
 * base set with NIP-65 inbox relays for the event's tagged recipients.
 *
 * Order in the result favors the base URLs (caller's intent) so when
 * the cap kicks in, base relays are kept and inbox URLs may be dropped.
 *
 * Dedupes by normalized URL (`relayListCache.normalizeRelayUrl`) so
 * `wss://example.com` and `wss://example.com/` don't both count toward
 * the cap. The first-seen original spelling is preserved in the result
 * — NDK's relay pool keys by raw URL, so passing the variant we've
 * already seen elsewhere keeps the existing connection state intact.
 */
export async function unionInboxRelayUrls(event: NDKEvent, baseUrls: string[]): Promise<string[]> {
  const inboxUrls = await getRecipientInboxRelays(event);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const url of [...baseUrls, ...inboxUrls]) {
    if (out.length >= MAX_PUBLISH_RELAYS) break;
    const key = normalizeRelayUrl(url);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(url);
  }
  return out;
}

/**
 * Build an NDKRelaySet for an event using NIP-65 inbox routing.
 *
 * When `baseUrls` is omitted, the outbox model (outboxTargetUrls): the
 * author's own write relays, recipient inbox relays, the app's relay
 * list. With `baseUrls`, those plus recipient inbox relays. Best-effort
 * connect with a short settle delay so freshly-instantiated relays have
 * a chance to open before we hand them to NDK's publish.
 *
 * Returns null when no relays could be resolved at all — caller should
 * either fall back to `event.publish()` (NDK default) or surface an
 * error, depending on context.
 */
export async function buildInboxAwareRelaySet(opts: {
  event: NDKEvent;
  ndk: NDK;
  baseUrls?: string[];
  /** false: no recipient inboxes (lists: their `p` tags aren't recipients). */
  inbox?: boolean;
}): Promise<NDKRelaySet | null> {
  const { event, ndk } = opts;

  // An unsigned event may not carry its pubkey yet (NDK fills it in when
  // it signs): fall back to the signed-in user.
  const author = event.pubkey || (await resolveAuthorPubkey(ndk));
  const targetUrls = opts.baseUrls
    ? await unionInboxRelayUrls(event, opts.baseUrls)
    : await outboxTargetUrls(event, author, opts.inbox ?? true);
  if (targetUrls.length === 0) return null;

  const { NDKRelaySet } = await import('@nostr-dev-kit/ndk');
  const pool = (
    ndk as unknown as {
      pool: {
        getRelay: (url: string, connect: boolean, temporary: boolean) => NDKRelay | null;
      };
    }
  ).pool;

  const relays: NDKRelay[] = [];
  for (const url of targetUrls) {
    const relay = pool.getRelay(url, true, true);
    if (relay) relays.push(relay);
  }

  if (relays.length === 0) return null;

  // Start every connection, then wait (bounded) until they're open. NDK's
  // connect() returns before the socket opens, and its publish waits only
  // 2.5 s for a relay that isn't connected yet before dropping it, so a
  // slower relay (pyramid, an AUTH-heavy one) missed likes published while
  // it was still connecting. A relay that fails or takes longer than
  // CONNECT_WAIT_MS is left to NDK as before: best effort, not strict.
  for (const r of relays) {
    (r as unknown as { connect: () => Promise<unknown> }).connect().catch(() => {});
  }
  await waitForConnected(relays as unknown as ConnectableRelay[], CONNECT_WAIT_MS);

  return new NDKRelaySet(new Set(relays), ndk);
}

/**
 * The relay set for publishing something the reader authored, by the
 * outbox rule, for `event.publish(...)`. `undefined` (NDK's default: the
 * connected pool) only when no relay could be resolved.
 *
 * - `kind: 'list'` — follow, mute and bookmark lists (and their deletions):
 *   the reader's own write relays and the app's relay list. Recipe lists
 *   (kind 30001) and their deletions: listRelayUrls.
 *   Their `p` tags are list entries, not recipients, so no inbox fan-out
 *   (a follow list would otherwise reach every followed person's inbox).
 * - `kind: 'engagement'` — reposts and the like: also the recipients' read
 *   relays, as for reactions and comments.
 */
export async function outboxRelaySet(
  event: NDKEvent,
  kind: 'list' | 'engagement'
): Promise<NDKRelaySet | undefined> {
  const ndk = event.ndk;
  if (!ndk) return undefined;
  try {
    return (
      (await buildInboxAwareRelaySet({ event, ndk, inbox: kind === 'engagement' })) ?? undefined
    );
  } catch (e) {
    console.warn('[nip65Routing] outbox relay set failed, using the pool:', e);
    return undefined;
  }
}
