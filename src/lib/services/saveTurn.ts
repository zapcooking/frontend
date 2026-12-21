/**
 * Lets one tab at a time do the last check and the send, for the pantry, each
 * grocery list and each week of the meal plan.
 *
 * Relays keep only the newest version. Two tabs that checked together, before
 * either's save had arrived, would each send theirs, and one tab's change would be
 * gone. So a tab takes a turn: it checks, sends, and tells the other tabs what a
 * relay took. The next one then finds that save even if relays are slow to return it.
 *
 * A turn is never held while a signer is asking, so nothing is unlocked during it.
 *
 * Without the Web Locks API, saves go as they come. Without `BroadcastChannel`, a
 * tab finds other tabs' saves on relays only.
 */
import { get } from 'svelte/store';
import { NDKEvent, type NostrEvent } from '@nostr-dev-kit/ndk';
import type NDK from '@nostr-dev-kit/ndk';
import { verifyEvent, type Event as SignedEvent } from 'nostr-tools';
import { parseCoordinate } from '$lib/coordinate';
import { userPublickey } from '$lib/nostr';
import { isNewerVersion, NO_VERSION } from '$lib/grocery/deleteStopped';
import { readOwnRecords, type OwnRecords } from './ownRecords';

const NAME = 'zapcooking-saves';
/** Then a tab goes on without its turn, so one that's stuck can't stop the others for good. */
const WAIT_MS = 30_000;
/** How long other tabs get to say what they saved last. */
const ANSWER_MS = 500;
/**
 * The longest a check may take during a turn: enough for a relay to connect and turn
 * out to be silent. With the send, which NDK gives 2.5 s, that's well under `WAIT_MS`.
 */
const CHECK_MS = 16_000;

type Message = { save: NostrEvent } | { ask: string; pubkey: string };

/** Nothing when this browser has none. Undefined: not opened yet. */
let tabs: BroadcastChannel | null | undefined;
/**
 * The newest save of each record that a relay took, or its deletion if that's later,
 * from this tab or another, by d-tag. Some relays apply a deletion and never return it.
 */
const taken = new Map<string, NostrEvent>();

const DELETION_KIND = 5;
const APP_DATA_KIND = 30078;
const isDeletion = (event: { kind?: number }) => event.kind === DELETION_KIND;
const dTagOf = (event: { tags: string[][] }) => event.tags.find((t) => t[0] === 'd')?.[1];
/** What an event is about: a deletion can name several records. */
function dTagsOf(event: NostrEvent): string[] {
  if (!isDeletion(event)) return [dTagOf(event) ?? ''].filter(Boolean);
  return event.tags.flatMap(([name, address]) => {
    const about = name === 'a' ? parseCoordinate(address) : null;
    const isOurs = about?.kind === APP_DATA_KIND && about.pubkey === event.pubkey;
    return isOurs && about.identifier ? [about.identifier] : [];
  });
}
/** A deletion has no id here, so that it goes before a save of the same date, as on relays. */
const versionOf = (event?: { kind?: number; created_at?: number; id?: string }) =>
  event ? { at: event.created_at ?? 0, id: isDeletion(event) ? '' : (event.id ?? '') } : NO_VERSION;

/**
 * `signed`: whether the signature is right. Only asked about a newer save: every tab
 * answers, so most of what arrives is already known.
 */
function remember(event: NostrEvent, signed: () => boolean = () => true): void {
  if (event.pubkey !== get(userPublickey)) return;
  const isNews = (dTag: string) => isNewerVersion(versionOf(event), versionOf(taken.get(dTag)));
  const news = dTagsOf(event).filter(isNews);
  if (news.length && signed()) for (const dTag of news) taken.set(dTag, event);
}

/** From another tab. */
function receive(event: NostrEvent): void {
  try {
    remember(event, () => verifyEvent(event as SignedEvent));
  } catch {
    // Not an event.
  }
}

function otherTabs(): BroadcastChannel | null {
  if (tabs !== undefined) return tabs;
  try {
    tabs = new BroadcastChannel(NAME);
  } catch {
    return (tabs = null);
  }
  const channel = tabs;
  channel.onmessage = ({ data }: MessageEvent<Message>) => {
    if ('save' in data) return receive(data.save);
    const save = data.pubkey === get(userPublickey) && taken.get(data.ask);
    if (save) channel.postMessage({ save } satisfies Message);
  };
  // Signed out, or switched account.
  userPublickey.subscribe(() => taken.clear());
  return tabs;
}

/** Resolves once other tabs have had time to answer. */
async function askTabs(pubkey: string, dTag: string): Promise<void> {
  const channel = otherTabs();
  if (!channel) return;
  channel.postMessage({ ask: dTag, pubkey } satisfies Message);
  await new Promise((resolve) => setTimeout(resolve, ANSWER_MS));
}

/** A relay took this save, or this deletion. For a save, call it before the turn ends. */
export function tellTabs(event: NDKEvent): void {
  const channel = otherTabs();
  // Signed out while it was sent.
  if (!channel || event.pubkey !== get(userPublickey)) return;
  const save = event.rawEvent() as NostrEvent;
  remember(save);
  channel.postMessage({ save } satisfies Message);
}

/**
 * Runs `work` when no other tab is saving this record. `asked` resolves once the other
 * tabs have said what they saved last: pass it to `readBeforeSave`.
 */
export async function inTurn<T>(
  pubkey: string,
  dTag: string,
  work: (asked: Promise<void>) => Promise<T>
): Promise<T> {
  const locks = globalThis.navigator?.locks;
  if (!locks) return work(Promise.resolve());
  let started = false;
  const start = () => {
    started = true;
    clearTimeout(timer);
    return work(askTabs(pubkey, dTag));
  };
  const tooLong = new AbortController();
  const timer = setTimeout(() => tooLong.abort(), WAIT_MS);
  try {
    return await locks.request(`${NAME}:${pubkey}:${dTag}`, { signal: tooLong.signal }, start);
  } catch (error) {
    if (started) throw error;
    return start();
  }
}

/**
 * The newest version of one record before it's saved, from relays and other tabs.
 * `asked`: it's this tab's turn, so there's a time limit.
 */
export async function readBeforeSave(
  ndk: NDK,
  pubkey: string,
  kind: number,
  dTag: string,
  { deletions, asked }: { deletions?: boolean; asked?: Promise<void> } = {}
): Promise<{ read: OwnRecords; event: NDKEvent | undefined }> {
  const reading = readOwnRecords(ndk, pubkey, kind, { dTags: [dTag], everyRelay: true, deletions });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLate = new Promise<OwnRecords>((resolve) => {
    const none = { events: [], complete: false, enough: false, silent: [], deletedAt: new Map() };
    if (asked) timer = setTimeout(() => resolve(none), CHECK_MS);
  });
  const read = await Promise.race([reading, tooLate]).finally(() => clearTimeout(timer));
  await asked;
  const event = read.events.find((e) => dTagOf(e) === dTag);
  const last = taken.get(dTag);
  if (!last || !isNewerVersion(versionOf(last), versionOf(event))) return { read, event };
  if (!isDeletion(last)) return { read, event: new NDKEvent(ndk, last) };
  const at = Math.max(last.created_at, read.deletedAt.get(dTag) ?? 0);
  return { read: { ...read, deletedAt: new Map(read.deletedAt).set(dTag, at) }, event };
}
