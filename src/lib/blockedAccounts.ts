/**
 * Accounts hidden from everyone, everywhere on the site. Adding one is a line
 * here and a deploy. Nothing is deleted: their events stay on the relays and
 * the site doesn't show them.
 *
 * Where it applies: anything NDK reads (`dropBlockedEvents`, installed in
 * $lib/nostr), one-shot relay reads ($lib/relayCollect), the Primal cache, and
 * what earlier visits saved in the browser. New code that opens its own socket
 * has to call `isBlockedEvent` itself.
 */
import { writable } from 'svelte/store';

/** Lowercase hex. */
export const BLOCKED_PUBKEYS: ReadonlySet<string> = new Set([
  // Three spam accounts, blocked 2026-12-21
  '3c0102537468870c595b65aac0e15869d18e268c055ad044c0aa40db5222b903',
  '22cdf49c0c0b39ab4d7eafb500e1ca69efa7a0c91edf418d9a848b6f18997a67',
  'e859f7912433cf3d3551e07dc31f9c964d4b464e3ff1449ddf0c2fbf8abc8d7f'
]);

export interface BlockableEvent {
  id?: string;
  pubkey?: string;
  kind?: number;
  content?: string;
  tags?: string[][];
}

export function isBlockedPubkey(pubkey: unknown): boolean {
  return typeof pubkey === 'string' && BLOCKED_PUBKEYS.has(pubkey.trim().toLowerCase());
}

/** The author of an event carried as JSON inside another one. */
function innerAuthor(json: unknown): unknown {
  if (typeof json !== 'string' || !json) return undefined;
  try {
    return JSON.parse(json)?.pubkey;
  } catch {
    return undefined;
  }
}

const tagValue = (event: BlockableEvent, name: string): string | undefined =>
  Array.isArray(event.tags)
    ? event.tags.find((t) => Array.isArray(t) && t[0] === name)?.[1]
    : undefined;

/**
 * Is this event by a blocked account, or does it carry something that is?
 * Reposts are signed by whoever shared the note, and zap receipts by the
 * payment server, so both are judged by the author inside as well.
 */
export function isBlockedEvent(event: BlockableEvent | null | undefined): boolean {
  if (!event) return false;
  if (isBlockedPubkey(event.pubkey)) return true;
  if (event.kind === 6 || event.kind === 16) {
    const author = innerAuthor(event.content);
    if (author !== undefined) return isBlockedPubkey(author);
    // Nothing embedded: the note's author is in a `p` tag.
    return (event.tags ?? []).some(
      (t) => Array.isArray(t) && t[0] === 'p' && isBlockedPubkey(t[1])
    );
  }
  if (event.kind === 9735) {
    return (
      isBlockedPubkey(tagValue(event, 'P')) ||
      isBlockedPubkey(innerAuthor(tagValue(event, 'description')))
    );
  }
  return false;
}

/**
 * Posts dropped so far, by id. A link that holds only a post's id can't be
 * recognised until the post arrives; $lib/blockedLinks reads this.
 */
export const blockedEventIds = writable<ReadonlySet<string>>(new Set());

export function rememberBlocked(event: BlockableEvent): void {
  const id = event.id?.toLowerCase();
  if (!id) return;
  blockedEventIds.update((ids) => (ids.has(id) ? ids : new Set(ids).add(id)));
}

type EventReceived = (event: BlockableEvent, ...rest: never[]) => void;

/**
 * Make every NDK subscription skip blocked events. `subscribe`, `fetchEvent`,
 * `fetchEvents` and NDK's own cache all hand events over through
 * `eventReceived`, so they are dropped before anything is shown or saved.
 * Installing twice does nothing.
 */
export function dropBlockedEvents(Subscription: {
  prototype: { eventReceived: (...args: never[]) => void };
}): void {
  const proto = Subscription.prototype as unknown as {
    eventReceived: EventReceived & { dropsBlocked?: true };
  };
  const original = proto.eventReceived;
  if (original.dropsBlocked) return;
  const guarded: EventReceived & { dropsBlocked?: true } = function (
    this: unknown,
    event,
    ...rest
  ) {
    if (isBlockedEvent(event)) return rememberBlocked(event);
    original.call(this, event, ...rest);
  };
  guarded.dropsBlocked = true;
  proto.eventReceived = guarded;
}

/** Make NDK's saved profiles answer "none" for blocked accounts. */
export function hideBlockedProfiles<P>(adapter: {
  fetchProfile?: (pubkey: string) => Promise<P | null>;
}): void {
  const original = adapter.fetchProfile;
  if (!original) return;
  adapter.fetchProfile = async (pubkey) =>
    isBlockedPubkey(pubkey) ? null : original.call(adapter, pubkey);
}
