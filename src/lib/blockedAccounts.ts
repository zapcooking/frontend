/**
 * Accounts and posts hidden from everyone, everywhere on the site. Nothing is
 * deleted: the events stay on the relays and the site doesn't show them.
 *
 * Two lists feed it: the spam accounts below, where adding one takes a deploy,
 * and the "hide everywhere" list the admins keep on the review page
 * ($lib/hiddenList), which arrives through `setHiddenList` as hashes.
 *
 * Where it applies: anything NDK reads (`dropBlockedEvents`, installed in
 * $lib/nostr), one-shot relay reads ($lib/relayCollect), the Primal cache, and
 * what earlier visits saved in the browser. New code that opens its own socket
 * has to call `isBlockedEvent` itself.
 */
import { get, writable } from 'svelte/store';
import { parseCoordinate } from './coordinate';
import { addressOf, hashOf, type HiddenHashes } from './hiddenList';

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

const lower = (value: unknown): string =>
  typeof value === 'string' ? value.trim().toLowerCase() : '';

/** The spam accounts above only. Private messages use this one, not the admins' list. */
export function isSpamPubkey(pubkey: unknown): boolean {
  return BLOCKED_PUBKEYS.has(lower(pubkey));
}

// --- The "hide everywhere" list ----------------------------------------------

let accounts: ReadonlySet<string> = new Set();
let posts: ReadonlySet<string> = new Set();
let addresses: ReadonlySet<string> = new Set();
let version = '';
/** Who is signed in here. Never set on the server, where requests share this module. */
let own = '';

const MAX_HASHES = 20_000;
const hashes = new Map<string, string>();

/** With an empty list nothing is hashed, so it costs nothing. */
function listed(list: ReadonlySet<string>, value: string): boolean {
  if (!list.size || !value) return false;
  let hash = hashes.get(value);
  if (!hash) {
    if (hashes.size >= MAX_HASHES) hashes.clear();
    hashes.set(value, (hash = hashOf(value)));
  }
  return list.has(hash);
}

export function isBlockedPubkey(pubkey: unknown): boolean {
  const key = lower(pubkey);
  if (BLOCKED_PUBKEYS.has(key)) return true;
  // A hidden cook still gets their own records. Without them the site could take
  // their follows or meal plan for empty and save over them.
  return key !== own && listed(accounts, key);
}

/** Give the author where it's known: people still see their own posts. */
export function isHiddenPostId(id: unknown, author?: unknown): boolean {
  return listed(posts, lower(id)) && !(own && lower(author) === own);
}

export function isHiddenAddress(kind: number, pubkey: string, d: string): boolean {
  return (
    addresses.size > 0 && lower(pubkey) !== own && listed(addresses, addressOf(kind, pubkey, d))
  );
}

/** The same for a recipe's or a list's `kind:pubkey:d`, by its author too. */
export function isHiddenCoordinate(aTag: string): boolean {
  const at = parseCoordinate(aTag);
  return !!at && (isBlockedPubkey(at.pubkey) || isHiddenAddress(at.kind, at.pubkey, at.identifier));
}

/** Goes up when what is hidden changed, for lists that are already on screen. */
export const hiddenListChanges = writable(0);

/** Changes with the list. Empty while nothing is hidden. */
export const hiddenListVersion = (): string => version;

export function setHiddenList(list: HiddenHashes): void {
  const all = [list.accounts, list.posts, list.addresses].map((l) => [...l].sort());
  const next = all.some((l) => l.length) ? hashOf(JSON.stringify(all)).slice(0, 16) : '';
  if (next === version) return;
  version = next;
  [accounts, posts, addresses] = all.map((l) => new Set(l));
  rejudge();
}

export function setOwnPubkey(pubkey: string): void {
  if (lower(pubkey) === own) return;
  own = lower(pubkey);
  if (version) rejudge();
}

// --- Events --------------------------------------------------------------------

/** One thing an event shows: itself, or the post it carries. */
interface Shown {
  pubkey?: string;
  id?: string;
  address?: [kind: number, pubkey: string, d: string];
}

/**
 * Not dropped for an account on the admins' list: private messages, and the
 * relay lists that say where to send one.
 */
const PRIVATE_KINDS = new Set([4, 1059, 10002, 10050]);

const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;

/** An event carried as JSON inside another one. */
function parseInner(json: unknown): BlockableEvent | undefined {
  if (typeof json !== 'string' || !json) return undefined;
  try {
    const inner = JSON.parse(json);
    return inner && typeof inner === 'object' ? inner : undefined;
  } catch {
    return undefined;
  }
}

const tagsOf = (event: BlockableEvent): string[][] =>
  Array.isArray(event.tags) ? event.tags.filter(Array.isArray) : [];

const tagValue = (event: BlockableEvent, name: string): string | undefined =>
  text(tagsOf(event).find((t) => t[0] === name)?.[1]);

function itself(event: BlockableEvent): Shown {
  const { kind } = event;
  const pubkey = text(event.pubkey);
  const shown: Shown = { pubkey, id: text(event.id) };
  if (pubkey && typeof kind === 'number' && kind >= 30000 && kind < 40000) {
    shown.address = [kind, pubkey, tagValue(event, 'd') ?? ''];
  }
  return shown;
}

/**
 * Reposts are signed by whoever shared the note, and zap receipts by the
 * payment server, so both are judged by what's inside as well.
 */
function shownBy(event: BlockableEvent): Shown[] {
  const shown = [itself(event)];
  if (event.kind === 6 || event.kind === 16) {
    const inner = parseInner(event.content);
    if (inner?.pubkey !== undefined) return [...shown, itself(inner)];
    // Nothing embedded: the note and its author are in the tags.
    for (const [name, value] of tagsOf(event)) {
      if (name === 'p') shown.push({ pubkey: text(value) });
      if (name === 'e') shown.push({ id: text(value) });
      if (name === 'a') {
        const at = parseCoordinate(value);
        if (at) shown.push({ address: [at.kind, at.pubkey, at.identifier] });
      }
    }
  } else if (event.kind === 9735) {
    shown.push({ pubkey: tagValue(event, 'P') });
    shown.push({ pubkey: text(parseInner(tagValue(event, 'description'))?.pubkey) });
  }
  return shown;
}

const isHiddenThing = ({ pubkey, id, address }: Shown): boolean =>
  isBlockedPubkey(pubkey) ||
  isHiddenPostId(id, pubkey) ||
  (!!address && isHiddenAddress(...address));

/** Is this event hidden, or by a blocked account, or does it carry something that is? */
export function isBlockedEvent(event: BlockableEvent | null | undefined): boolean {
  if (!event) return false;
  if (PRIVATE_KINDS.has(event.kind ?? -1)) return isSpamPubkey(event.pubkey);
  const shown = shownBy(event);
  remember(event, shown);
  return shown.some(isHiddenThing);
}

/** Shown here only because it's by whoever is signed in. */
export function isShownToOwnerOnly(event: BlockableEvent): boolean {
  if (!own || lower(event.pubkey) !== own) return false;
  const { id, address } = itself(event);
  return (
    listed(accounts, own) ||
    listed(posts, lower(id)) ||
    (!!address && listed(addresses, addressOf(...address)))
  );
}

/**
 * Posts dropped so far, by id. A link that holds only a post's id can't be
 * recognised until the post arrives; $lib/blockedLinks reads this. So do the
 * lists already on screen, through `hiddenPosts` in $lib/deletedPosts.
 */
export const blockedEventIds = writable<ReadonlySet<string>>(new Set());

export function rememberBlocked(event: BlockableEvent): void {
  const id = lower(event.id);
  if (!id) return;
  blockedEventIds.update((ids) => (ids.has(id) ? ids : new Set(ids).add(id)));
}

/** What went by in this tab, so a list that arrives later can still take it off the screen. */
const MAX_SEEN = 5000;
const seen = new Map<string, Shown[]>();
/** Profiles, follows, reactions and zaps aren't posts. */
const NOT_POSTS = new Set([0, 3, 5, 7, 9735]);

function remember(event: BlockableEvent, shown: Shown[]): void {
  if (typeof window === 'undefined') return;
  const { kind = 0 } = event;
  if (NOT_POSTS.has(kind) || (kind >= 10000 && kind < 30000)) return;
  // The feed shows the note a repost carries under the note's own id.
  const carried = kind === 6 || kind === 16 ? shown.slice(1).filter((s) => s.id) : [];
  // A repost often says less than the note itself did, such as only its id.
  for (const s of carried) if (!seen.get(lower(s.id))?.[0].pubkey) seen.set(lower(s.id), [s]);
  const id = lower(event.id);
  if (id) {
    seen.delete(id);
    seen.set(id, shown);
  }
  while (seen.size > MAX_SEEN) seen.delete(seen.keys().next().value!);
}

/** The list or the account changed: judge again what went by. */
function rejudge(): void {
  const blocked = new Set([...get(blockedEventIds)].filter((id) => !seen.has(id)));
  for (const [id, shown] of seen) if (shown.some(isHiddenThing)) blocked.add(id);
  // Always a new set: links are judged against the list as well.
  blockedEventIds.set(blocked);
  hiddenListChanges.update((n) => n + 1);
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
