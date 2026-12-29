/**
 * Reads, combines and saves the encrypted record of cooking preferences and
 * favorites (kind 30078). What to take and what to save is decided in
 * `$lib/cookingSync/device`; this does the relays, the signer and the storage.
 * Format and rules: docs/cooking-sync-contract.md.
 *
 * Nothing calls this unless the cook's switch and the app's are both on. Nothing
 * from the record is logged.
 */
import { get } from 'svelte/store';
import { NDKEvent, NDKRelaySet } from '@nostr-dev-kit/ndk';
import { verifyEvent, type Event as SignedEvent } from 'nostr-tools';
import type { AskAgain } from '$lib/askAgain';
import { isUnapproved } from '$lib/askAgain';
import { CLIENT_TAG_IDENTIFIER } from '$lib/consts';
import { checkClock, MAX_AHEAD_SECONDS } from '$lib/cookingSync/clock';
import {
  answerHeld,
  forgetEverything,
  newId,
  noteChanges,
  openRecord,
  prepareTurnOn,
  replaceUnreadable,
  saveAccepted,
  stopEverywhere,
  turnOffHere,
  turnOn,
  turnOnReplacing,
  type Clock,
  type LocalItems,
  type Opened,
  type RecordRead,
  type Save,
  type SyncState,
  type TurnOn,
  type TurnOnChoices
} from '$lib/cookingSync/device';
import {
  COOKING_SYNC_D_TAG,
  COOKING_SYNC_KIND,
  emptyRecord,
  parseRecord,
  sameIds,
  serializeRecord,
  type CookingRecord
} from '$lib/cookingSync/record';
import {
  readSync,
  writeSync,
  type LastOpened,
  type StoredSync,
  type SyncStorage
} from '$lib/cookingSync/storage';
import { decrypt, detectEncryptionMethod, encrypt } from '$lib/encryptionService';
import { whenExtensionRestored, whenSignInRestored } from '$lib/extensionRestore';
import { ndk, ndkReady, userPublickey } from '$lib/nostr';
import { getOutboxRelays } from '$lib/relayListCache';
import { inTurn, readBeforeSave, tellTabs } from '$lib/services/saveTurn';
import { createSilentRelays } from '$lib/services/silentRelays';
import { signAs, type EventTemplate } from '$lib/signAs';

/** Where this device's own preferences and favorites are. Only for the signed-in account. */
export interface CookingItems {
  storage: () => SyncStorage | null;
  /** Null when they can't be read. That isn't the same as empty. */
  read: (pubkey: string) => LocalItems | null;
  /** False when they couldn't all be stored. */
  write: (pubkey: string, items: Pick<SyncState, 'fields' | 'favorites'>) => boolean;
  setAutoMemory: (pubkey: string, value: 'on' | 'off') => boolean;
  /** Everything the cook can forget on this device. */
  clear: (pubkey: string) => boolean;
}

export type SyncProblem =
  /** Too few relays answered. */
  | 'unreachable'
  /** The signer said no, or couldn't be reached. */
  | 'locked'
  /** The record can't be opened. */
  | 'unreadable'
  /** A newer version of the app made it. */
  | 'newer'
  /** This device's clock is ahead, or couldn't be checked. */
  | 'clock'
  | 'clockUnknown'
  /** The record itself is dated in the future: not this clock's fault (rule 22). */
  | 'recordAhead'
  /** Sent, and no relay took it. */
  | 'notSaved'
  /** This browser won't store it. */
  | 'storage'
  /** Signed out, switched account, or an account that can't sign. */
  | 'account'
  /** It kept changing somewhere else. */
  | 'busy';

export interface SyncResult {
  /** What this device has is in the record. */
  synced: boolean;
  problem?: SyncProblem;
  mode: SyncState['mode'] | 'never';
  forgotten: boolean;
  stopped: boolean;
  full: boolean;
  ask: string[];
  leftOut: string[];
}

const silentRelays = createSilentRelays();
userPublickey.subscribe(() => silentRelays.clear());

class Stop extends Error {
  constructor(readonly why: SyncProblem) {
    super(why);
  }
}

/** For the cook to find their phone and approve. Signing gets the same, in signAs(). */
const ANSWER_MS = 60_000;
/** An extension's question can stay open for good, and other syncs wait for this one. */
function answered<T>(asking: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const tooLong = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('no answer')), ANSWER_MS);
  });
  return Promise.race([asking, tooLong]).finally(() => clearTimeout(timer));
}

const signedIn = (pubkey: string): boolean => get(userPublickey) === pubkey;
function checkAccount(pubkey: string): void {
  if (!pubkey || !signedIn(pubkey) || !get(ndk)?.signer) throw new Stop('account');
}

function load(items: CookingItems, pubkey: string): StoredSync | null {
  const found = readSync(items.storage(), pubkey);
  if (found.status === 'failed') throw new Stop('storage');
  return found.status === 'ok' ? found.stored : null;
}
function store(items: CookingItems, pubkey: string, stored: StoredSync): void {
  if (!writeSync(items.storage(), pubkey, stored)) throw new Stop('storage');
}
function local(items: CookingItems, pubkey: string): LocalItems {
  const found = items.read(pubkey);
  if (!found) throw new Stop('storage');
  return found;
}

/**
 * This device first, then what it remembers of it. The other way round, a value
 * that couldn't be stored would look like one the cook had removed.
 */
function keep(items: CookingItems, pubkey: string, opened: Opened, last: LastOpened | null): void {
  if (opened.forgotten && !items.clear(pubkey)) throw new Stop('storage');
  if (opened.items) {
    const auto = opened.state.autoMemory?.value;
    const kept = items.write(pubkey, opened.items) && (!auto || items.setAutoMemory(pubkey, auto));
    if (!kept) throw new Stop('storage');
  }
  store(items, pubkey, { state: opened.state, last: forgetText(opened.state, last) });
}

/**
 * Once its items don't count here, only the lists of an opened record are kept: after a
 * forget or a stop, and whenever sync is off. Otherwise what the cook forgot could still
 * be read in this browser. A newer app's record stays marked as one.
 */
function forgetText(state: SyncState, last: LastOpened | null): LastOpened | null {
  if (!last?.text || last.listsOnly) return last;
  const parsed = parseRecord(last.text, last.createdAt);
  if (parsed.status === 'unreadable') return { ...last, text: null };
  const { forgets, stops, markersSince, autoMemory } = parsed.record;
  const counts = sameIds(forgets, state.forgets) && sameIds(stops, state.stops);
  if (state.mode === 'on' && counts) return last;
  const bare: CookingRecord = { ...emptyRecord(), forgets, stops, markersSince, autoMemory };
  const { schemaVersion } = JSON.parse(last.text);
  const text = JSON.stringify({ ...JSON.parse(serializeRecord(bare)), schemaVersion });
  return { ...last, text, listsOnly: true };
}

// ── Reading ─────────────────────────────────────────────────────

interface Found {
  read: RecordRead;
  last: LastOpened | null;
  id: string;
  problem?: SyncProblem;
}

/** The newest version on relays, before anything is unlocked. */
async function look(
  pubkey: string,
  { tapped, ids, asked }: { tapped: boolean; ids: boolean; asked?: Promise<void> }
): Promise<NDKEvent | null> {
  await ndkReady;
  const { read, event } = await readBeforeSave(
    get(ndk),
    pubkey,
    COOKING_SYNC_KIND,
    COOKING_SYNC_D_TAG,
    { asked }
  );
  checkAccount(pubkey);
  // A forget or a stop doesn't wait for a relay that never answers: whatever that one
  // holds, the lists are only added to.
  const goOn = silentRelays.goOn(read, tapped) || (ids && read.enough);
  if (!goOn) throw new Stop('unreachable');
  if (!event) return null;
  const raw = event.rawEvent() as SignedEvent;
  let valid = false;
  try {
    // A copy, so that an earlier answer kept on the object doesn't count.
    valid = raw.pubkey === pubkey && verifyEvent({ ...raw, tags: raw.tags.map((t) => [...t]) });
  } catch {
    // Not an event.
  }
  if (!valid) throw new Stop('unreachable');
  return event;
}

/** Unlocks it, unless it's the one opened last time. `whole`: its items are needed, not just the lists. */
async function open(
  event: NDKEvent | null,
  pubkey: string,
  last: LastOpened | null,
  { again, whole = false }: { again?: AskAgain; whole?: boolean } = {}
): Promise<Found> {
  if (!event) return { read: { status: 'none' }, last: null, id: '' };
  const [id, createdAt] = [event.id, event.created_at ?? 0];
  const unreadable: RecordRead = { status: 'unreadable', createdAt };
  if (last?.id === id && last.text === null && !again) {
    return { read: unreadable, last, id, problem: last.locked ? 'locked' : 'unreadable' };
  }
  const enough = last?.id === id && !(whole && last.listsOnly);
  let text = enough ? last.text : null;
  let listsOnly = enough && last.listsOnly;
  if (text === null) {
    listsOnly = undefined;
    try {
      await whenExtensionRestored();
      checkAccount(pubkey);
      const method = detectEncryptionMethod(event.content);
      // Never ours, and a remote signer that's away would keep us waiting for good.
      text =
        method === 'nip44' ? await answered(decrypt(pubkey, event.content, method, { again })) : '';
    } catch (error) {
      if (error instanceof Stop) throw error;
      checkAccount(pubkey);
      // A signer that's away may answer next time. One that said no isn't asked again by itself.
      const refused = isUnapproved(error);
      const kept: LastOpened | null = refused ? { id, createdAt, text: null, locked: true } : last;
      return { read: unreadable, last: kept, id, problem: 'locked' };
    }
    checkAccount(pubkey);
  }
  const parsed = parseRecord(text, createdAt);
  if (parsed.status === 'unreadable') {
    return {
      read: unreadable,
      last: { id, createdAt, text: null },
      id,
      problem: 'unreadable'
    };
  }
  return {
    read: { status: parsed.status, createdAt, record: parsed.record },
    last: { id, createdAt, text, ...(listsOnly ? { listsOnly } : {}) },
    id,
    problem: parsed.status === 'newer' ? 'newer' : undefined
  };
}

// ── Saving ──────────────────────────────────────────────────────

/** This account or not at all, and never without an end: other syncs wait for this one. */
async function signEvent(template: EventTemplate, pubkey: string): Promise<NDKEvent> {
  checkAccount(pubkey);
  const event = await signAs(pubkey, get(ndk).signer, template).catch((error) => {
    throw /another account/.test(String(error)) ? new Stop('account') : error;
  });
  checkAccount(pubkey);
  return new NDKEvent(get(ndk), event);
}

async function sign(save: Save, pubkey: string): Promise<{ event: NDKEvent; text: string }> {
  checkAccount(pubkey);
  const text = serializeRecord(save.record);
  const only = { onlyNip44: true, remoteMs: ANSWER_MS };
  const { ciphertext, method } = await answered(encrypt(pubkey, text, 'nip44', only));
  if (method !== 'nip44') throw new Stop('locked');
  const template = {
    kind: COOKING_SYNC_KIND,
    content: ciphertext,
    // Nothing else: no recipe address may be readable on a relay.
    tags: [
      ['d', COOKING_SYNC_D_TAG],
      ['client', CLIENT_TAG_IDENTIFIER]
    ],
    created_at: save.createdAt
  };
  return { event: await signEvent(template, pubkey), text };
}

/** Throws when no relay takes it. One is enough: some only take paying members' records. */
async function publish(event: NDKEvent, pubkey: string): Promise<void> {
  const relays = await getOutboxRelays(pubkey);
  checkAccount(pubkey);
  if (relays.length) await event.publish(NDKRelaySet.fromRelayUrls(relays, get(ndk)));
  else await event.publish();
}

/**
 * Asks relays to delete the version that was replaced. By id, never by address:
 * that would delete the lists too (rule 9). Best effort.
 */
async function deleteOld(id: string, pubkey: string): Promise<void> {
  try {
    const tags = [
      ['e', id],
      ['k', String(COOKING_SYNC_KIND)]
    ];
    const created_at = Math.floor(Date.now() / 1000);
    await publish(await signEvent({ kind: 5, content: '', tags, created_at }, pubkey), pubkey);
  } catch {
    // The record that replaced it holds nothing of it.
  }
}

type Sent = 'sent' | 'changed';

/** Checks once more and sends, while no other tab does. */
function send(
  items: CookingItems,
  pubkey: string,
  save: Save,
  signed: { event: NDKEvent; text: string },
  replaces: string,
  options: { tapped: boolean; ids: boolean },
  clock: Clock
): Promise<Sent> {
  return inTurn(pubkey, COOKING_SYNC_D_TAG, async (asked): Promise<Sent> => {
    const event = await look(pubkey, { ...options, asked });
    if ((event?.id ?? '') !== replaces) return 'changed';
    // The cook forgot or stopped something while the signer was asking.
    const now = load(items, pubkey)?.state;
    const { forgets, stops } = save.record;
    if (!now || !sameIds(now.forgets, forgets) || !sameIds(now.stops, stops)) return 'changed';
    if (!save.idsOnly && now.mode !== 'on') return 'changed';
    try {
      await publish(signed.event, pubkey);
    } catch (error) {
      if (error instanceof Stop) throw error;
      const ahead = clock.known && save.createdAt > clock.now + MAX_AHEAD_SECONDS;
      throw new Stop(ahead ? 'recordAhead' : 'notSaved');
    }
    tellTabs(signed.event);
    checkAccount(pubkey);
    const stored = load(items, pubkey);
    if (stored) {
      const { id } = signed.event;
      const state = saveAccepted(stored.state, save);
      // The cook may have forgotten everything while it was on its way.
      const last = forgetText(state, { id, createdAt: save.createdAt, text: signed.text });
      store(items, pubkey, { state, last });
    }
    return 'sent';
  });
}

// ── One at a time ───────────────────────────────────────────────

let running: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const result = running.then(work, work);
  running = result.catch(() => {});
  return result;
}

const nothing = (mode: SyncResult['mode']): SyncResult => ({
  synced: false,
  mode,
  forgotten: false,
  stopped: false,
  full: false,
  ask: [],
  leftOut: []
});

/** Someone else saved first: take that in, and try again. */
const TRIES = 4;

/**
 * Takes in what other devices saved, and saves what this one has. Runs when the
 * app opens and after a change. `again`: the cook tapped Try again.
 */
export const syncCooking = (
  items: CookingItems,
  pubkey: string,
  { again }: { again?: AskAgain } = {}
): Promise<SyncResult> => oneAtATime(() => run(items, pubkey, again));

async function run(items: CookingItems, pubkey: string, again?: AskAgain): Promise<SyncResult> {
  const result = nothing('never');
  try {
    // The account is known from the first moment of a page load, its signer only later.
    await whenSignInRestored();
    checkAccount(pubkey);
    // Never turned on here: nothing is read, and nothing is sent.
    if (!load(items, pubkey)) return result;
    result.mode = load(items, pubkey)!.state.mode;
    noteNow(items, pubkey);
    for (let i = 0; i < TRIES; i++) {
      const clock = await checkClock();
      const ids = load(items, pubkey)!.state.unsentIds.length > 0;
      const event = await look(pubkey, { tapped: !!again, ids });
      const found = await open(event, pubkey, load(items, pubkey)!.last, {
        again: i ? undefined : again
      });
      const opened = take(items, pubkey, found, clock);
      report(result, opened);
      result.problem = opened.waiting ? clockProblem(clock) : found.problem;
      if (!opened.save) {
        result.synced = !result.problem && opened.state.mode === 'on' && !opened.ask.length;
        return result;
      }
      const signed = await signOrStop(opened.save, pubkey);
      const options = { tapped: !!again, ids };
      if (
        (await send(items, pubkey, opened.save, signed, found.id, options, clock)) === 'changed'
      ) {
        continue;
      }
      if (ids && found.id) await deleteOld(found.id, pubkey);
      result.synced = !result.problem && opened.state.mode === 'on' && !opened.ask.length;
      // The lists went first. This device's own items follow.
      if (opened.save.idsOnly && opened.state.mode === 'on' && clock.right) continue;
      return result;
    }
    result.synced = false;
    result.problem = 'busy';
  } catch (error) {
    result.synced = false;
    result.problem = error instanceof Stop ? error.why : 'unreachable';
  }
  return result;
}

const clockProblem = (clock: Clock): SyncProblem => (clock.known ? 'clock' : 'clockUnknown');

async function signOrStop(save: Save, pubkey: string) {
  try {
    return await sign(save, pubkey);
  } catch (error) {
    if (error instanceof Stop) throw error;
    checkAccount(pubkey);
    throw new Stop('locked');
  }
}

function report(result: SyncResult, opened: Opened): void {
  result.mode = opened.state.mode;
  result.forgotten ||= opened.forgotten;
  result.stopped ||= opened.stopped;
  result.full ||= opened.full;
  result.ask = opened.ask;
  result.leftOut = opened.leftOut;
}

/** All at once, with what's stored now: another tab may have changed it while this one waited. */
function take(items: CookingItems, pubkey: string, found: Found, clock: Clock): Opened {
  checkAccount(pubkey);
  const { state } = load(items, pubkey)!;
  const now = Math.floor(Date.now() / 1000);
  const noted = noteChanges(state, local(items, pubkey), now);
  const opened = openRecord(noted, found.read, clock, newId);
  keep(items, pubkey, opened, found.last);
  return opened;
}

/** Dates what the cook changed, when it changes. Call it after every change. */
export function noteNow(items: CookingItems, pubkey: string): void {
  if (!signedIn(pubkey)) return;
  const stored = load(items, pubkey);
  if (!stored || stored.state.mode !== 'on') return;
  const state = noteChanges(stored.state, local(items, pubkey), Math.floor(Date.now() / 1000));
  if (state !== stored.state) store(items, pubkey, { ...stored, state });
}

// ── What the cook can do ────────────────────────────────────────

/**
 * Clears this device only, while sync is off here. Nothing is sent, and the synced copy
 * stays. False, and nothing changes, when sync is on: clearing would reach the others.
 */
export function forgetCookingHere(items: CookingItems, pubkey: string): boolean {
  if (!signedIn(pubkey)) return false;
  try {
    const stored = load(items, pubkey);
    if (stored?.state.mode === 'on') return false;
    if (!items.clear(pubkey)) return false;
    if (stored) store(items, pubkey, { ...stored, last: forgetText(stored.state, stored.last) });
    return true;
  } catch {
    return false;
  }
}

/**
 * Clears this device now, and the others when they next open. The id is stored
 * at once, so it goes out later if it can't now. False: this device wasn't cleared.
 */
export function forgetCooking(items: CookingItems, pubkey: string): boolean {
  if (!signedIn(pubkey)) return false;
  // This device first: if the rest fails, what's gone here is at least gone here.
  const cleared = items.clear(pubkey);
  try {
    const stored = load(items, pubkey);
    if (stored && cleared) {
      const state = forgetEverything(stored.state, newId());
      store(items, pubkey, { state, last: forgetText(state, stored.last) });
    }
    return cleared;
  } catch {
    return false;
  }
}

/** Every device keeps what it has and stops syncing. Send it with `syncCooking`. */
export function stopCookingEverywhere(items: CookingItems, pubkey: string): boolean {
  return change(items, pubkey, (state) => stopEverywhere(state, newId()));
}

export const stopCookingHere = (items: CookingItems, pubkey: string): boolean =>
  change(items, pubkey, turnOffHere);

function change(
  items: CookingItems,
  pubkey: string,
  how: (state: SyncState) => SyncState
): boolean {
  if (!signedIn(pubkey)) return false;
  try {
    const stored = load(items, pubkey);
    if (!stored) return false;
    const state = how(stored.state);
    store(items, pubkey, { state, last: forgetText(state, stored.last) });
    return true;
  } catch {
    return false;
  }
}

/**
 * The answer to `ask`. Those left out are removed here too. False, and nothing changes,
 * when sync is no longer on: it may have stopped while the question was open.
 */
export function answerFavorites(
  items: CookingItems,
  pubkey: string,
  leaveOut: readonly string[]
): boolean {
  if (!signedIn(pubkey)) return false;
  try {
    const stored = load(items, pubkey);
    if (stored?.state.mode !== 'on') return false;
    const now = Math.floor(Date.now() / 1000);
    // Whatever else the cook changed here isn't written over.
    const noted = noteChanges(stored.state, local(items, pubkey), now);
    const state = answerHeld(noted, leaveOut, now);
    if (!items.write(pubkey, state)) return false;
    store(items, pubkey, { ...stored, state });
    return true;
  } catch {
    return false;
  }
}

export type TurnOnStart =
  | { status: 'ready'; found: Found; plan: Extract<TurnOn, { status: 'ready' }>; clock: Clock }
  /** The record was unlocked and makes no sense. `items`: what would replace it. */
  | { status: 'replace'; found: Found; items: LocalItems }
  | { status: 'stopped'; problem: SyncProblem };

const WHY = { old: 'unreachable', newer: 'newer', unreadable: 'unreadable' } as const;

/** What turning sync on would do, for the cook to look at. Sends nothing. */
export const startTurnOn = (
  items: CookingItems,
  pubkey: string,
  again?: AskAgain
): Promise<TurnOnStart> => prepare(items, pubkey, null, again);

/** `opened`: what the cook looked at, so that the signer isn't asked again to confirm. */
const prepare = (
  items: CookingItems,
  pubkey: string,
  opened: LastOpened | null,
  again?: AskAgain
): Promise<TurnOnStart> =>
  oneAtATime(async (): Promise<TurnOnStart> => {
    try {
      await whenSignInRestored();
      checkAccount(pubkey);
      const clock = await checkClock();
      const event = await look(pubkey, { tapped: !!again, ids: false });
      const stored = load(items, pubkey);
      const last = opened?.id === event?.id ? opened : (stored?.last ?? null);
      const found = await open(event, pubkey, last, { again, whole: true });
      if (found.problem === 'locked') return { status: 'stopped', problem: 'locked' };
      const fresh = load(items, pubkey);
      const plan = prepareTurnOn(
        fresh?.state ?? null,
        found.read,
        local(items, pubkey),
        clock,
        newId
      );
      if (plan.status === 'notNow' && plan.why === 'unreadable' && fresh?.state.mode !== 'on') {
        return { status: 'replace', found, items: local(items, pubkey) };
      }
      if (plan.status === 'notNow') {
        const problem = plan.why === 'clock' ? clockProblem(clock) : WHY[plan.why];
        return { status: 'stopped', problem };
      }
      return { status: 'ready', found, plan, clock };
    } catch (error) {
      return { status: 'stopped', problem: error instanceof Stop ? error.why : 'unreachable' };
    }
  });

export type Confirmed =
  | { status: 'changed' }
  | { status: 'stopped'; problem: SyncProblem }
  | { status: 'on'; result: SyncResult };

/**
 * The cook looked and confirmed. `changed`: something is different by now, here
 * or in the record, so they have to look again. `on`: it's on, even if the save
 * hasn't gone out yet.
 */
export async function confirmTurnOn(
  items: CookingItems,
  pubkey: string,
  started: Extract<TurnOnStart, { status: 'ready' }>,
  choices: TurnOnChoices
): Promise<Confirmed> {
  const next = await prepare(items, pubkey, started.found.last);
  if (next.status === 'stopped') return next;
  if (next.status === 'replace') return { status: 'changed' };
  const seen = ({ found, plan }: typeof started) =>
    JSON.stringify([found.id, plan.preview, plan.forgotten]);
  if (seen(next) !== seen(started)) return { status: 'changed' };
  try {
    checkAccount(pubkey);
    const { plan, found, clock } = next;
    const opened = turnOn(plan, found.read, local(items, pubkey), choices, clock, newId);
    keep(items, pubkey, { ...opened, forgotten: plan.forgotten }, found.last);
  } catch (error) {
    return { status: 'stopped', problem: error instanceof Stop ? error.why : 'storage' };
  }
  return { status: 'on', result: await syncCooking(items, pubkey) };
}

function modeNow(items: CookingItems, pubkey: string): SyncResult['mode'] {
  const found = readSync(items.storage(), pubkey);
  return found.status === 'ok' ? found.stored.state.mode : 'never';
}

/** Rule 27, when the record can't be opened. Other devices keep theirs, and ask. */
export const replaceCookingRecord = (items: CookingItems, pubkey: string): Promise<SyncResult> =>
  oneAtATime(async () => {
    const done = await replace(items, pubkey, null);
    if (done.status === 'on') return done.result;
    // Something else is there by now: take that in instead.
    if (done.status === 'changed') return run(items, pubkey);
    return { ...nothing(modeNow(items, pubkey)), problem: done.problem };
  });

/**
 * The same where sync is off, after the cook was asked: it turns sync on here. `changed`:
 * another version is there by now, or something changed here, so they have to look again.
 */
export const confirmReplace = (
  items: CookingItems,
  pubkey: string,
  started: Extract<TurnOnStart, { status: 'replace' }>
): Promise<Confirmed> => oneAtATime(() => replace(items, pubkey, started.found));

/** Nothing is stored or changed here until a relay has it. `lookedAt`: null when sync is on. */
async function replace(
  items: CookingItems,
  pubkey: string,
  lookedAt: Found | null
): Promise<Confirmed> {
  try {
    checkAccount(pubkey);
    const clock = await checkClock();
    const event = await look(pubkey, { tapped: true, ids: false });
    if (!event || (lookedAt && event.id !== lookedAt.id)) return { status: 'changed' };
    const found = lookedAt ?? (await open(event, pubkey, load(items, pubkey)?.last ?? null));
    if (found.problem === 'locked') throw new Stop('locked');
    if (found.read.status !== 'unreadable') return { status: 'changed' };
    if (!clock.right) throw new Stop(clockProblem(clock));

    // Loaded after the signer: the cook may have forgotten or changed something meanwhile.
    checkAccount(pubkey);
    noteNow(items, pubkey);
    const here = () => JSON.stringify([load(items, pubkey)?.state ?? null, local(items, pubkey)]);
    const before = here();
    const prev = load(items, pubkey)?.state ?? null;
    if ((prev?.mode === 'on') === !!lookedAt) return { status: 'changed' };
    const replaced =
      prev?.mode === 'on'
        ? replaceUnreadable(prev, found.read, clock, newId())
        : turnOnReplacing(prev, found.read, local(items, pubkey), clock, newId());
    if (!replaced) throw new Stop('busy');
    const signed = await signOrStop(replaced.save, pubkey);

    return await inTurn(pubkey, COOKING_SYNC_D_TAG, async (asked): Promise<Confirmed> => {
      const latest = await look(pubkey, { tapped: true, ids: false, asked });
      if (latest?.id !== found.id || here() !== before) return { status: 'changed' };
      try {
        await publish(signed.event, pubkey);
      } catch (error) {
        if (error instanceof Stop) throw error;
        throw new Stop(
          replaced.save.createdAt > clock.now + MAX_AHEAD_SECONDS ? 'recordAhead' : 'notSaved'
        );
      }
      tellTabs(signed.event);
      checkAccount(pubkey);
      let state = saveAccepted(replaced.state, replaced.save);
      // Forgotten or stopped while it was on its way: that still has to go out.
      const now = load(items, pubkey)?.state;
      for (const id of now?.forgets ?? []) {
        if (!state.forgets.includes(id)) state = forgetEverything(state, id);
      }
      for (const id of now?.stops ?? []) {
        if (!state.stops.includes(id)) state = stopEverywhere(state, id);
      }
      if (prev?.mode === 'on' && now?.mode === 'off') state = turnOffHere(state);
      const auto = state.autoMemory?.value;
      if (auto && !items.setAutoMemory(pubkey, auto)) throw new Stop('storage');
      const { id } = signed.event;
      const { createdAt } = replaced.save;
      store(items, pubkey, {
        state,
        last: forgetText(state, { id, createdAt, text: signed.text })
      });
      const result = { ...nothing(state.mode), leftOut: replaced.leftOut };
      return { status: 'on', result: { ...result, synced: state.mode === 'on' } };
    });
  } catch (error) {
    return { status: 'stopped', problem: error instanceof Stop ? error.why : 'unreachable' };
  }
}
