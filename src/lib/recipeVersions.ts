/**
 * Looks for a version of the cook's own recipe that's newer than the one they're editing,
 * such as one saved on another device. Publishing replaces the whole recipe, so without
 * this the newer one would be gone. Same rules as Android's RecipeVersions.kt.
 */
import type NDK from '@nostr-dev-kit/ndk';
import type { NDKEvent, NostrEvent } from '@nostr-dev-kit/ndk';
import { getEventHash, verifyEvent, type Event as SignedEvent } from 'nostr-tools';
import { parseCoordinate } from '$lib/coordinate';
import { isTombstone, OWN_RELAY } from '$lib/ownRelayRecipe';
import { outboxKey, PANTRY_URL } from '$lib/outboxRelays';
import { publishQueue } from '$lib/publishQueue';
import type { RecipeBasis } from '$lib/recipeBasis';
import { collect } from '$lib/relayCollect';
import { relayListCache } from '$lib/relayListCache';
import { RELAY_SETS } from '$lib/relays/relaySets';
import { isComplete, readOwnRecords, type OwnRecords } from '$lib/services/ownRecords';

const DELETION = 5;
const OTHERS_MS = 10_000;
/** Once the cook's own relays have answered, how long the others get. */
const GRACE_MS = 1000;

export type RecipeEvent = Pick<NostrEvent, 'pubkey' | 'created_at' | 'tags' | 'content'> & {
  id: string;
  kind: number;
  sig?: string;
};

export type FoundVersion =
  /** Nothing newer. */
  | { status: 'newest' }
  | { status: 'newer'; event: RecipeEvent }
  /** `at`: the deletion's date (seconds). */
  | { status: 'deleted'; at: number }
  /** Can't tell. `silent`: the cook's relays that connected but didn't answer. */
  | { status: 'not-checked'; silent: string[] };

/** One relay's newest version, and the date of its newest deletion there. */
interface Copy {
  event?: RecipeEvent;
  deletedAt: number;
}
interface Read extends Pick<OwnRecords, 'enough' | 'silent'> {
  reads: NonNullable<OwnRecords['reads']>;
  /** By relay. */
  copies: Map<string, Copy>;
}

/** Relays keep the later one. With equal dates, the lowest id wins (NIP-01). */
const isNewer = (a: { id: string; at: number }, b: { id: string; at: number }) =>
  a.at > b.at || (a.at === b.at && a.id < b.id);
const versionOf = (event: RecipeEvent) => ({ id: event.id, at: event.created_at });

/** Null when there's nothing newer than what `basis` says. What was sent from here isn't news. */
export function newerThan(basis: RecipeBasis, copies: Iterable<Copy>): FoundVersion | null {
  const version = basis.version ?? { id: '', at: 0 };
  const sent = new Set((basis.sent ?? []).map((v) => v.id));
  let newest: RecipeEvent | undefined;
  let deletedAt = 0;
  let republishedAt = 0;
  for (const copy of copies) {
    deletedAt = Math.max(deletedAt, copy.deletedAt);
    if (!copy.event) continue;
    if (sent.has(copy.event.id)) republishedAt = Math.max(republishedAt, copy.event.created_at);
    else if (isTombstone(copy.event)) deletedAt = Math.max(deletedAt, copy.event.created_at);
    else if (isNewer(versionOf(copy.event), newest ? versionOf(newest) : version))
      newest = copy.event;
  }
  const answered = Math.max(basis.deletedAt ?? 0, republishedAt);
  if (newest && newest.created_at > Math.max(deletedAt, basis.deletedAt ?? 0)) {
    return { status: 'newer', event: newest };
  }
  // A deletion covers every version up to its date.
  if (deletedAt > answered && deletedAt >= version.at) return { status: 'deleted', at: deletedAt };
  return null;
}

/** Whether the relays that answered are enough to go on. `silentBefore`: see beforePublishing. */
export function isEnough(basis: RecipeBasis, read: Read, silentBefore: readonly string[]): boolean {
  if (!read.silent.length) return read.enough;
  const [silent] = read.silent;
  if (read.silent.length > 1 || !silentBefore.includes(silent) || !basis.version) return false;
  const { version, deletedAt = 0 } = basis;
  const isUpToDate = ({ event, deletedAt: deleted }: Copy) =>
    deletedAt >= version.at
      ? Math.max(deleted, event?.created_at ?? 0) >= deletedAt
      : !!event && !isNewer(version, versionOf(event));
  const anotherHasIt = [...read.copies].some(([url, copy]) => url !== silent && isUpToDate(copy));
  const others = read.reads.filter((r) => r.url !== silent);
  return anotherHasIt && (!others.length || isComplete(others));
}

const verified = (event: object) => {
  try {
    return verifyEvent(event as SignedEvent);
  } catch {
    return false;
  }
};
const dTagOf = (event: { tags: string[][] }) => event.tags.find((t) => t[0] === 'd')?.[1];

/** An edit from this browser that no relay has confirmed yet. */
async function waitingHere(kind: number, pubkey: string, dTag: string): Promise<Copy[]> {
  const items = await publishQueue.getPendingPublishes().catch(() => []);
  return items
    .filter((p) => p.pubkey === pubkey && p.eventData.kind === kind && dTagOf(p.eventData) === dTag)
    .map(({ eventData }) => {
      const event = { ...eventData, pubkey };
      return { event: { ...event, id: getEventHash(event) }, deletedAt: 0 };
    });
}

/**
 * The cook's own relays decide: their relay list, and the ones this app publishes to. The
 * shared recipe relays and ours may hold something newer.
 */
async function read(
  ndk: NDK,
  address: string,
  everyRelay: boolean
): Promise<Read & { here: Copy[]; sure: boolean }> {
  const { kind, pubkey, identifier } = parseCoordinate(address)!;
  // Null: it couldn't be looked up, so there may be relays we don't know of.
  const listed = await relayListCache.get(pubkey).catch(() => null);
  const isPantry = (url: string) => outboxKey(url) === outboxKey(PANTRY_URL);
  const app = [...(ndk.explicitRelayUrls ?? [])].filter((url) => !isPantry(url));
  const own = new Set([...(listed?.write ?? []), ...app].map(outboxKey));
  const others = [
    ...new Map(
      [...(RELAY_SETS.articles?.relays ?? []), OWN_RELAY].map((url) => [outboxKey(url), url])
    )
  ].filter(([key]) => !own.has(key));

  // Over their own sockets: a relay in NDK's pool is sent what's published meanwhile.
  const stop = new AbortController();
  const filters = {
    versions: { kinds: [kind], authors: [pubkey], '#d': [identifier] },
    deletions: { kinds: [DELETION], authors: [pubkey], '#a': [address] }
  };
  const copies = new Map<string, Copy>();
  const askOthers = Promise.all(
    others.map(async ([, url]) => {
      const options = { timeoutMs: OTHERS_MS, signal: stop.signal, keepHidden: true };
      const { events } = await collect(url, filters, options);
      const copy: Copy = { deletedAt: 0 };
      for (const event of events.versions) {
        const isIt = event.kind === kind && event.pubkey === pubkey && dTagOf(event) === identifier;
        const better = !copy.event || isNewer(versionOf(event), versionOf(copy.event));
        if (isIt && better && verified(event)) copy.event = event;
      }
      for (const event of events.deletions) {
        const isIt = event.kind === DELETION && event.pubkey === pubkey;
        if (isIt && event.tags.some((t) => t[0] === 'a' && t[1] === address) && verified(event)) {
          copy.deletedAt = Math.max(copy.deletedAt, event.created_at);
        }
      }
      copies.set(url, copy);
    })
  );
  const mine = await readOwnRecords(ndk, pubkey, kind, {
    dTags: [identifier],
    deletions: true,
    everyRelay,
    also: app,
    accept: (event) => verified(event.rawEvent())
  });
  const timer = setTimeout(() => stop.abort(), GRACE_MS);
  await askOthers;
  clearTimeout(timer);

  for (const [url, { event, deletedAt }] of mine.copies ?? []) {
    copies.set(url, { event: event && (event.rawEvent() as RecipeEvent), deletedAt });
  }
  const here = await waitingHere(kind, pubkey, identifier);
  const { enough, silent, reads = [] } = mine;
  return { enough, silent, reads, copies, here, sure: !!listed };
}

const failed = (error: unknown): FoundVersion => {
  console.warn("[RecipeVersions] Couldn't check for a newer version", error);
  return { status: 'not-checked', silent: [] };
};

/**
 * For opening the editor on `shown`, or on nothing when the page couldn't find the recipe.
 * Goes on once enough relays have answered: beforePublishing asks a slow one again.
 */
export async function beforeEditing(
  ndk: NDK,
  address: string,
  shown: Pick<NDKEvent, 'id' | 'created_at'> | null
): Promise<FoundVersion> {
  try {
    const found = await read(ndk, address, false);
    const version = shown ? { id: shown.id, at: shown.created_at ?? 0 } : undefined;
    const newer = newerThan({ version }, [...found.copies.values(), ...found.here]);
    if (newer) return newer;
    return found.enough && found.sure
      ? { status: 'newest' }
      : { status: 'not-checked', silent: found.silent };
  } catch (error) {
    return failed(error);
  }
}

/**
 * Waits for all of the cook's relays. If one stays silent, it's `not-checked`.
 *
 * `silentBefore`: only when the cook tapped Try again: the relays that were silent the
 * first time. One of them is then ignored if it's the only one still silent and another
 * relay has the version being replaced, or a newer one. Otherwise a dead relay would block
 * publishing for good. What we accept: a newer version that only this relay has is replaced
 * without a warning. Edits made in our apps also go to the shared recipe relays, which are
 * asked too, so that should be rare. A draft that doesn't say which version it started from
 * can't pass this way.
 */
export async function beforePublishing(
  ndk: NDK,
  address: string,
  basis: RecipeBasis,
  silentBefore: readonly string[] = []
): Promise<FoundVersion> {
  try {
    const found = await read(ndk, address, true);
    const newer = newerThan(basis, [...found.copies.values(), ...found.here]);
    if (newer) return newer;
    return found.sure && isEnough(basis, found, silentBefore)
      ? { status: 'newest' }
      : { status: 'not-checked', silent: found.silent };
  } catch (error) {
    return failed(error);
  }
}
