import { NDKEvent } from '@nostr-dev-kit/ndk';
import type NDK from '@nostr-dev-kit/ndk';
import { verifyEvent } from 'nostr-tools';
import { get } from 'svelte/store';
import { userPublickey } from '$lib/nostr';
import type { NostrEvent } from '$lib/relayCollect';
import {
  getListSeen,
  isFreshAccount,
  isOwnListEvent,
  noteListSeen,
  publishUntilAcked,
  queryRelayNewest,
  readListFromRelays,
  type OwnListId,
  type QueryList
} from '$lib/savedList';
import {
  LIST_PUBLISH_OK_TIMEOUT_MS,
  decideSavedListBase,
  newestList,
  type ListEvent,
  type ListRelayAnswer
} from '$lib/savedListSafety';
import { signAs } from '$lib/signAs';

/**
 * One safe edit to one of the member's own lists (bookmarks, mutes, saved
 * packs). A list is a single replaceable event, so every edit publishes the
 * whole list again. The rules are the ones for saved recipes
 * ($lib/savedListSafety): read the list from the relays it is written to,
 * build the edit on what was read, publish to those same relays. When the
 * read can't tell what the list holds, nothing is published.
 */

export interface OwnList extends OwnListId {
  /** What the member calls it, as in "your bookmarks". */
  name: string;
}

/** The next version of a list. */
export interface ListContent {
  tags: string[][];
  content: string;
}

/**
 * The one change an edit makes. `base` is null when the member has no list
 * yet. Returns null when there is nothing to change. Whatever it throws ends
 * the edit with nothing published.
 */
export type ListChange = (
  base: ListEvent | null
) => ListContent | null | Promise<ListContent | null>;

/** An edit that wasn't saved. `message` is for the member. */
export class OwnListError extends Error {
  constructor(
    readonly reason: 'unconfirmed' | 'signer' | 'publish' | 'uncertain',
    message: string
  ) {
    super(message);
    this.name = 'OwnListError';
  }
}

/** The list couldn't be read well enough to edit it. */
export const unconfirmedMessage = (name: string) =>
  `Couldn't load your ${name} from your relays, so nothing was changed. Please try again in a moment.`;

/** How long `change` may take: it can ask a signer to decrypt and encrypt. */
export const CHANGE_TIMEOUT_MS = 60_000;

let query: QueryList = queryRelayNewest;
/** Test seam: how one relay is read. */
export function __setOwnListQueryForTests(q: QueryList | null): void {
  query = q ?? queryRelayNewest;
}

const keyOf = (pubkey: string, list: OwnListId) => `${pubkey}:${list.kind}:${list.dTag ?? ''}`;
/** Per list, the date of the last version this session sent. */
const lastPublishedAt = new Map<string, number>();
/** Lists with an edit that was sent and never confirmed. */
const uncertain = new Set<string>();
/** Per list, the edit in progress: the next one waits for it. */
const queues = new Map<string, Promise<unknown>>();

/**
 * Remember a copy of the list that something else read, such as the screen.
 * An edit builds on the newest copy known. Only a copy the member signed
 * counts: NDK checks just a sample of signatures.
 */
export function rememberOwnList(
  pubkey: string,
  list: OwnListId,
  event: NDKEvent | null | undefined
): void {
  if (!event?.sig || !isOwnListEvent(event, pubkey, list)) return;
  const raw = event.rawEvent() as NostrEvent;
  if (verifyEvent({ ...raw })) noteListSeen(pubkey, list.dTag, raw, list.kind);
}

/**
 * Make one change to `pubkey`'s list. Edits to one list run one at a time.
 * Resolves with the list as it is now and whether it was published; throws
 * OwnListError, or what `change` threw, when it wasn't saved.
 */
export function editOwnList(
  ndk: NDK,
  pubkey: string,
  list: OwnList,
  change: ListChange
): Promise<{ list: ListEvent | null; changed: boolean }> {
  const k = keyOf(pubkey, list);
  const run = (queues.get(k) ?? Promise.resolve()).then(() => doEdit(ndk, pubkey, list, change));
  const settled = run.catch(() => {});
  queues.set(k, settled);
  void settled.then(() => {
    if (queues.get(k) === settled) queues.delete(k);
  });
  return run;
}

async function doEdit(ndk: NDK, pubkey: string, list: OwnList, change: ListChange) {
  const unconfirmed = () => new OwnListError('unconfirmed', unconfirmedMessage(list.name));
  const signedIn = () => get(userPublickey) === pubkey;

  const k = keyOf(pubkey, list);
  // An account made in this browser session may save without enough answers.
  // It's still read, because the same list can be made in another app, and
  // once an edit wasn't confirmed the usual rule applies.
  const fresh = isFreshAccount(pubkey) && !uncertain.has(k);
  let answers: ListRelayAnswer[] = [];
  let ownWrite: string[] = [];
  let urls: string[];
  try {
    // Every relay is waited for: this publishes to all of them, and a slower
    // one can have a newer list. No answers at all when the member's write
    // relays aren't known.
    ({ answers, ownWrite, urls } = await readListFromRelays(pubkey, list, query));
    if (fresh && !urls.length) {
      const { ownAndAppRelayUrls } = await import('$lib/nip65Routing');
      urls = await ownAndAppRelayUrls(pubkey);
    }
  } catch (error) {
    console.warn('[ownListEdit] refused, list not read:', list.kind, error);
    throw unconfirmed();
  }
  const decision = decideSavedListBase({
    answers,
    ownWrite,
    local: newestList(...answers.map((a) => a.list)),
    seen: getListSeen(pubkey, list.dTag, list.kind),
    fresh
  });
  if (!decision.ok) {
    console.warn(
      '[ownListEdit] refused, read incomplete:',
      list.kind,
      answers.map((a) => `${a.url}:${a.ok ? 'answered' : 'silent'}`)
    );
    throw unconfirmed();
  }
  // Signed in as someone else while reading.
  if (!signedIn()) throw unconfirmed();
  const { base } = decision;
  noteListSeen(pubkey, list.dTag, base, list.kind);

  const next = await within(Promise.resolve(change(base)), CHANGE_TIMEOUT_MS);
  if (!next) return { list: base, changed: false };
  if (!signedIn()) throw unconfirmed();

  let signed: NostrEvent;
  try {
    signed = await signAs(pubkey, ndk.signer, {
      kind: list.kind,
      created_at: Math.max(
        Math.floor(Date.now() / 1000),
        (base?.created_at ?? 0) + 1,
        (lastPublishedAt.get(k) ?? 0) + 1
      ),
      tags: next.tags,
      content: next.content
    });
  } catch (error) {
    console.warn('[ownListEdit] not signed:', list.kind, error);
    throw new OwnListError('signer', "The change wasn't signed, so nothing was changed.");
  }
  if (!signedIn()) throw unconfirmed();

  // Exactly the relays that were read: another one could hold a copy that
  // this edit doesn't know about.
  const { relaySetForUrls } = await import('$lib/nip65Routing');
  const relaySet = await relaySetForUrls(ndk, urls).catch(() => undefined);
  if (!relaySet) {
    throw new OwnListError(
      'publish',
      `Couldn't update your ${list.name}, so nothing was changed. Please try again.`
    );
  }
  lastPublishedAt.set(k, signed.created_at);
  uncertain.add(k);
  try {
    await publishUntilAcked(new NDKEvent(ndk, signed), relaySet, LIST_PUBLISH_OK_TIMEOUT_MS);
  } catch (error) {
    // It went out and no relay confirmed it in time, but one may have it.
    console.warn('[ownListEdit] not acknowledged, reading it back:', list.kind, error);
    const read = await readListFromRelays(pubkey, list, query).catch(() => null);
    if (!read?.answers.some((a) => a.list?.id === signed.id)) {
      throw new OwnListError('uncertain', "Couldn't confirm the save. Refresh to check.");
    }
  }
  uncertain.delete(k);
  noteListSeen(pubkey, list.dTag, signed, list.kind);
  return { list: signed as ListEvent, changed: true };
}

/** `work`, or an error after `ms`: a signer that never answers must not hold the queue. */
function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new OwnListError(
              'signer',
              "Your signer didn't respond, so nothing was changed. Please try again."
            )
          ),
        ms
      );
    })
  ]).finally(() => clearTimeout(timer));
}
