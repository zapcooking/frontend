/**
 * Pantry Store
 *
 * Reactive state over pantryService, mirroring groceryStore / plannerStore:
 * optimistic local mutations, a single debounced save, and a
 * userPublickey-watcher logout clear.
 *
 * Pantry is one list per user, saved as ONE record: every save replaces all of
 * it. So nothing can be edited or saved until this account's pantry has loaded,
 * or relays have confirmed there isn't one. And every save first looks for a
 * newer pantry, saved somewhere else: the cook's changes go on top of it, or
 * stay here as not saved. Until a relay has them, they're also kept in this
 * browser, encrypted.
 *
 * schemaVersion > 1 is read-only.
 */

import { NDKEvent, type NostrEvent } from '@nostr-dev-kit/ndk';
import { writable, derived, get } from 'svelte/store';
import { browser } from '$app/environment';
import { ndk, userPublickey } from '$lib/nostr';
import { isOutOfDate } from '$lib/otherTabAccount';
import {
  fetchPantry,
  publishPantry,
  signPantry,
  signerAsks,
  type PantryFetchResult
} from '$lib/services/pantryService';
import { inTurn, tellTabs } from '$lib/services/saveTurn';
import { createSilentRelays } from '$lib/services/silentRelays';
import { createLeaveWarning } from './leaveWarning';
import {
  createPutBack,
  createResends,
  createSaveStatus,
  isSignedIn,
  SIGNED_KEPT_MS,
  watchPage,
  whenSessionRestored
} from './unsentChanges';
import { askAgain, type AskAgain } from '$lib/askAgain';
import {
  isNewerVersion as isNewer,
  NO_VERSION as NONE,
  type ListVersion as Version
} from '$lib/grocery/deleteStopped';
import { createKeptTab, readKept, type Copy, type KeptTab } from '$lib/keptChanges';
import {
  baseFor,
  combinePantries,
  samePantry,
  onlyChangesSince,
  sentSave
} from '$lib/pantry/combine';
import { PANTRY, parseKeptPantry, type KeptPantry, type SentPantry } from '$lib/pantry/keptPantry';
import { normalizeIngredientName, parseQuantityInput } from '$lib/pantry/normalization';
import {
  createEmptyPantry,
  generatePantryItemId,
  PANTRY_D_TAG,
  nowUnixSeconds,
  type Pantry,
  type PantryItem
} from '$lib/pantry/schema';

/** Why the cook's changes stay here, unsaved. */
export type NotSaved =
  /** A newer pantry couldn't be unlocked. */
  | 'locked'
  /** Too few relays answered, or none took the save. */
  | 'unconfirmed'
  /** A newer app changed the pantry: these changes can't go on top of it. */
  | 'newer-app'
  /** The signer refused, or couldn't be reached. */
  | 'refused'
  /** It changed somewhere else twice while this was saving. */
  | 'changed';

export interface PantryStoreState {
  pantry: Pantry;
  loading: boolean;
  /** This account's pantry has loaded, or relays confirmed there isn't one. */
  initialized: boolean;
  /** The last load got no answer. A pantry already on screen stays there. */
  loadFailed: boolean;
  error: string | null;
  saving: boolean;
  lastSaved: number | null;
  readOnly: boolean;
  decryptFailed: boolean;
  /** There are changes that no finished save included. */
  unsaved: boolean;
  notSaved: NotSaved | null;
  /** The pantry changed during the save, so the signer is asking about it again. */
  signingAgain: boolean;
  /** Names of items removed here that the last save kept: they were changed somewhere else. */
  kept: string[];
}

const SAVE_DEBOUNCE_MS = 2000;

const initialState = (): PantryStoreState => ({
  pantry: createEmptyPantry(),
  loading: false,
  initialized: false,
  loadFailed: false,
  error: null,
  saving: false,
  lastSaved: null,
  readOnly: false,
  decryptFailed: false,
  unsaved: false,
  notSaved: null,
  signingAgain: false,
  kept: []
});

type EventRef = { created_at?: number; id: string };
const versionOf = (event: EventRef): Version => ({ at: event.created_at ?? 0, id: event.id });
/** What relays have now, or what this tab had loaded. */
type Newest =
  | { status: 'same' | 'empty' | 'unavailable' }
  | { status: 'ok'; pantry: Pantry; readOnly: boolean; event: EventRef }
  | { status: 'decrypt-failed'; event: EventRef };

const isReady = (s: PantryStoreState) => s.initialized && !s.readOnly && !s.decryptFailed;
/** Once a newer app has changed it, nothing new edited here could be saved. */
const isEditable = (s: PantryStoreState) => isReady(s) && s.notSaved !== 'newer-app';

function createPantryStore() {
  const { subscribe, set, update } = writable<PantryStoreState>(initialState());

  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let saving: Promise<void> | null = null;
  let loading: Promise<void> | null = null;
  let pubkeyUnsubscribe: (() => void) | null = null;
  let lastPubkey: string | null | undefined = undefined;

  /** Whose pantry this is. Null until one loads. */
  let owner: string | null = null;
  /** The version the pantry here is built on, and what it held. */
  let version = NONE;
  let base: Pantry | null = null;
  /**
   * The last version in here that isn't a save from here. A save that replaced a later
   * one on relays doesn't have that one's changes (`isMissed`).
   */
  let origin: { version: Version; pantry: Pantry | null } = { version: NONE, pantry: null };
  /** A newer version the changes here can't go on top of. `loaded`: from a newer app, for `useNewer`. */
  let held: Version & { loaded?: Pantry } = NONE;
  /** A version a load found that's missing here: newer, or replaced by a save from here. */
  let foundMeanwhile: Newest | null = null;
  /** A load found this account's pantry, or that there isn't one. Kept changes alone don't count. */
  let everLoaded = false;
  const silentRelays = createSilentRelays();
  /** Saves sent this session. One can reach a relay even when it looked like it failed. */
  let sent: readonly SentPantry[] = [];
  /** The ones of those that no relay confirmed. */
  let unconfirmed: readonly SentPantry[] = [];
  /** The last save signed. Sent again while the pantry stays the same, so the signer isn't asked again. */
  let signed: { event: NDKEvent; pantry: Pantry; at: number } | null = null;
  /** Removed here, but back until the cook removes them again: the save says so once it's done. */
  let stayed = new Set<string>();
  let edits = 0;
  let savedEdits = 0;
  /** Goes up when the store is cleared, so work for the last account is dropped. */
  let generation = 0;

  const hasUnsavedEdit = () => edits > savedEdits;

  const saveStatus = createSaveStatus();
  const resends = createResends(() => saveEdits());
  /** The cook asked to save again, so it's saving until that's done. */
  let retrying = false;

  /** This account's unsaved changes, as kept in this browser by this tab. */
  let kept: KeptTab<KeptPantry> | null = null;
  /** What was last kept, so nothing is written twice. */
  let lastKept: unknown[] | null = null;
  /** More kept changes while there still are unsaved ones here. Each waits its turn. */
  let keptWaiting: Copy<KeptPantry>[] = [];
  /**
   * Changes of another open tab, being saved from here because the cook is signing
   * out. They stay that tab's: its copy is only deleted once a relay has them, and
   * they leave this one again if they can't be saved.
   */
  let borrowed: Copy<KeptPantry> | null = null;
  const fromOpenTab = new WeakSet<Copy<KeptPantry>>();

  const keptHere = () =>
    (kept ??= createKeptTab(
      get(userPublickey),
      'pantry',
      parseKeptPantry,
      () => void deletedElsewhere()
    ));
  const puttingBack = createPutBack(keptHere, putBack);

  // The save may finish while the browser is asking, but it can't be counted on:
  // a signer may need to approve it.
  const leaveWarning = createLeaveWarning(hasUnsavedEdit, () => void flushPendingSave());

  /**
   * Keep the pantry in this browser as it is now while it's unsaved, and delete that
   * copy once a relay has it. Cheap to call: it only writes what changed.
   */
  function keepUnsaved(): void {
    if (!get(userPublickey)) return;
    if (!hasUnsavedEdit()) {
      if (borrowed) {
        const copy = borrowed;
        borrowed = null;
        keptHere().nowHere(PANTRY, copy);
        keptHere().keep(PANTRY, null);
      }
      if (lastKept) kept?.keep(PANTRY, null);
      lastKept = null;
      return;
    }
    const { pantry } = get({ subscribe });
    const [start, have, tries] = [base, version, unconfirmed];
    const ready = signed?.pantry === pantry ? signed : null;
    const now = [pantry, start, have, tries, ready];
    if (lastKept?.every((part, i) => part === now[i])) return;
    // What's borrowed is already kept, by its own tab. Only edits made here are kept too.
    const own = borrowed && onlyChangesSince(borrowed.value.pantry, pantry, start);
    if (own && !own.changed) return;
    lastKept = now;
    if (own) {
      const part = { pantry: own.pantry, base: start, have, sent: [], signed: null };
      keptHere().keep(PANTRY, () => part);
      return;
    }
    keptHere().keep(PANTRY, () => ({
      ...{ pantry, base: start, have, sent: tries },
      signed: ready && { event: ready.event.rawEvent() as NostrEvent, at: ready.at }
    }));
  }

  /** Call when the changes may have been made, sent, saved or not saved. */
  function noteUnsaved(justSaved = false): void {
    const unsaved = hasUnsavedEdit();
    if (unsaved !== get({ subscribe }).unsaved) update((s) => ({ ...s, unsaved }));
    leaveWarning.update();
    keepUnsaved();
    const hasFailed = () => !!get({ subscribe }).notSaved && !retrying;
    saveStatus.show(unsaved ? [PANTRY] : [], hasFailed, justSaved ? PANTRY : null);
  }

  function notSaved(why: NotSaved): false {
    update((s) => ({ ...s, notSaved: why }));
    noteUnsaved();
    if (why === 'unconfirmed') resends.later(PANTRY);
    return false;
  }

  function putBack(copy: Copy<KeptPantry>): void {
    if (hasUnsavedEdit() || saving) {
      keptWaiting.push(copy);
      return;
    }
    const here = get({ subscribe });
    const loaded = version;
    const isBorrowed = fromOpenTab.has(copy);
    const { value } = copy;

    owner = get(userPublickey);
    ({ base, have: version, sent } = value);
    startAgain();
    unconfirmed = sent;
    signed = value.signed && {
      ...{ event: new NDKEvent(get(ndk), value.signed.event), at: value.signed.at },
      pantry: value.pantry
    };
    edits += 1;
    update((s) => ({
      ...s,
      pantry: value.pantry,
      initialized: true,
      error: null,
      readOnly: false,
      decryptFailed: false
    }));
    if (isBorrowed) {
      borrowed = copy;
      keptHere().borrow(copy);
    } else keptHere().nowHere(PANTRY, copy);
    noteUnsaved();

    // This tab already has a newer version: the changes go on top of it.
    if (isNewer(loaded, version)) {
      const { pantry, readOnly } = here;
      const event = { created_at: loaded.at, id: loaded.id };
      if (!takeNewest({ status: 'ok', pantry, readOnly, event })) return;
      if (!hasUnsavedEdit()) return finished();
    }
    void saveEdits();
  }

  /** The pantry is saved, so the next kept changes can be put back. */
  function putBackNext(): void {
    if (hasUnsavedEdit() || saving) return;
    const next = keptWaiting.shift();
    if (next) putBack(next);
  }

  /**
   * What was borrowed couldn't be saved, so it's the other tab's again. That one may
   * still save it, or take it back, and this one must not undo that later.
   */
  function giveBack(copy: Copy<KeptPantry>): void {
    borrowed = null;
    if (!hasUnsavedEdit()) return;
    const left = onlyChangesSince(copy.value.pantry, get({ subscribe }).pantry, base);
    // If one of these saves did reach a relay, it's the other tab's change there too.
    sent = unconfirmed = [];
    signed = null;
    startAgain();
    update((s) => ({ ...s, pantry: left.pantry }));
    if (left.changed) return noteUnsaved();
    savedEdits = edits;
    resends.stop(PANTRY);
    update((s) => ({ ...s, notSaved: null, initialized: everLoaded }));
    noteUnsaved();
  }

  /**
   * Signed out in another tab, where the cook chose to delete what wasn't saved. Takes
   * that off the pantry here, and starts over with only the edits made since, if any.
   */
  async function deletedElsewhere(): Promise<boolean> {
    const startedIn = generation;
    const tab = kept;
    if (!tab || !(await tab.wasDeleted())) return false;
    if (startedIn !== generation) return true;

    const state = get({ subscribe });
    const start = base ?? createEmptyPantry();
    let mine = { pantry: start, changed: false };
    if (hasUnsavedEdit()) {
      mine = combinePantries(start, state.pantry, start);
      for (const was of [borrowed?.value.pantry, tab.deleted(PANTRY)?.pantry]) {
        if (was) mine = onlyChangesSince(was, mine.pantry, base);
      }
    } else mine.pantry = state.pantry;
    // What relays have, as far as this tab knows. Not `sent` or `signed`: those hold what's deleted.
    const known = { owner, version, base, held, everLoaded };
    const beingSaved = mine.changed && !!saving;
    // Also stops a save under way.
    clear(true);
    ({ owner, version, base, held, everLoaded } = known);
    startAgain();
    if (mine.changed) edits += 1;
    set({
      ...state,
      pantry: mine.pantry,
      initialized: mine.changed || everLoaded,
      loading: false,
      saving: false,
      unsaved: false,
      notSaved: null,
      signingAgain: false
    });
    noteUnsaved();
    if (mine.changed) scheduleSave();
    if (beingSaved) void saveEdits();
    if (state.initialized) void store.load();
    return true;
  }

  const isOurs = ({ id }: Version) => sent.some((s) => s.id === id);
  /** What's here counts as the start: which saves came from here is being forgotten. */
  function startAgain(): void {
    origin = { version, pantry: base };
  }
  /** Saved somewhere else since the last one that's in here. Relays may have a save from here instead. */
  const isMissed = (found: Version) => isNewer(found, origin.version) && !isOurs(found);
  function noteFound(result: Newest): void {
    // Never a second one before this is taken in: a load that starts during a save waits for it.
    if ('event' in result && isMissed(versionOf(result.event))) foundMeanwhile = result;
  }
  /** Take in the one a load found, if it's still missing. False when that stops the save. */
  function takeFound(): boolean {
    const found = foundMeanwhile;
    foundMeanwhile = null;
    if (!found || !('event' in found) || !isMissed(versionOf(found.event))) return true;
    if (isNewer(versionOf(found.event), version)) return takeNewest(found);
    // What was saved over it stays if it can't be read here.
    if (found.status === 'ok' && !found.readOnly) takeIn(versionOf(found.event), found.pantry);
    return true;
  }

  /**
   * Take in what relays have now. False when the cook's changes can't go on top of
   * it, and so can't be saved.
   */
  function takeNewest(result: Newest): boolean {
    if (result.status === 'unavailable') return notSaved('unconfirmed');
    const found = 'event' in result ? versionOf(result.event) : version;
    // The one that stopped the last save still exists, even if its relay is quiet now.
    if (isNewer(held, version) && isNewer(held, found)) {
      return notSaved(held.loaded ? 'newer-app' : 'locked');
    }
    if (!('event' in result) || !isNewer(found, version)) return true;
    if (result.status === 'decrypt-failed') {
      held = found;
      return notSaved('locked');
    }
    if (result.readOnly) {
      held = { ...found, loaded: result.pantry };
      return notSaved('newer-app');
    }
    const mine = get({ subscribe }).pantry;
    const combined = combinePantries(
      baseFor({ id: found.id, pantry: result.pantry }, base, sent),
      mine,
      result.pantry
    );
    for (const item of combined.kept) stayed.add(item.id);
    if (!isOurs(found)) origin = { version: found, pantry: result.pantry };
    version = found;
    base = result.pantry;
    // Relays have dropped the older ones for this.
    unconfirmed = unconfirmed.filter((save) => isNewer(save, found));
    signed = null;
    if (!combined.changed) savedEdits = edits;
    update((s) => ({ ...s, pantry: combined.pantry }));
    noteUnsaved();
    return true;
  }

  /**
   * Add the changes of a version that a save from here just replaced on relays. Only an
   * edit if that makes a difference, so the signer isn't asked for nothing.
   */
  function takeIn(replaced: Version, pantry: Pantry): void {
    const mine = get({ subscribe }).pantry;
    // Not `base`: that's a save from here, and what this one lacks of it wasn't taken off there.
    const start = baseFor({ id: replaced.id, pantry }, origin.pantry, sent);
    const combined = combinePantries(start, mine, pantry);
    origin = { version: replaced, pantry };
    if (samePantry(combined.pantry, mine)) return;
    for (const item of combined.kept) stayed.add(item.id);
    edits += 1;
    update((s) => ({ ...s, pantry: combined.pantry }));
  }

  function cancelSaveTimer(): void {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
  }

  function scheduleSave(): void {
    cancelSaveTimer();
    resends.stop(PANTRY);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void saveEdits();
    }, SAVE_DEBOUNCE_MS);
  }

  /**
   * Save what's been edited. Publishes nothing when there's no unsaved edit.
   * `again`: the cook tapped Try again. It's for this save only, never a later one.
   */
  function saveEdits(again?: AskAgain): Promise<void> {
    // A save already under way picks up edits made since it started.
    if (saving) return saving;
    if (!hasUnsavedEdit()) return Promise.resolve();
    const startedIn = generation;
    const run = (async () => {
      await publishEdits(again);
      // Started over (`deletedElsewhere`): this ends when the save that replaced it does.
      if (startedIn !== generation) return saving ?? undefined;
      saving = null;
      retrying = false;
      update((s) => ({ ...s, saving: false, signingAgain: false }));
      noteUnsaved(!hasUnsavedEdit());
      putBackNext();
    })();
    return (saving = run);
  }

  async function publishEdits(again?: AskAgain): Promise<void> {
    // This sends the latest edit, so that edit's own timer would only send it again.
    cancelSaveTimer();
    resends.pause(PANTRY);
    const startedIn = generation;
    update((s) => ({ ...s, saving: true }));
    const checkFailed = (error: unknown): PantryFetchResult => {
      console.error('[PantryStore] Failed to check for a newer pantry:', error);
      return { status: 'unavailable' };
    };
    const toCheck = () => ({ beforeSave: silentRelays, have: version.id, again });
    let newest: Newest | null = null;
    let changedMeanwhile = 0;
    while (hasUnsavedEdit()) {
      if (!isReady(get({ subscribe })) || !owner) return;
      newest ??= await fetchPantry(toCheck()).catch(checkFailed);
      if (await deletedElsewhere()) return;
      if (startedIn !== generation) return;
      if (!takeNewest(newest)) return;
      newest = null;
      // What was just taken in may be a save from here that replaced it on relays.
      if (!takeFound()) return;
      // Everything changed here was already there.
      if (!hasUnsavedEdit()) break;

      const edit = edits;
      const { pantry } = get({ subscribe });
      const replaces = Math.max(version.at, held.at);
      let save = signed;
      const tooOld = !!again && !!save && Date.now() - save.at > SIGNED_KEPT_MS;
      if (save?.pantry !== pantry || tooOld || (save.event.created_at ?? 0) <= replaces) {
        try {
          const after = Math.max(replaces, ...unconfirmed.map((s) => s.at));
          const event = await signPantry(pantry, { pubkey: owner, after });
          save = { event, pantry, at: Date.now() };
        } catch (error) {
          console.error('[PantryStore] Failed to sign pantry:', error);
          if (startedIn === generation) notSaved('refused');
          return;
        }
        if (startedIn !== generation) return;
        signed = save;
        keepUnsaved();
        update((s) => ({ ...s, signingAgain: false }));
      }

      const { event } = save;
      const pubkey = owner;
      const result = await inTurn(pubkey, PANTRY_D_TAG, async (asked) => {
        // A signer can take minutes, and so can a turn: one may have been saved
        // somewhere else since.
        const check = await fetchPantry({ ...toCheck(), asked }).catch(checkFailed);
        if (startedIn !== generation) return 'stopped';
        if (check.status === 'unavailable') return check;
        const now = 'event' in check ? versionOf(check.event) : version;
        if (isNewer(now, version) || isNewer(held, version)) return check;

        if ((await deletedElsewhere()) || startedIn !== generation) return 'stopped';
        if (!sent.some((s) => s.id === event.id)) {
          const sending = { ...sentSave(event.id, pantry, base, sent), at: event.created_at ?? 0 };
          sent = [...sent, sending];
          unconfirmed = [...unconfirmed, sending];
          keepUnsaved();
        }
        try {
          await publishPantry(event, pubkey);
        } catch (error) {
          console.error('[PantryStore] Failed to publish pantry:', error);
          return { status: 'unavailable' as const };
        }
        tellTabs(event);
        return 'sent';
      });
      if (result === 'stopped' || startedIn !== generation) return;
      if (result !== 'sent') {
        const check = result.status === 'found' ? await result.open() : result;
        if (startedIn !== generation) return;
        if (check.status === 'unavailable') {
          // A relay may have what was sent, and then only this tab has the one a load found.
          if (!takeFound()) return;
          if (hasUnsavedEdit()) return void notSaved('unconfirmed');
          // That one was saved on top of this edit, so everything is saved.
          break;
        }
        // Drop what was signed and start from the newer one, but only once.
        if (++changedMeanwhile === 2) return void notSaved('changed');
        newest = check;
        if (check.status === 'ok' && !check.readOnly && signerAsks()) {
          update((s) => ({ ...s, signingAgain: true }));
        }
        continue;
      }
      changedMeanwhile = 0;
      // Set by a load, which TypeScript can't see from here.
      const other = foundMeanwhile as Newest | null;
      foundMeanwhile = null;
      const missed = other && 'event' in other && isMissed(versionOf(other.event)) ? other : null;
      const isOlder = !!missed && isNewer(versionOf(event), versionOf(missed.event));
      if (missed && missed.event.id !== event.id) {
        if (!isOlder || missed.status !== 'ok' || missed.readOnly) {
          // It goes first, or stops this: the changes here have to go on top of it.
          newest = missed;
          signed = null;
          continue;
        }
        // Relays keep what was just sent, without that one's changes: those go on top.
        takeIn(versionOf(missed.event), missed.pantry);
      }
      savedEdits = edit;
      version = versionOf(event);
      base = pantry;
      unconfirmed = [];
      signed = null;
      noteUnsaved();
    }
    finished();
  }

  /** Everything is saved. Say which removed items are back. */
  function finished(): void {
    const { items } = get({ subscribe }).pantry;
    const names = items.filter((i) => stayed.has(i.id)).map((i) => i.name);
    stayed = new Set();
    resends.stop(PANTRY);
    update((s) => ({
      ...s,
      lastSaved: Date.now(),
      // Relays answered just before this.
      loadFailed: false,
      error: null,
      notSaved: null,
      kept: names.length ? names : s.kept
    }));
    noteUnsaved();
  }

  /** Save an edit that's waiting for more edits. A failed save isn't tried again here. */
  async function flushPendingSave(): Promise<void> {
    if (saveTimer) await saveEdits();
  }

  let stopWatching: (() => void) | null = null;
  const watch = () =>
    watchPage({
      hidden: () => void flushPendingSave(),
      closing() {
        kept?.leave();
        void flushPendingSave();
      },
      broughtBack() {
        kept?.back();
        // Another tab may have picked them up meanwhile.
        lastKept = null;
        keepUnsaved();
      },
      // Maybe from signing out in another tab.
      looking() {
        if (hasUnsavedEdit()) void deletedElsewhere();
      },
      // Not after a refusal: the signer would ask again by itself.
      online() {
        if (hasUnsavedEdit() && get({ subscribe }).notSaved !== 'refused') void saveEdits();
      }
    });

  function mutate(mutator: (pantry: Pantry) => Pantry): boolean {
    const state = get({ subscribe });
    if (!isEditable(state) || !owner || owner !== get(userPublickey)) return false;
    // Another tab signed in as someone else: an edit here might not be kept.
    if (isOutOfDate()) return false;
    const pantry = mutator(state.pantry);
    if (pantry === state.pantry) return true;
    edits += 1;
    update((s) => ({ ...s, pantry, error: null, kept: [] }));
    noteUnsaved();
    scheduleSave();
    return true;
  }

  async function loadPantry(pubkey: string, again?: AskAgain): Promise<void> {
    const startedIn = generation;
    update((s) => ({ ...s, loading: true }));
    await puttingBack.start();
    if (startedIn !== generation) return;
    // So the load brings the edit back, rather than undoing it. A signer that declined
    // isn't asked again until the cook says so.
    const declined = () => !saveTimer && get({ subscribe }).notSaved === 'refused';
    if (again || !declined()) await saveEdits(again);
    if (startedIn !== generation) return;

    const result = await fetchPantry({ again }).catch((error) => {
      console.error('[PantryStore] Failed to load pantry:', error);
      return { status: 'unavailable' as const };
    });
    // Signed out, or switched account.
    if (startedIn !== generation) return;

    // A load never says which version it has, so 'same' can't happen here.
    if (result.status === 'unavailable' || result.status === 'same') {
      update((s) => ({ ...s, loading: false, loadFailed: true }));
      return;
    }
    const found = result.status === 'empty' ? NONE : versionOf(result.event);
    if (hasUnsavedEdit()) {
      update((s) => ({ ...s, loading: false, loadFailed: false }));
      if (saving) {
        // It looks for a newer one itself, and this could change what it's saving. But one
        // that can't be unlocked still stops it, if relays stop sending that.
        noteFound(result);
        if (result.status === 'decrypt-failed' && isNewer(found, version) && isNewer(found, held)) {
          held = found;
        }
        return;
      }
      // The save just before this couldn't finish. What's here stays, on top of anything newer.
      noteFound(result);
      const ready = takeNewest(result) && takeFound();
      if (ready && !hasUnsavedEdit()) finished();
      else if (ready && !declined()) scheduleSave();
      return;
    }
    if (result.status === 'decrypt-failed') {
      if (isNewer(found, held)) held = found;
      update((s) => ({
        ...s,
        loading: false,
        initialized: true,
        loadFailed: false,
        error: result.error,
        decryptFailed: true,
        readOnly: true
      }));
      return;
    }

    // There's a newer pantry that couldn't be unlocked, so this isn't the one to edit.
    if (get({ subscribe }).decryptFailed && isNewer(held, found)) {
      update((s) => ({ ...s, loading: false }));
      return;
    }
    const loaded = result.status === 'ok' ? result.pantry : createEmptyPantry();
    // Keep what's here if relays sent an older one.
    const keep = isNewer(version, found);
    if (!keep) {
      if (!isOurs(found)) origin = { version: found, pantry: loaded };
      version = found;
      base = loaded;
    }
    owner = pubkey;
    everLoaded = true;
    update((s) => ({
      ...s,
      pantry: keep ? s.pantry : loaded,
      loading: false,
      initialized: true,
      loadFailed: false,
      error: null,
      notSaved: null,
      readOnly: keep ? s.readOnly && !s.decryptFailed : result.status === 'ok' && result.readOnly,
      decryptFailed: false
    }));
    if (!keep) return;
    // If a save from here replaced it on relays, its changes are saved again.
    noteFound(result);
    takeFound();
    if (!hasUnsavedEdit()) return;
    noteUnsaved();
    scheduleSave();
  }

  function buildItem(
    name: string,
    quantityText?: string,
    now = nowUnixSeconds(),
    isStaple?: boolean
  ): PantryItem | null {
    const trimmed = name.trim().slice(0, 80);
    if (!trimmed) return null;
    const item: PantryItem = {
      id: generatePantryItemId(),
      name: trimmed,
      normalizedName: normalizeIngredientName(trimmed) || trimmed.toLowerCase(),
      createdAt: now,
      updatedAt: now
    };
    const parsed = parseQuantityInput(quantityText || '');
    if (parsed.quantity != null) item.quantity = parsed.quantity;
    if (parsed.unit) item.unit = parsed.unit;
    if (isStaple) item.isStaple = true;
    return item;
  }

  /**
   * Clear the store (call on logout). `isDeleting`: the cook is signing out, and chose
   * to delete what isn't saved.
   */
  function clear(isDeleting = false): void {
    cancelSaveTimer();
    generation += 1;
    // What's kept stays for this account. Signing out deletes it (sessionCleanup).
    void kept?.end(isDeleting);
    puttingBack.clear();
    resends.clear();
    kept = lastKept = borrowed = signed = foundMeanwhile = null;
    keptWaiting = [];
    retrying = everLoaded = false;
    saving = loading = owner = base = null;
    version = held = NONE;
    startAgain();
    silentRelays.clear();
    sent = unconfirmed = [];
    stayed = new Set();
    edits = savedEdits = 0;
    saveStatus.clear();
    leaveWarning.stop();
    set(initialState());
  }

  const store = {
    subscribe,

    init(): void {
      if (!browser) return;
      stopWatching?.();
      stopWatching = watch();
      if (pubkeyUnsubscribe) pubkeyUnsubscribe();
      pubkeyUnsubscribe = userPublickey.subscribe((pubkey) => {
        const next = pubkey || null;
        if (lastPubkey === undefined) {
          lastPubkey = next;
          if (!next) this.clear();
          return;
        }
        if (next === lastPubkey) return;
        lastPubkey = next;
        if (!next) {
          this.clear();
          return;
        }
        this.clear();
        this.load();
      });
    },

    /** `again`: the cook tapped Try again, so their signer may be asked once more. */
    async load(again?: AskAgain): Promise<void> {
      if (!browser) return;
      const pubkey = get(userPublickey);
      if (!pubkey) {
        this.clear();
        return;
      }
      if (loading) return loading;
      const run = loadPantry(pubkey, again).finally(() => {
        if (loading === run) loading = null;
      });
      loading = run;
      return run;
    },

    async refresh(): Promise<void> {
      return this.load();
    },

    /**
     * Add one or more ingredients. Comma-separated input creates multiple
     * items. `quantityText` applies only when a single name is entered.
     * Re-adding a name that already exists is a no-op, unless `isStaple`
     * is set — then the existing item is marked as a staple.
     */
    addItems(
      rawNames: string,
      quantityText?: string,
      options?: { isStaple?: boolean }
    ): PantryItem[] {
      const parts = rawNames
        .split(/[,;\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const qty = parts.length === 1 ? quantityText : undefined;
      const created: PantryItem[] = [];
      const seenNew = new Set<string>();
      for (const part of parts) {
        const item = buildItem(part, qty, nowUnixSeconds(), options?.isStaple);
        if (!item || seenNew.has(item.normalizedName)) continue;
        seenNew.add(item.normalizedName);
        created.push(item);
      }
      if (created.length === 0) return [];

      const existingItems = get({ subscribe }).pantry.items;
      const existing = new Set(existingItems.map((i) => i.normalizedName));
      const toInsert = created.filter((item) => !existing.has(item.normalizedName));
      const collided = created.filter((item) => existing.has(item.normalizedName));

      if (toInsert.length === 0 && !(options?.isStaple && collided.length > 0)) return [];

      const ok = mutate((pantry) => {
        const now = nowUnixSeconds();
        let items = pantry.items;
        if (options?.isStaple && collided.length > 0) {
          const collideKeys = new Set(collided.map((i) => i.normalizedName));
          items = items.map((item) =>
            collideKeys.has(item.normalizedName) && !item.isStaple
              ? { ...item, isStaple: true, updatedAt: now }
              : item
          );
        }
        return {
          ...pantry,
          items: toInsert.length ? [...items, ...toInsert] : items,
          updatedAt: now
        };
      });
      return ok ? toInsert : [];
    },

    updateItem(
      itemId: string,
      updates: { name?: string; quantityText?: string; isStaple?: boolean }
    ): boolean {
      return mutate((pantry) => {
        const now = nowUnixSeconds();
        const current = pantry.items.find((i) => i.id === itemId);
        if (!current) return pantry;
        const name = updates.name?.trim().slice(0, 80) || current.name;
        const normalizedName = normalizeIngredientName(name) || name.toLowerCase();
        if (
          normalizedName !== current.normalizedName &&
          pantry.items.some((i) => i.id !== itemId && i.normalizedName === normalizedName)
        ) {
          return pantry;
        }
        const items = pantry.items.map((item) => {
          if (item.id !== itemId) return item;
          const next: PantryItem = {
            ...item,
            name,
            normalizedName,
            updatedAt: now
          };
          if (updates.quantityText !== undefined) {
            delete next.quantity;
            delete next.unit;
            const parsed = parseQuantityInput(updates.quantityText);
            if (parsed.quantity != null) next.quantity = parsed.quantity;
            if (parsed.unit) next.unit = parsed.unit;
          }
          if (updates.isStaple === true) next.isStaple = true;
          if (updates.isStaple === false) delete next.isStaple;
          return next;
        });
        return { ...pantry, items, updatedAt: now };
      });
    },

    toggleStaple(itemId: string): boolean {
      const item = get({ subscribe }).pantry.items.find((i) => i.id === itemId);
      if (!item) return false;
      return this.updateItem(itemId, { isStaple: !item.isStaple });
    },

    removeItem(itemId: string): boolean {
      return mutate((pantry) => ({
        ...pantry,
        items: pantry.items.filter((i) => i.id !== itemId),
        updatedAt: nowUnixSeconds()
      }));
    },

    /**
     * Save an unsaved edit now, without waiting. Does nothing when there isn't one, or
     * when the signer declined it: the cook has to ask for that again.
     */
    async saveNow(): Promise<void> {
      if (saveTimer || get({ subscribe }).notSaved !== 'refused') await saveEdits();
    },

    /** Try again, on changes that weren't saved. */
    async retrySave(again: AskAgain): Promise<void> {
      resends.stop(PANTRY);
      retrying = true;
      noteUnsaved();
      await saveEdits(again);
    },

    /** Whether the pantry is saving, whichever page is on screen. */
    saveStatus: { subscribe: saveStatus.subscribe },

    /** My Kitchen opened: put back what an earlier visit couldn't send, and send it. */
    putBackKept: puttingBack.start,

    /**
     * Before signing out: whether any change isn't saved, kept from an earlier visit or
     * in another tab included, and how many kept copies can't be opened. Sends nothing.
     */
    async unsent(): Promise<{ unsaved: boolean; unopened: number }> {
      const found = await readKept(get(userPublickey), 'pantry', parseKeptPantry).catch((error) => {
        // There may be some, so signing out asks first.
        console.warn('[PantryStore] Could not read kept changes:', error);
        return { copies: [], unopened: 1 };
      });
      const elsewhere = found.copies.some((copy) => !kept?.has(copy));
      return { unsaved: elsewhere || hasUnsavedEdit(), unopened: found.unopened };
    },

    /**
     * The cook asked to save everything before signing out, so other tabs' changes are
     * saved from here too. Resolves once the save worked or there's a notice saying why not.
     */
    async saveEverything(): Promise<void> {
      // Another tab's changes may have been made since: those weren't deleted.
      await deletedElsewhere();
      const startedIn = generation;
      await puttingBack.start();
      const auth = await whenSessionRestored();
      if (startedIn !== generation) return;
      if (isSignedIn(auth)) {
        const found = await readKept(get(userPublickey), 'pantry', parseKeptPantry).catch(
          // This tab's own can still be saved.
          () => null
        );
        if (startedIn !== generation) return;
        for (const copy of found?.copies ?? []) {
          const isWaiting = [...keptWaiting, borrowed].some((w) => w?.id === copy.id);
          if (keptHere().has(copy) || isWaiting) continue;
          fromOpenTab.add(copy);
          putBack(copy);
        }
      }
      putBackNext();
      let again: AskAgain | undefined = askAgain();
      while (hasUnsavedEdit() && startedIn === generation) {
        // One that's still saving goes on by itself, or the signer would be asked twice.
        if (!saving) {
          retrying = true;
          noteUnsaved();
        }
        await saveEdits(again);
        again = undefined;
        // Kept changes whose turn came, and edits made meanwhile, go on.
        if (!saving && get({ subscribe }).notSaved) break;
      }
      if (startedIn !== generation) return;
      if (borrowed) {
        // It may be trying again by itself.
        const copy = borrowed;
        await saving;
        if (startedIn !== generation) return;
        if (borrowed === copy) giveBack(copy);
      }
      keptWaiting = keptWaiting.filter((copy) => !fromOpenTab.has(copy));
      putBackNext();
    },

    /** The cook has read which items were kept. */
    dismissKept(): void {
      update((s) => ({ ...s, kept: [] }));
    },

    /** Use the pantry from a newer app. The cook's unsaved changes are dropped. */
    useNewer(): void {
      if (isOutOfDate()) return;
      const newer = held.loaded;
      if (!newer || get({ subscribe }).notSaved !== 'newer-app') return;
      cancelSaveTimer();
      // So a save under way can't finish with the changes that were just dropped.
      generation += 1;
      saving = loading = null;
      savedEdits = edits;
      version = { at: held.at, id: held.id };
      base = newer;
      held = NONE;
      stayed = new Set();
      sent = unconfirmed = [];
      signed = null;
      startAgain();
      retrying = false;
      resends.stop(PANTRY);
      update((s) => ({
        ...s,
        pantry: newer,
        readOnly: true,
        loading: false,
        saving: false,
        signingAgain: false,
        notSaved: null,
        error: null
      }));
      noteUnsaved();
      putBackNext();
    },

    clear,

    destroy(): void {
      cancelSaveTimer();
      stopWatching?.();
      stopWatching = null;
      leaveWarning.stop();
      if (pubkeyUnsubscribe) {
        pubkeyUnsubscribe();
        pubkeyUnsubscribe = null;
      }
    }
  };
  return store;
}

export const pantryStore = createPantryStore();

if (browser) {
  pantryStore.init();
}

export const pantryItems = derived(pantryStore, ($s) => $s.pantry.items);
export const pantryLoading = derived(pantryStore, ($s) => $s.loading);
export const pantrySaving = derived(pantryStore, ($s) => $s.saving);
export const pantryInitialized = derived(pantryStore, ($s) => $s.initialized);
/** The last load got no answer: say so, and never call the pantry empty. */
export const pantryLoadFailed = derived(pantryStore, ($s) => $s.loadFailed);
export const pantryEditable = derived(pantryStore, isEditable);
export const pantryReadOnly = derived(pantryStore, ($s) => $s.readOnly);
export const pantryDecryptFailed = derived(pantryStore, ($s) => $s.decryptFailed);
export const pantryNotSaved = derived(pantryStore, ($s) => $s.notSaved);
export const pantrySigningAgain = derived(pantryStore, ($s) => $s.signingAgain);
export const pantryKept = derived(pantryStore, ($s) => $s.kept);
