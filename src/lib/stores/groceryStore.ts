/**
 * Grocery Store - Svelte store for managing grocery lists
 * 
 * Provides reactive access to encrypted grocery lists stored on Nostr.
 * Uses NIP-78 (kind 30078) for storage and NIP-44 for encryption.
 * 
 * Features:
 * - Load lists on initialization
 * - Reactive access to all lists
 * - CRUD operations for lists and items
 * - Debounced saves to prevent excessive publishing
 * - Auto-clear on logout
 * - Until a relay has a change, it's also kept in this browser, encrypted
 *   ($lib/keptChanges). If the page closes first, the next visit puts it back, and
 *   it's saved by the same rules as if the page had never closed.
 */

import { writable, derived, get } from 'svelte/store';
import { browser } from '$app/environment';
import { NDKEvent, type NostrEvent } from '@nostr-dev-kit/ndk';
import { createKeptTab, readKept, type Copy, type KeptTab } from '$lib/keptChanges';
import { ndk, userPublickey } from '$lib/nostr';
import { assertNotOutOfDate, isOutOfDate } from '$lib/otherTabAccount';
import {
  fetchGroceryLists,
  checkBeforeDelete,
  checkBeforeSave,
  forgetOwnSave,
  listIdToDTag,
  noteOwnSave,
  publishGroceryList,
  signGroceryList,
  publishGroceryDeletion,
  signGroceryDeletion,
  createEmptyList,
  createGroceryItem,
  type GroceryList,
  type FoundList,
  type GroceryListEvent,
  type ListCheck,
  type ListTap,
  type GroceryItem,
  type GroceryCategory,
  type PantryCoveredItem
} from '$lib/services/groceryService';
import { canonicalizeGroceryCategory, GROCERY_CATEGORIES, type GroceryAisle } from '$lib/grocery/categories';
import { groceryConsolidationKey } from '$lib/grocery/consolidation';
import {
  applySnapshotToList,
  dropStaleSourcesFromList,
  editGroceryItem,
  liveMealPlanSourceKeys,
  mergeRequirementsIntoList,
  movePantryCoveredToList,
  removeGroceryItemFromList,
  removedMealPlanSourceKeys,
  returnOverrideToPantry,
  syncListWithPlan,
  type GrocerySnapshot,
  type GroceryRequirement
} from '$lib/grocery/requirements';
import { registerMealPlanGrocerySync } from '$lib/grocery/hooks';
import { weekDisplayRange } from '$lib/mealplan/week';
import type { MealPlan } from '$lib/mealplan/schema';
import { dinnerChangesFlag } from '$lib/mealplan/dinnerChange/flag';
import { isSignerConnected } from '$lib/signerConnected';
import { askAgain, isOver, type AskAgain } from '$lib/askAgain';
import {
  baseFor,
  combineLists,
  onlyChangesSince,
  sameList,
  sentList
} from '$lib/grocery/combine';
import { parseKeptList, type KeptList, type SentSave } from '$lib/grocery/keptList';
import { fromSnapshot, toSnapshot } from '$lib/grocery/snapshot';
import type { ListNotice, NotSaved } from '$lib/grocery/saveCopy';
import {
  isNewerVersion,
  NO_VERSION,
  type ConfirmedDelete,
  type DeleteResult,
  type DeleteStopped,
  type ListVersion
} from '$lib/grocery/deleteStopped';
import { signerAsks } from '$lib/services/pantryService';
import { inTurn, tellTabs } from '$lib/services/saveTurn';
import { createSilentRelays } from '$lib/services/silentRelays';
import { createLeaveWarning } from './leaveWarning';
import { createSaveTracker } from './saveTracker';
import {
  createPutBack,
  createResends,
  createSaveStatus,
  isSignedIn,
  SIGNED_KEPT_MS,
  watchPage,
  whenSessionRestored
} from './unsentChanges';

// ═══════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════

export interface GroceryStoreState {
  lists: GroceryList[];
  loading: boolean;
  /** Every list has been loaded at least once. */
  initialized: boolean;
  /** The last load couldn't confirm it found every list, or couldn't unlock some of them. */
  loadFailed: boolean;
  /** Ids of lists that exist but couldn't be unlocked, so they aren't in `lists`. */
  locked: string[];
  /** Why nothing is shown for `locked`. Null when relays didn't answer either. */
  lockedWhy: 'signer' | 'list' | null;
  /** The cook tapped Try again and the signer still didn't unlock these, so offer to continue. */
  canSkipLocked: boolean;
  error: string | null;
  saving: boolean;
  lastSaved: number | null;
}

/** The week has no list here, but one that couldn't be unlocked may be it. */
export class LockedListError extends Error {
  constructor() {
    super('A grocery list that couldn’t be unlocked may be for this week');
  }
}

/**
 * What a cook can choose to do without a locked list. `new-list` risks a second
 * list for the week; `dinner` changes a planned dinner and leaves groceries alone.
 */
export type WithoutLocked = 'new-list' | 'dinner';

const NONE_SENT: readonly SentSave[] = [];
type NewerList = Extract<ListCheck, { status: 'newer' }>;

/** A save that's signed, and what it holds. */
interface SignedList {
  event: NDKEvent;
  list: GroceryList;
  at: number;
}

// ═══════════════════════════════════════════════════════════════
// STORE CREATION
// ═══════════════════════════════════════════════════════════════

function createGroceryStore() {
  const { subscribe, set, update: change } = writable<GroceryStoreState>({
    lists: [],
    loading: false,
    initialized: false,
    loadFailed: false,
    locked: [],
    lockedWhy: null,
    canSkipLocked: false,
    error: null,
    saving: false,
    lastSaved: null
  });

  /** An edit was made by the change that's under way. */
  let editing = false;
  function update(changes: (state: GroceryStoreState) => GroceryStoreState): void {
    change(changes);
    if (!editing) return;
    editing = false;
    unsavedChanged();
  }

  // Debounce timers for saves (keyed by list ID)
  const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  
  /** Lists being saved. */
  const saving = new Map<string, Promise<void>>();

  // Debounce delay in milliseconds
  const SAVE_DEBOUNCE_MS = 2000;

  // Track if we're subscribed to pubkey changes
  let pubkeyUnsubscribe: (() => void) | null = null;

  /** Locked lists, with the date of the version that couldn't be unlocked. */
  let locked = new Map<string, number>();
  /** Try again was tapped for all of them, with the signer connected. */
  let askedAgain = false;
  /** What the cook chose to do without them: one action, for one week. */
  const withoutLocked = new Set<string>();

  // Unsaved edits, which a load must not undo, and the newest versions seen.
  const tracker = createSaveTracker();

  /** The version each list on screen is built on: what a cook confirms when they delete it. */
  const shown = new Map<string, ListVersion>();
  /** What that version held. The cook's unsaved changes are the difference from it. */
  const bases = new Map<string, GroceryList>();
  /**
   * The last version in here that isn't a save from here. A save that replaced a later
   * one on relays doesn't have that one's changes (`isMissed`).
   */
  const origins = new Map<string, { version: ListVersion; list: GroceryList }>();
  /** Date of a newer version that couldn't be unlocked. It still exists if its relay goes quiet. */
  const held = new Map<string, number>();
  /** A version a load found that's missing here: newer, or replaced by a save from here. */
  const foundMeanwhile = new Map<string, NewerList>();
  /** Saves sent this session. One can reach a relay even when it looked like it failed. */
  const sent = new Map<string, readonly SentSave[]>();
  /** The ones of those that no relay confirmed. */
  const unconfirmed = new Map<string, readonly SentSave[]>();
  /** The last save signed. Sent again while the list stays the same, so the signer isn't asked again. */
  const signed = new Map<string, SignedList>();
  /** Date of the deletion found elsewhere, and of the one the cook kept the list after. */
  const deletedAt = new Map<string, number>();
  const keptAfter = new Map<string, number>();
  /** Being deleted: nothing may be saved until that's done. */
  const deleting = new Set<string>();
  /** Removed here but kept, until the save that says so is done. */
  const keptItems = new Map<string, Set<string>>();
  /** The cook tapped Try again: passed to the next check. */
  const taps = new Map<string, AskAgain>();
  const notices = writable<Record<string, ListNotice>>({});
  const perList = [
    ...[shown, bases, origins, held, foundMeanwhile, sent, unconfirmed, signed],
    ...[deletedAt, keptAfter, keptItems, taps]
  ] as Map<string, unknown>[];
  /** Goes up when the store is cleared, so work for the last account is dropped. */
  let generation = 0;
  const silentRelays = createSilentRelays();
  const saveStatus = createSaveStatus();
  const resends = createResends((id) => saveEdits(id));
  /** The cook asked to save these again, so they're saving until that's done. */
  const retrying = new Set<string>();

  /** This account's unsaved lists, as kept in this browser by this tab. */
  let kept: KeptTab<KeptList> | null = null;
  /** What was last kept of each, so nothing is written twice. */
  const lastKept = new Map<string, unknown[]>();
  /** More kept changes to a list that still has unsaved ones here. Each waits its turn. */
  const keptWaiting = new Map<string, Copy<KeptList>[]>();
  /**
   * Changes of another open tab, being saved from here because the cook is signing
   * out. They stay that tab's: its copy is only deleted once a relay has them, and
   * they leave this one again if they can't be saved.
   */
  const borrowed = new Map<string, Copy<KeptList>>();
  const fromOpenTab = new WeakSet<Copy<KeptList>>();

  const keptHere = () =>
    (kept ??= createKeptTab(
      get(userPublickey),
      'grocery',
      parseKeptList,
      () => void deletedElsewhere()
    ));
  const puttingBack = createPutBack(keptHere, putBack);

  // Dinner changes: a load in progress, and meals taken off a plan before the lists were loaded.
  let loading: Promise<void> | null = null;
  const removedEarly = new Map<string, { plan: MealPlan; removed: Set<string> }>();
  let earlySync: Promise<void> = Promise.resolve();

  function dropRemoved(weekId: string, plan: MealPlan, removed: ReadonlySet<string>): void {
    update((s) => {
      let changed = false;
      const lists = s.lists.map((list) => {
        if (list.sourceWeekId !== weekId) return list;
        const synced = syncListWithPlan(toSnapshot(list), plan, removed);
        if (!synced) return list;
        changed = true;
        scheduleSave(list.id);
        return fromSnapshot(synced, list);
      });
      return changed ? { ...s, lists } : s;
    });
  }

  const listOf = (id: string) => get({ subscribe }).lists.find((l) => l.id === id);
  const putOnScreen = (list: GroceryList) =>
    update((s) => ({ ...s, lists: s.lists.map((l) => (l.id === list.id ? list : l)) }));

  const unsavedLists = () => get({ subscribe }).lists.filter((l) => tracker.isDirty(l.id));
  const unsavedIds = () => unsavedLists().map((list) => list.id);
  // The save may finish while the browser is asking, but it can't be counted on:
  // a signer may need to approve it.
  const leaveWarning = createLeaveWarning(
    () => unsavedLists().length > 0,
    () => void flushPendingSaves()
  );

  /**
   * Keep every unsaved list in this browser as it is now, and delete the copies of
   * the ones a relay has. Cheap to call: it only writes what changed.
   */
  function keepUnsaved(): void {
    if (!get(userPublickey)) return;
    const unsaved = unsavedLists();
    const isUnsaved = (id: string) => unsaved.some((list) => list.id === id);
    for (const [id, copy] of [...borrowed]) {
      if (isUnsaved(id)) continue;
      borrowed.delete(id);
      keptHere().nowHere(id, copy);
      keptHere().keep(id, null);
    }
    for (const list of unsaved) {
      const { id } = list;
      const copy = borrowed.get(id);
      const base = bases.get(id) ?? null;
      const have = shown.get(id) ?? NO_VERSION;
      const tries = unconfirmed.get(id) ?? NONE_SENT;
      const save = signed.get(id);
      const ready = save?.list === list ? save : undefined;
      const now = [list, base, have, tries, ready];
      if (lastKept.get(id)?.every((part, i) => part === now[i])) continue;
      // What's borrowed is already kept, by its own tab. Only edits made here are kept too.
      const own = copy && onlyChangesSince(copy.value.list, list, base ?? undefined);
      if (own && !own.changed) continue;
      lastKept.set(id, now);
      if (own) {
        const part = { list: own.list, base, have, sent: NONE_SENT, signed: null };
        keptHere().keep(id, () => part);
        continue;
      }
      keptHere().keep(id, () => ({
        list,
        base,
        have,
        sent: tries,
        signed: ready ? { event: ready.event.rawEvent() as NostrEvent, at: ready.at } : null
      }));
    }
    for (const id of [...lastKept.keys()]) {
      if (isUnsaved(id)) continue;
      lastKept.delete(id);
      kept?.keep(id, null);
    }
  }

  /** Call when a list may have started or stopped being unsaved. */
  function unsavedChanged(justSaved: string | null = null): void {
    leaveWarning.update();
    keepUnsaved();
    const hasFailed = (id: string) => !!get(notices)[id]?.why && !retrying.has(id);
    saveStatus.show(unsavedIds().sort(), hasFailed, justSaved);
  }

  function setNotice(id: string, notice: ListNotice | null): void {
    notices.update((all) => {
      const next = { ...all };
      if (notice) next[id] = notice;
      else delete next[id];
      return next;
    });
    unsavedChanged();
  }
  function notSaved(id: string, why: NotSaved): false {
    setNotice(id, { why });
    if (why === 'unconfirmed') resends.later(id);
    return false;
  }

  function cancelTimer(id: string): boolean {
    const timer = saveTimers.get(id);
    clearTimeout(timer);
    return saveTimers.delete(id);
  }
  function startTimer(id: string): void {
    cancelTimer(id);
    resends.stop(id);
    const timer = setTimeout(() => {
      saveTimers.delete(id);
      void saveEdits(id);
    }, SAVE_DEBOUNCE_MS);
    saveTimers.set(id, timer);
  }

  /**
   * Call for every edit, from inside the `update` that makes it. It's kept in this
   * browser right after that, and saved once the cook stops for a moment.
   */
  function scheduleSave(listId: string): void {
    tracker.edited(listId);
    editing = true;
    if (get(notices)[listId]?.kept) {
      notices.update((all) => {
        const others = { ...all };
        delete others[listId];
        return others;
      });
    }
    startTimer(listId);
  }

  /** Relays may answer now. Not after a refusal: the signer would ask again by itself. */
  function retryUnsaved(): void {
    for (const { id } of unsavedLists()) {
      const busy = saving.has(id) || saveTimers.has(id);
      if (!busy && get(notices)[id]?.why !== 'refused') startTimer(id);
    }
  }

  /** Save what's been edited. Publishes nothing when there's no unsaved edit. */
  function saveEdits(id: string): Promise<void> {
    // A save already under way picks up edits made since it started.
    const running = saving.get(id);
    if (running) return running;
    if (deleting.has(id) || !tracker.isDirty(id)) return Promise.resolve();
    const startedIn = generation;
    const run = (async () => {
      await publishEdits(id);
      // Started over (`deletedElsewhere`): this ends when the save that replaced it does.
      if (startedIn !== generation) return saving.get(id);
      saving.delete(id);
      retrying.delete(id);
      update((s) => ({ ...s, saving: saving.size > 0 }));
      unsavedChanged(listOf(id) && !tracker.isDirty(id) ? id : null);
      putBackNext(id);
    })();
    saving.set(id, run);
    update((s) => ({ ...s, saving: true }));
    return tracker.track(id, run);
  }

  function putBack(copy: Copy<KeptList>): void {
    const id = copy.name;
    if (tracker.isDirty(id) || saving.has(id) || deleting.has(id)) {
      keptWaiting.set(id, [...(keptWaiting.get(id) ?? []), copy]);
      return;
    }
    const { list, base, have, sent: tries, signed: save } = copy.value;
    const here = listOf(id);
    const loaded = shown.get(id);
    const isBorrowed = fromOpenTab.has(copy);

    // Also when it's NO_VERSION: a save may have been sent just before the page closed.
    shown.set(id, have);
    if (base) bases.set(id, base);
    else bases.delete(id);
    startsAgain(id);
    sent.set(id, tries);
    unconfirmed.set(id, tries);
    if (save) signed.set(id, { event: new NDKEvent(get(ndk), save.event), list, at: save.at });
    else signed.delete(id);
    const last = tries[tries.length - 1];
    if (last && !isBorrowed) noteOwnSave(id, { at: last.at, id: last.id });
    tracker.sawVersion(id, have.at);
    tracker.edited(id);
    update((s) => ({
      ...s,
      lists: here ? s.lists.map((l) => (l.id === id ? list : l)) : [list, ...s.lists],
      locked: s.locked.filter((lockedId) => lockedId !== id)
    }));
    if (isBorrowed) {
      borrowed.set(id, copy);
      keptHere().borrow(copy);
    } else keptHere().nowHere(id, copy);
    unsavedChanged();

    // This tab already has a newer version: the changes go on top of it.
    if (here && loaded && isNewerVersion(loaded, have)) {
      const canSave = takeNewest(id, { status: 'newer', list: here, version: loaded });
      unsavedChanged();
      if (!canSave) return;
    }
    void saveEdits(id);
  }

  /** The list is saved, or gone, so the next kept changes to it can be put back. */
  function putBackNext(id: string): void {
    if (tracker.isDirty(id) || saving.has(id) || deleting.has(id)) return;
    const [next, ...rest] = keptWaiting.get(id) ?? [];
    if (rest.length) keptWaiting.set(id, rest);
    else keptWaiting.delete(id);
    if (next) putBack(next);
  }

  /**
   * What was borrowed couldn't be saved, so it's the other tab's again. That one may
   * still save it, or take it back, and this one must not undo that later.
   */
  function giveBack(id: string, copy: Copy<KeptList>): void {
    borrowed.delete(id);
    const mine = listOf(id);
    if (!mine || !tracker.isDirty(id)) return;
    const base = bases.get(id);
    const left = onlyChangesSince(copy.value.list, mine, base);
    // If one of these saves did reach a relay, it's the other tab's change there too.
    for (const map of [sent, unconfirmed, signed]) map.delete(id);
    startsAgain(id);
    forgetOwnSave(id);
    // A new list, which only that tab has.
    if (!base && !left.changed) return forget([id]);
    putOnScreen(left.list);
    if (left.changed) return unsavedChanged();
    tracker.mark(id)();
    resends.stop(id);
    setNotice(id, null);
  }

  /**
   * Signed out in another tab, where the cook chose to delete what wasn't saved. Takes
   * that off the lists here, and starts over with only the edits made since, if any.
   */
  async function deletedElsewhere(): Promise<boolean> {
    const startedIn = generation;
    const tab = kept;
    if (!tab || !(await tab.wasDeleted())) return false;
    if (startedIn !== generation) return true;

    const state = get({ subscribe });
    const edited: string[] = [];
    /** Relays may still have one of these from a save that's being forgotten. */
    const mayBeThere: string[] = [];
    const lists = state.lists.flatMap((list) => {
      const { id } = list;
      if (!tracker.isDirty(id)) return [list];
      const base = bases.get(id);
      let mine = { list, changed: !base || !sameList(base, list) };
      for (const was of [borrowed.get(id)?.value.list, tab.deleted(id)?.list]) {
        if (!was) continue;
        mine = onlyChangesSince(was, mine.list, base);
        if (!base) mayBeThere.push(id);
      }
      if (mine.changed) edited.push(id);
      // Without a base, no relay is known to have it, so nothing is left of it.
      else return base ? [base] : [];
      return [mine.list];
    });
    // What relays have, as far as this tab knows. Not `sent` or `signed`: those hold what's deleted.
    const known = [shown, bases, held] as Map<string, unknown>[];
    const had = known.map((map) => [...map]);
    const lockedNow = locked;
    const beingSaved = edited.filter((id) => saving.has(id));
    // Also stops every save under way.
    clear(true);
    known.forEach((map, i) => had[i].forEach(([id, value]) => map.set(id, value)));
    for (const id of bases.keys()) startsAgain(id);
    for (const id of mayBeThere) if (!shown.has(id)) shown.set(id, NO_VERSION);
    for (const [id, { at }] of shown) tracker.sawVersion(id, at);
    locked = lockedNow;
    set({ ...state, lists, loading: false, saving: false });
    edited.forEach(scheduleSave);
    editing = false;
    unsavedChanged();
    for (const id of beingSaved) void saveEdits(id);
    if (state.initialized) void store.load();
    return true;
  }

  /** A save from here. By date when an id isn't known: Dinner changes only knows dates. */
  const isOurs = (id: string, version: ListVersion): boolean =>
    (sent.get(id) ?? []).some((s) =>
      s.id && version.id ? s.id === version.id : s.at === version.at
    );
  /** This version is in here now. */
  function nowIn(id: string, version: ListVersion, list: GroceryList): void {
    if (!isOurs(id, version)) origins.set(id, { version, list });
  }
  /** What's here counts as the start: which saves came from here is being forgotten. */
  function startsAgain(id: string): void {
    const [version, list] = [shown.get(id), bases.get(id)];
    if (version && list) origins.set(id, { version, list });
    else origins.delete(id);
  }
  /** Saved somewhere else since the last one that's in here. Relays may have a save from here instead. */
  function isMissed(id: string, version: ListVersion): boolean {
    const since = origins.get(id)?.version ?? NO_VERSION;
    return isNewerVersion(version, since) && !isOurs(id, version);
  }
  function noteFound(id: string, found: NewerList): void {
    const before = foundMeanwhile.get(id);
    if (!isMissed(id, found.version)) return;
    if (before && !isNewerVersion(found.version, before.version)) return;
    foundMeanwhile.set(id, found);
  }
  /** Take in the one a load found, if it's still missing. */
  function takeFound(id: string): void {
    const found = foundMeanwhile.get(id);
    foundMeanwhile.delete(id);
    if (!found || !listOf(id) || !isMissed(id, found.version)) return;
    if (isNewerVersion(found.version, shown.get(id) ?? NO_VERSION)) takeNewest(id, found);
    else takeIn(id, found);
  }

  /**
   * Take in what relays have now. False when the cook's changes can't go on top
   * of it, and so can't be saved.
   */
  function takeNewest(id: string, check: ListCheck): boolean {
    const version = shown.get(id) ?? NO_VERSION;
    if (check.status === 'unavailable') return notSaved(id, 'unconfirmed');
    if (check.status === 'deleted') {
      deletedAt.set(id, check.at);
      return notSaved(id, 'deleted');
    }
    const found = check.status === 'same' ? version : check.version;
    if (check.status === 'locked') held.set(id, Math.max(found.at, held.get(id) ?? 0));
    if ((held.get(id) ?? 0) > Math.max(version.at, check.status === 'newer' ? found.at : 0)) {
      return notSaved(id, 'locked');
    }
    if (check.status === 'locked') return notSaved(id, 'locked'); // Same date, lower id.
    const mine = listOf(id);
    if (check.status === 'same' || !mine) return true;

    const base = baseFor({ id: found.id, list: check.list }, bases.get(id), sent.get(id) ?? []);
    const combined = combineLists(base, mine, check.list);
    const stayed = keptItems.get(id) ?? new Set();
    for (const item of combined.kept) stayed.add(item.id);
    keptItems.set(id, stayed);
    shown.set(id, found);
    bases.set(id, check.list);
    nowIn(id, found, check.list);
    // Relays have dropped the older ones for this.
    const later = (unconfirmed.get(id) ?? []).filter((save) => isNewerVersion(save, found));
    unconfirmed.set(id, later.length ? later : NONE_SENT);
    signed.delete(id);
    tracker.sawVersion(id, found.at);
    const done = tracker.mark(id);
    if (!combined.changed) done();
    putOnScreen(combined.list);
    return true;
  }

  /**
   * Add the changes of a version that a save from here just replaced on relays. Only an
   * edit if that makes a difference, so the signer isn't asked for nothing.
   */
  function takeIn(id: string, { list, version }: NewerList): void {
    const mine = listOf(id)!;
    // Not `bases`: that's a save from here, and what this one lacks of it wasn't taken off there.
    const base = baseFor({ id: version.id, list }, origins.get(id)?.list, sent.get(id) ?? []);
    const combined = combineLists(base, mine, list);
    nowIn(id, version, list);
    if (sameList(combined.list, mine)) return;
    const stayed = keptItems.get(id) ?? new Set();
    for (const item of combined.kept) stayed.add(item.id);
    keptItems.set(id, stayed);
    tracker.edited(id);
    putOnScreen(combined.list);
  }

  /** Everything here is saved. Say which removed items are back. */
  function finished(id: string): void {
    const stayed = keptItems.get(id);
    const names = (listOf(id)?.items ?? []).filter((i) => stayed?.has(i.id)).map((i) => i.name);
    keptItems.delete(id);
    resends.stop(id);
    setNotice(id, names.length ? { kept: names } : null);
    update((s) => ({ ...s, lastSaved: Date.now() }));
  }

  async function publishEdits(id: string): Promise<void> {
    // This sends the latest edit, so that edit's own timer would only send it again.
    cancelTimer(id);
    resends.pause(id);
    const startedIn = generation;
    const pubkey = get(userPublickey);
    const again = taps.get(id);
    taps.delete(id);
    const stillHere = () => startedIn === generation && !!listOf(id);

    /** `asked`: it's this tab's turn, so what's found is unlocked after that. */
    async function look(asked?: Promise<void>): Promise<ListCheck | FoundList> {
      // Made here, and never sent: no relay can have it.
      if (!shown.has(id) && !sent.has(id)) return { status: 'same' };
      const versions = {
        have: shown.get(id) ?? NO_VERSION,
        known: held.get(id) ?? 0,
        keptAfter: keptAfter.get(id) ?? 0
      };
      const found = await checkBeforeSave(id, versions, silentRelays, again, asked).catch(
        (error): ListCheck => {
          console.error('[GroceryStore] Failed to check for a newer list:', error);
          return { status: 'unavailable' };
        }
      );
      // Dinner changes put one on screen meanwhile: what was found may be older than that,
      // and the signer would be asked twice.
      const replaced = startedIn === generation && shown.has(id) && shown.get(id) !== versions.have;
      return replaced && found.status !== 'unavailable' ? look(asked) : found;
    }
    const open = async (found: ListCheck | FoundList) =>
      found.status === 'found' ? found.open() : found;

    let newest: ListCheck | null = null;
    let changedMeanwhile = 0;
    while (tracker.isDirty(id)) {
      newest ??= await open(await look());
      if (await deletedElsewhere()) return;
      if (!stillHere() || !takeNewest(id, newest)) return;
      newest = null;
      // What was just taken in may be a save from here that replaced it on relays.
      takeFound(id);
      // Everything changed here was already there.
      if (!tracker.isDirty(id)) break;

      const done = tracker.mark(id);
      const list = listOf(id)!;
      const version = shown.get(id) ?? NO_VERSION;
      const replaces = Math.max(version.at, held.get(id) ?? 0, keptAfter.get(id) ?? 0);
      const earlier = sent.get(id) ?? NONE_SENT;
      let save = signed.get(id);
      const tooOld = !!again && !!save && Date.now() - save.at > SIGNED_KEPT_MS;
      if (save?.list !== list || tooOld || (save.event.created_at ?? 0) <= replaces) {
        try {
          const after = Math.max(replaces, ...earlier.map((s) => s.at));
          const event = await signGroceryList(list, { pubkey, after });
          save = { event, list, at: Date.now() };
        } catch (error) {
          console.error('[GroceryStore] Failed to sign list:', error);
          if (stillHere()) notSaved(id, 'refused');
          return;
        }
        if (!stillHere()) return;
        signed.set(id, save);
        keepUnsaved();
        if (get(notices)[id]?.signingAgain) setNotice(id, null);
      }

      const { event } = save;
      const now = { at: event.created_at ?? 0, id: event.id };
      const result = await inTurn(pubkey, listIdToDTag(id), async (asked) => {
        // A signer can take minutes, and so can a turn: one may have been saved
        // somewhere else since.
        const found = await look(asked);
        if (!stillHere()) return 'stopped';
        // Dinner changes may have put one on screen too: what was signed is without it.
        const replaced = (shown.get(id) ?? NO_VERSION) !== version;
        if (found.status !== 'same' || replaced || (held.get(id) ?? 0) > version.at) return found;

        if ((await deletedElsewhere()) || !stillHere()) return 'stopped';
        if (!earlier.some((s) => s.id === now.id)) {
          const sending = { ...sentList({ id: now.id, list }, bases.get(id), earlier), at: now.at };
          sent.set(id, [...earlier, sending]);
          unconfirmed.set(id, [...(unconfirmed.get(id) ?? []), sending]);
          keepUnsaved();
        }
        try {
          await publishGroceryList(id, event, pubkey);
        } catch (error) {
          console.error('[GroceryStore] Failed to publish list:', error);
          return 'failed';
        }
        tellTabs(event);
        return 'sent';
      });
      if (startedIn !== generation || result === 'stopped') return;
      if (result === 'failed') {
        if (!stillHere()) return;
        // A relay may have what was sent, and then only this tab has the one a load found.
        takeFound(id);
        if (tracker.isDirty(id)) return void notSaved(id, 'unconfirmed');
        // That one was saved on top of this edit, so everything is saved.
        break;
      }
      if (result !== 'sent') {
        newest = await open(result);
        if (!stillHere()) return;
        // Drop what was signed and start from the newer one, but only once.
        if (newest.status === 'newer' && ++changedMeanwhile === 2) {
          return void notSaved(id, 'changed');
        }
        if (newest.status === 'newer' && signerAsks()) setNotice(id, { signingAgain: true });
        continue;
      }
      changedMeanwhile = 0;
      // One that couldn't be unlocked, found since the last check. Relays keep that one.
      if ((held.get(id) ?? 0) > now.at) {
        if (stillHere()) notSaved(id, 'locked');
        return;
      }
      const other = foundMeanwhile.get(id);
      const isNewest = (v: ListVersion) =>
        isNewerVersion(v, now) && isNewerVersion(v, shown.get(id) ?? NO_VERSION);
      if (other && stillHere() && isMissed(id, other.version) && isNewest(other.version)) {
        // Relays keep that one: the changes here have to go on top of it.
        foundMeanwhile.delete(id);
        newest = other;
        continue;
      }
      done();
      // Not over a newer one that Dinner changes put on screen meanwhile.
      if (!isNewerVersion(shown.get(id) ?? NO_VERSION, now)) {
        shown.set(id, now);
        bases.set(id, list);
      }
      unconfirmed.delete(id);
      signed.delete(id);
      tracker.sawVersion(id, now.at);
      // Relays keep what was just sent, without that one's changes: those go on top.
      takeFound(id);
      unsavedChanged();
    }
    if (stillHere()) finished(id);
  }

  /** Save every edit that's waiting. They start together: the page may be closing. */
  async function flushPendingSaves(): Promise<void> {
    const waiting = [...saveTimers.keys()];
    clearAllTimers();
    await Promise.all(waiting.map(saveEdits));
  }

  let stopWatching: (() => void) | null = null;
  const watch = () =>
    watchPage({
      // A failed save isn't tried again here.
      hidden: () => void flushPendingSaves(),
      closing() {
        kept?.leave();
        void flushPendingSaves();
      },
      broughtBack() {
        kept?.back();
        // Another tab may have picked them up meanwhile.
        lastKept.clear();
        keepUnsaved();
      },
      // Maybe from signing out in another tab.
      looking() {
        if (unsavedLists().length) void deletedElsewhere();
      },
      online: retryUnsaved
    });

  /** Forget everything about a list that's no longer here. */
  function forget(ids: readonly string[]): void {
    for (const id of ids) {
      cancelTimer(id);
      resends.stop(id);
      tracker.mark(id)();
      // Another tab's changes to it are still that tab's.
      borrowed.delete(id);
      setNotice(id, null);
      for (const map of perList) map.delete(id);
    }
    update((s) => ({ ...s, lists: s.lists.filter((list) => !ids.includes(list.id)) }));
    ids.forEach(putBackNext);
  }

  /**
   * Clear all save timers
   */
  function clearAllTimers(): void {
    for (const timer of saveTimers.values()) {
      clearTimeout(timer);
    }
    saveTimers.clear();
  }

  /** What to show after a load: what was found, plus anything it can't speak for. */
  function mergeLoaded(
    current: GroceryList[],
    found: GroceryListEvent[],
    before: ReadonlyMap<string, number>,
    complete: boolean
  ): GroceryList[] {
    const byId = new Map(found.map((entry) => [entry.list.id, entry.list]));
    const foundAt = new Map(found.map((entry) => [entry.list.id, entry.event.created_at ?? 0]));
    const keep = current.filter(({ id }) => {
      if (tracker.isDirty(id)) return true;
      const loadedAt = foundAt.get(id);
      // Saved, or put in place by Dinner changes, since relays sent this one.
      if (loadedAt !== undefined) return loadedAt < tracker.version(id);
      if (locked.has(id)) return true;
      // Only a complete load can show a list was deleted elsewhere, and only
      // if the list was here, as it is now, before the load started.
      return !complete || before.get(id) !== tracker.adoptions(id);
    });
    for (const list of keep) byId.set(list.id, list);
    return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /**
   * Clear the store (call on logout). `isDeleting`: the cook is signing out, and chose
   * to delete what isn't saved.
   */
  function clear(isDeleting = false): void {
    generation += 1;
    // What's kept stays for this account. Signing out deletes it (sessionCleanup).
    void kept?.end(isDeleting);
    kept = null;
    puttingBack.clear();
    clearAllTimers();
    tracker.clear();
    resends.clear();
    for (const map of [...perList, saving, borrowed, lastKept, keptWaiting]) map.clear();
    deleting.clear();
    retrying.clear();
    editing = false;
    notices.set({});
    saveStatus.clear();
    leaveWarning.stop();
    silentRelays.clear();
    loading = null;
    locked = new Map();
    askedAgain = false;
    withoutLocked.clear();
    removedEarly.clear();
    earlySync = Promise.resolve();
    set({
      lists: [],
      loading: false,
      initialized: false,
      loadFailed: false,
      locked: [],
      lockedWhy: null,
      canSkipLocked: false,
      error: null,
      saving: false,
      lastSaved: null
    });
  }

  const store = {
    subscribe,

    /**
     * Load all grocery lists from Nostr. When relays don't answer, the lists
     * already here stay and `loadFailed` is set. `tap`: the cook tapped Try again.
     */
    async load(tap?: ListTap): Promise<void> {
      if (!get(dinnerChangesFlag)) return this.fetchLists(tap);
      // The one in progress won't ask the signer again, so a tap needs its own.
      while (tap && loading) await loading;
      // A second fetch finishing later would undo what the first one's lists were edited to.
      if (!loading) {
        const started = this.fetchLists(tap).finally(() => {
          if (loading === started) loading = null;
        });
        loading = started;
      }
      return loading;
    },

    async fetchLists(tap?: ListTap): Promise<void> {
      if (!browser) return;

      const pubkey = get(userPublickey);
      if (!pubkey) {
        update(s => ({ 
          ...s, 
          lists: [],
          initialized: true,
          error: 'Not logged in'
        }));
        return;
      }

      update(s => ({ ...s, loading: true, error: null }));
      // Not the unsaved ones: relays may be read before those are saved.
      const before = new Map(
        get({ subscribe })
          .lists.filter((list) => !tracker.isDirty(list.id))
          .map((list) => [list.id, tracker.adoptions(list.id)])
      );
      const startedIn = generation;
      await puttingBack.start();
      if (startedIn !== generation) return;

      let result: Awaited<ReturnType<typeof fetchGroceryLists>> = {
        lists: [],
        complete: false,
        foundRecords: false,
        locked: []
      };
      try {
        result = await fetchGroceryLists(tap);
      } catch (error) {
        console.error('[GroceryStore] Failed to load lists:', error);
      }
      // Signed out or switched account meanwhile: these aren't this cook's lists.
      if (get(userPublickey) !== pubkey) return;

      for (const { list, event } of result.lists) tracker.sawVersion(list.id, event.created_at);
      // A saved list is on screen, so relays holding nothing at all from this
      // cook aren't the ones that store it.
      const contradicted = !result.foundRecords && [...before.keys()].some((id) => !tracker.isDirty(id));
      const complete = result.complete && !contradicted;

      const unlocked = new Set(result.lists.map((entry) => entry.list.id));
      // An incomplete load can't show that a locked list is gone.
      locked = new Map(complete ? [] : [...locked].filter(([id]) => !unlocked.has(id)));
      for (const { id, createdAt } of result.locked) locked.set(id, createdAt);
      const connected = isSignerConnected(pubkey);
      for (const { id, createdAt } of result.locked) {
        if (createdAt > (shown.get(id)?.at ?? 0)) {
          held.set(id, Math.max(createdAt, held.get(id) ?? 0));
        }
      }
      // The cook's unsaved changes go on top of anything newer. A save under way does that itself.
      for (const { list, event } of result.lists) {
        const version = { at: event.created_at ?? 0, id: event.id };
        const here = shown.get(list.id);
        if (!here) continue;
        if (saving.has(list.id) || (isNewerVersion(here, version) && !deleting.has(list.id))) {
          noteFound(list.id, { status: 'newer', list, version });
          // If a save from here replaced it on relays, its changes are saved again.
          if (!saving.has(list.id)) takeFound(list.id);
          continue;
        }
        if (!tracker.isDirty(list.id) || !isNewerVersion(version, here)) continue;
        takeNewest(list.id, { status: 'newer', list, version });
        // It already had every change made here, so no save will follow.
        if (!tracker.isDirty(list.id)) finished(list.id);
      }
      update(s => {
        const lists = mergeLoaded(s.lists, result.lists, before, complete);
        for (const { list, event } of result.lists) {
          if (!lists.includes(list)) continue;
          const version = { at: event.created_at ?? 0, id: event.id };
          shown.set(list.id, version);
          bases.set(list.id, list);
          nowIn(list.id, version, list);
        }
        // One on screen stays there, so it isn't missing.
        const missing = [...locked.keys()].filter((id) => !lists.some((l) => l.id === id));
        // The choice was about these lists only: a new one, or one unlocked since, ends it.
        if (missing.length !== s.locked.length || missing.some((id) => !s.locked.includes(id))) {
          withoutLocked.clear();
          askedAgain = false;
        }
        // Not if it ended, because something else was declined, before it asked about any.
        if (tap && !tap.listId && complete && connected && (tap.again.asked.size || !isOver(tap.again))) {
          askedAgain = true;
        }
        return {
          ...s,
          lists,
          loading: false,
          // Without a signer the lists were never tried, so the next visit loads again.
          initialized: s.initialized || (complete && (!locked.size || connected)),
          loadFailed: !complete || locked.size > 0,
          locked: missing,
          lockedWhy: !complete || !missing.length ? null : connected ? 'list' : 'signer',
          canSkipLocked: complete && connected && missing.length > 0 && askedAgain
        };
      });
      // Meals taken off a plan before now. After a failed load they wait for the next one.
      if (complete) {
        for (const [weekId, { plan, removed }] of removedEarly) dropRemoved(weekId, plan, removed);
        removedEarly.clear();
      }
      unsavedChanged();
      retryUnsaved();
    },

    /**
     * Do this one thing, for this one week, without the lists that can't be
     * unlocked. They're never changed. Lasts until the page is reloaded, another
     * account signs in, or a load finds different ones locked.
     */
    continueWithoutLocked(action: WithoutLocked, weekId: string): void {
      if (get({ subscribe }).canSkipLocked) withoutLocked.add(`${action}:${weekId}`);
    },

    continuesWithoutLocked: (action: WithoutLocked, weekId: string): boolean =>
      withoutLocked.has(`${action}:${weekId}`),

    /** No list was found for this week, and one that couldn't be unlocked may be it. */
    mayBeLocked(weekId: string): boolean {
      return (
        get({ subscribe }).locked.length > 0 &&
        !this.continuesWithoutLocked('new-list', weekId) &&
        !this.findListForWeek(weekId)
      );
    },

    /**
     * Makes sure it's known whether this week has a list, loading again if
     * it isn't. Throws when it still can't be: a second one could be made.
     * `again`: the cook tapped Try again.
     */
    async readyForWeek(weekId: string, again?: AskAgain): Promise<void> {
      if (!get({ subscribe }).initialized || this.mayBeLocked(weekId)) {
        await this.load(again && { again });
      }
      if (!get({ subscribe }).initialized) throw new Error('Grocery lists not loaded');
      if (this.mayBeLocked(weekId)) throw new LockedListError();
    },

    /** Try again, on a list whose changes weren't saved. */
    async retrySave(listId: string, again: AskAgain): Promise<void> {
      taps.set(listId, again);
      cancelTimer(listId);
      resends.stop(listId);
      retrying.add(listId);
      unsavedChanged();
      await saveEdits(listId);
    },

    /** Save a list that was deleted somewhere else, as it is here. */
    async keepDeleted(listId: string, again: AskAgain): Promise<void> {
      keptAfter.set(listId, deletedAt.get(listId) ?? 0);
      await this.retrySave(listId, again);
    },

    /**
     * Take a list that was deleted somewhere else off this device, with its
     * unsaved changes. Publishes nothing.
     */
    removeDeleted(listId: string): void {
      if (get(notices)[listId]?.why === 'deleted' && !saving.has(listId)) forget([listId]);
    },

    /** The cook has read which items were kept. */
    dismissKept: (listId: string): void => setNotice(listId, null),

    /** What to say about each list's last save, by list id. */
    notices: { subscribe: notices.subscribe },

    /** Which lists are still unsaved, whichever page is on screen. */
    saveStatus: { subscribe: saveStatus.subscribe },

    /** My Kitchen opened: put back what an earlier visit couldn't send, and send it. */
    putBackKept: puttingBack.start,

    /**
     * Before signing out: whether any change isn't saved, kept from an earlier visit or
     * in another tab included, and how many kept copies can't be opened. Sends nothing.
     */
    async unsent(): Promise<{ unsaved: boolean; unopened: number }> {
      const found = await readKept(get(userPublickey), 'grocery', parseKeptList).catch((error) => {
        // There may be some, so signing out asks first.
        console.warn('[GroceryStore] Could not read kept changes:', error);
        return { copies: [], unopened: 1 };
      });
      const elsewhere = found.copies.some((copy) => !kept?.has(copy));
      return { unsaved: elsewhere || unsavedLists().length > 0, unopened: found.unopened };
    },

    /**
     * The cook asked to save everything before signing out, so other tabs' changes are
     * saved from here too. Resolves once each save worked or has a notice saying why not.
     */
    async saveEverything(): Promise<void> {
      // Another tab's changes may have been made since: those weren't deleted.
      await deletedElsewhere();
      const startedIn = generation;
      await puttingBack.start();
      const auth = await whenSessionRestored();
      if (startedIn !== generation) return;
      if (isSignedIn(auth)) {
        const found = await readKept(get(userPublickey), 'grocery', parseKeptList).catch(
          // This tab's own can still be saved.
          () => null
        );
        if (startedIn !== generation) return;
        const waiting = [...keptWaiting.values(), ...borrowed.values()].flat();
        for (const copy of found?.copies ?? []) {
          if (keptHere().has(copy) || waiting.some((w) => w.id === copy.id)) continue;
          fromOpenTab.add(copy);
          putBack(copy);
        }
      }
      for (const id of [...keptWaiting.keys()]) putBackNext(id);
      for (const id of unsavedIds()) taps.set(id, askAgain());
      let ids = unsavedIds();
      while (ids.length && startedIn === generation) {
        // One that's still saving goes on by itself, or the signer would be asked twice.
        ids.filter((id) => !saving.has(id)).forEach((id) => retrying.add(id));
        unsavedChanged();
        await Promise.all(ids.map(saveEdits));
        // Kept changes whose turn came, and edits made meanwhile.
        ids = unsavedIds().filter((id) => !get(notices)[id]?.why && !deleting.has(id));
      }
      for (const [id, copy] of [...borrowed]) {
        // It may be trying again by itself.
        await saving.get(id);
        if (startedIn !== generation) return;
        if (borrowed.get(id) === copy) giveBack(id, copy);
      }
      for (const [id, copies] of [...keptWaiting]) {
        keptWaiting.set(
          id,
          copies.filter((copy) => !fromOpenTab.has(copy))
        );
        putBackNext(id);
      }
    },

    /**
     * Refresh lists from Nostr
     */
    async refresh(): Promise<void> {
      return this.load();
    },

    /**
     * Add a new grocery list
     */
    async addList(title: string = 'New List'): Promise<GroceryList> {
      assertNotOutOfDate();
      const newList = createEmptyList(title);

      // Add to local state immediately
      update(s => ({
        ...s,
        lists: [newList, ...s.lists],
        error: null
      }));

      // Saved now, without waiting for more edits.
      tracker.edited(newList.id);
      unsavedChanged();
      await saveEdits(newList.id);
      return newList;
    },

    /**
     * Update a list's metadata (title, notes)
     */
    updateList(
      listId: string, 
      updates: Partial<Pick<GroceryList, 'title' | 'notes' | 'recipeLinks' | 'pantryCovered' | 'pantryOverrides' | 'sourceWeekId' | 'stats' | 'unresolvedRecipes'>>
    ): void {
      if (isOutOfDate()) return;
      update(s => {
        const lists = s.lists.map(list => {
          if (list.id !== listId) return list;
          
          const updatedList: GroceryList = {
            ...list,
            ...updates,
            updatedAt: Math.floor(Date.now() / 1000)
          };
          
          // Schedule debounced save
          scheduleSave(updatedList.id);
          
          return updatedList;
        });

        return { ...s, lists };
      });
    },

    /**
     * Deletes these lists, all or none, but only the versions the cook is
     * looking at. `retry`: Try again was tapped after a delete was stopped, so it
     * deletes only what was confirmed then.
     */
    async deleteLists(
      listIds: readonly string[],
      retry?: { confirmed: ConfirmedDelete; again: AskAgain }
    ): Promise<DeleteResult> {
      const ids = [...new Set((retry?.confirmed.ids ?? listIds).filter(Boolean))];
      if (!ids.length) return { deleted: true };
      const pubkey = get(userPublickey);
      const onScreen = (id: string) => get({ subscribe }).lists.find((list) => list.id === id);
      // Copied before any waiting, when a load could bring in versions the cook hasn't seen.
      const confirmed: ConfirmedDelete = retry?.confirmed ?? {
        ids,
        versions: new Map([...shown].filter(([id]) => ids.includes(id))),
        titles: new Map(ids.map((id) => [id, onScreen(id)?.title ?? '']))
      };

      // An edit waiting to be saved would bring a list back. One being saved is waited for.
      const waiting = ids.filter(cancelTimer);
      ids.forEach((id) => deleting.add(id));
      await Promise.all(ids.map((id) => tracker.settle(id, async () => {})));

      // The name to look for now, or the one the cook chose if it's no longer there.
      const title = (id: string) =>
        (onScreen(id)?.title ?? confirmed.titles.get(id)) || 'Grocery List';
      const stop = (stopped: DeleteStopped): DeleteResult => {
        ids.forEach((id) => deleting.delete(id));
        if (get(userPublickey) === pubkey) {
          waiting.filter(listOf).forEach(startTimer);
          retryUnsaved();
          ids.forEach(putBackNext);
        }
        return { deleted: false, stopped, confirmed };
      };

      const found = await checkBeforeDelete(confirmed, silentRelays, retry?.again).catch(
        (error) => {
          console.error('[GroceryStore] Failed to check lists before deleting:', error);
          return null;
        }
      );
      if (!found || get(userPublickey) !== pubkey) return stop({ why: 'unchecked' });
      // So an edit that's still here can't be saved over it.
      for (const [id, at] of found.locked) held.set(id, at);
      if (found.newer.length || found.locked.size) {
        // Put the latest version on screen. A load already under way may have missed it.
        if (found.newer.length) {
          await loading;
          await this.load();
        }
        return stop({
          why: 'lists',
          newer: found.newer.map(title),
          locked: [...found.locked.keys()].map(title)
        });
      }

      let deletion;
      try {
        deletion = await signGroceryDeletion(confirmed, pubkey);
      } catch (error) {
        console.error('[GroceryStore] Failed to sign the deletion:', error);
        return stop({ why: 'refused' });
      }
      try {
        if (deletion) await publishGroceryDeletion(deletion);
      } catch (error) {
        console.error('[GroceryStore] Failed to publish the deletion:', error);
        return stop({ why: 'unconfirmed' });
      }
      ids.forEach((id) => deleting.delete(id));
      if (get(userPublickey) === pubkey) forget(ids);
      return { deleted: true };
    },

    /**
     * Add an item to a list
     */
    addItem(
      listId: string,
      name: string,
      quantity: string = '',
      category?: GroceryCategory,
      recipeId?: string
    ): GroceryItem {
      assertNotOutOfDate();
      const inferredCategory = canonicalizeGroceryCategory(category, name);
      const newItem = createGroceryItem(name, quantity, inferredCategory, recipeId, {
        origin: recipeId ? 'recipe' : 'manual',
        normalizedName: groceryConsolidationKey(name)
      });

      update(s => {
        const lists = s.lists.map(list => {
          if (list.id !== listId) return list;
          
          const updatedList: GroceryList = {
            ...list,
            items: [...list.items, newItem],
            updatedAt: Math.floor(Date.now() / 1000)
          };
          
          // Schedule debounced save
          scheduleSave(updatedList.id);
          
          return updatedList;
        });

        return { ...s, lists };
      });

      return newItem;
    },

    /**
     * Move a pantry-covered ingredient onto the shopping list.
     * The user decided they don't have enough of it.
     */
    addPantryCoveredToList(listId: string, index: number): GroceryItem | null {
      if (isOutOfDate()) return null;
      let added: GroceryItem | null = null;

      update((s) => {
        const lists = s.lists.map((list) => {
          if (list.id !== listId) return list;
          const result = movePantryCoveredToList(toSnapshot(list), index);
          added = result.added as GroceryItem | null;
          if (!added) return list;
          scheduleSave(listId);
          return fromSnapshot(result.list, list);
        });

        return { ...s, lists };
      });

      return added;
    },

    /**
     * Reverse a pantry override: take the item off the shopping list
     * and put it back under Already in My Kitchen.
     */
    returnPantryOverride(listId: string, itemId: string): void {
      if (isOutOfDate()) return;
      update((s) => {
        const lists = s.lists.map((list) => {
          if (list.id !== listId) return list;
          const next = fromSnapshot(returnOverrideToPantry(toSnapshot(list), itemId), list);
          scheduleSave(listId);
          return next;
        });
        return { ...s, lists };
      });
    },

    /**
     * Record recipe ingredients that were skipped because they matched
     * the pantry. Existing pantryCovered rows are kept.
     */
    appendPantryCovered(listId: string, items: PantryCoveredItem[]): void {
      if (isOutOfDate()) return;
      if (!items.length) return;
      update((s) => {
        const lists = s.lists.map((list) => {
          if (list.id !== listId) return list;
          return {
            ...list,
            pantryCovered: [...(list.pantryCovered || []), ...items],
            updatedAt: Math.floor(Date.now() / 1000)
          };
        });
        scheduleSave(listId);
        return { ...s, lists };
      });
    },

    /**
     * Update an item in a list
     */
    updateItem(
      listId: string,
      itemId: string,
      updates: Partial<Omit<GroceryItem, 'id' | 'addedAt'>>
    ): void {
      if (isOutOfDate()) return;
      update(s => {
        const lists = s.lists.map(list => {
          if (list.id !== listId) return list;
          
          const items = list.items.map(item => {
            if (item.id !== itemId) return item;
            return editGroceryItem<GroceryItem>(item, updates);
          });
          
          const updatedList: GroceryList = {
            ...list,
            items,
            updatedAt: Math.floor(Date.now() / 1000)
          };
          
          // Schedule debounced save
          scheduleSave(updatedList.id);
          
          return updatedList;
        });

        return { ...s, lists };
      });
    },

    /**
     * Toggle an item's checked state
     */
    toggleItem(listId: string, itemId: string): void {
      if (isOutOfDate()) return;
      update(s => {
        const lists = s.lists.map(list => {
          if (list.id !== listId) return list;
          
          const items = list.items.map(item => {
            if (item.id !== itemId) return item;
            return { ...item, checked: !item.checked };
          });
          
          const updatedList: GroceryList = {
            ...list,
            items,
            updatedAt: Math.floor(Date.now() / 1000)
          };
          
          // Schedule debounced save
          scheduleSave(updatedList.id);
          
          return updatedList;
        });

        return { ...s, lists };
      });
    },

    /**
     * Remove an item from a list
     */
    removeItem(listId: string, itemId: string): void {
      if (isOutOfDate()) return;
      update(s => {
        const lists = s.lists.map(list => {
          if (list.id !== listId) return list;
          const next = fromSnapshot(removeGroceryItemFromList(toSnapshot(list), itemId), list);
          scheduleSave(listId);
          return next;
        });

        return { ...s, lists };
      });
    },

    /**
     * Reorder an item within a category
     */
    reorderItem(listId: string, category: GroceryCategory, oldIndex: number, newIndex: number): void {
      if (isOutOfDate()) return;
      if (oldIndex === newIndex) return;

      const aisle = canonicalizeGroceryCategory(category);

      update(s => {
        const lists = s.lists.map(list => {
          if (list.id !== listId) return list;

          const categoryItemIndices: number[] = [];
          list.items.forEach((item, idx) => {
            if (canonicalizeGroceryCategory(item.category, item.name) === aisle) {
              categoryItemIndices.push(idx);
            }
          });

          if (oldIndex < 0 || oldIndex >= categoryItemIndices.length) return list;
          if (newIndex < 0 || newIndex >= categoryItemIndices.length) return list;

          const actualOldIndex = categoryItemIndices[oldIndex];
          const actualNewIndex = categoryItemIndices[newIndex];
          const newItems = [...list.items];
          const [movedItem] = newItems.splice(actualOldIndex, 1);

          const insertAt = actualOldIndex < actualNewIndex ? actualNewIndex - 1 : actualNewIndex;
          newItems.splice(insertAt, 0, movedItem);

          const updatedList: GroceryList = {
            ...list,
            items: newItems,
            updatedAt: Math.floor(Date.now() / 1000)
          };

          scheduleSave(updatedList.id);

          return updatedList;
        });

        return { ...s, lists };
      });
    },

    /**
     * Clear all checked items from a list
     */
    clearCheckedItems(listId: string): void {
      if (isOutOfDate()) return;
      update(s => {
        const lists = s.lists.map(list => {
          if (list.id !== listId) return list;
          
          const updatedList: GroceryList = {
            ...list,
            items: list.items.filter(item => !item.checked),
            updatedAt: Math.floor(Date.now() / 1000)
          };
          
          // Schedule debounced save
          scheduleSave(updatedList.id);
          
          return updatedList;
        });

        return { ...s, lists };
      });
    },

    /**
     * Add a recipe link to a list
     */
    addRecipeLink(listId: string, recipeATag: string): void {
      assertNotOutOfDate();
      update(s => {
        const lists = s.lists.map(list => {
          if (list.id !== listId) return list;
          
          // Don't add duplicate links
          if (list.recipeLinks.includes(recipeATag)) {
            return list;
          }
          
          const updatedList: GroceryList = {
            ...list,
            recipeLinks: [...list.recipeLinks, recipeATag],
            updatedAt: Math.floor(Date.now() / 1000)
          };
          
          // Schedule debounced save
          scheduleSave(updatedList.id);
          
          return updatedList;
        });

        return { ...s, lists };
      });
    },

    /**
     * Remove a recipe link from a list
     */
    removeRecipeLink(listId: string, recipeATag: string): void {
      if (isOutOfDate()) return;
      update(s => {
        const lists = s.lists.map(list => {
          if (list.id !== listId) return list;
          
          const updatedList: GroceryList = {
            ...list,
            recipeLinks: list.recipeLinks.filter(link => link !== recipeATag),
            updatedAt: Math.floor(Date.now() / 1000)
          };
          
          // Schedule debounced save
          scheduleSave(updatedList.id);
          
          return updatedList;
        });

        return { ...s, lists };
      });
    },

    /**
     * Replace recipe-derived items from a meal-plan snapshot. Manual
     * items and checked state are preserved. Adding the same week twice
     * updates the existing list instead of doubling quantities.
     */
    applySnapshot(listId: string, snapshot: GrocerySnapshot): void {
      assertNotOutOfDate();
      update((s) => {
        const lists = s.lists.map((list) => {
          if (list.id !== listId) return list;
          const next = fromSnapshot(applySnapshotToList(toSnapshot(list), snapshot), list);
          scheduleSave(listId);
          return next;
        });
        return { ...s, lists };
      });
    },

    /**
     * Find the grocery list generated for a meal-plan week, if any.
     */
    findListForWeek(weekId: string): GroceryList | undefined {
      const state = get({ subscribe });
      return (
        state.lists.find((list) => list.sourceWeekId === weekId) ||
        state.lists.find((list) => list.title === `Groceries — ${weekDisplayRange(weekId)}`)
      );
    },

    /**
     * Create or update the grocery list for a planned week.
     */
    async applyOrCreateWeekList(weekId: string, snapshot: GrocerySnapshot): Promise<GroceryList> {
      assertNotOutOfDate();
      const existing = this.findListForWeek(weekId);
      if (existing) {
        this.applySnapshot(existing.id, { ...snapshot, sourceWeekId: weekId });
        const updated = get({ subscribe }).lists.find((list) => list.id === existing.id);
        return updated || existing;
      }

      if (this.mayBeLocked(weekId)) throw new LockedListError();

      const newList = createEmptyList(`Groceries — ${weekDisplayRange(weekId)}`, { sourceWeekId: weekId });
      const populated = fromSnapshot(
        applySnapshotToList(toSnapshot(newList), { ...snapshot, sourceWeekId: weekId }),
        newList
      );

      update((s) => ({
        ...s,
        lists: [populated, ...s.lists],
        error: null
      }));

      tracker.edited(populated.id);
      unsavedChanged();
      await saveEdits(populated.id);
      return populated;
    },

    mergeRequirements(
      listId: string,
      requirements: GroceryRequirement[],
      pantryCovered: GroceryRequirement[] = []
    ): void {
      assertNotOutOfDate();
      update((s) => {
        const lists = s.lists.map((list) => {
          if (list.id !== listId) return list;
          const next = fromSnapshot(
            mergeRequirementsIntoList(toSnapshot(list), requirements, pantryCovered),
            list
          );
          scheduleSave(listId);
          return next;
        });
        return { ...s, lists };
      });
    },

    /**
     * Recalculate recipe-derived quantities after the meal plan changes.
     * Manual items are not touched. With Dinner changes on, only the meals
     * the edit took off the plan (`before`) lose their items, so opening a
     * list, with no edit behind it, removes nothing.
     */
    syncMealPlanSources(weekId: string, plan: MealPlan, before?: MealPlan): void {
      if (isOutOfDate()) return;
      if (get(dinnerChangesFlag)) {
        const removed = before ? removedMealPlanSourceKeys(before, plan) : new Set<string>();
        const early = removedEarly.get(weekId);
        if (get({ subscribe }).initialized) {
          if (removed.size) dropRemoved(weekId, plan, removed);
          return;
        }
        if (!removed.size && !early) return;
        // The lists aren't loaded yet, so load them and then drop what this edit removed.
        const all = new Set([...(early?.removed ?? []), ...removed]);
        for (const key of liveMealPlanSourceKeys(plan)) all.delete(key);
        removedEarly.set(weekId, { plan, removed: all });
        earlySync = this.load();
        return;
      }
      update((s) => {
        let changed = false;
        const lists = s.lists.map((list) => {
          if (list.sourceWeekId !== weekId) return list;
          const next = fromSnapshot(dropStaleSourcesFromList(toSnapshot(list), plan), list);
          // Opening the list isn't an edit.
          if (sameList(next, list)) return list;
          changed = true;
          scheduleSave(list.id);
          return next;
        });
        return changed ? { ...s, lists } : s;
      });
    },

    // ── Dinner changes ──

    /** Waits for planner edits made before the lists were loaded to reach them. */
    settleSync: (): Promise<void> => earlySync,

    /** Save any pending edit to this list now. False when it couldn't be saved. */
    async settle(listId: string): Promise<boolean> {
      cancelTimer(listId);
      return tracker.settle(listId, () => saveEdits(listId));
    },

    /** Does this list have an edit that isn't saved? */
    hasUnsavedEdit: (listId: string): boolean => tracker.isDirty(listId),

    /** Date (seconds) of the newest version of this list seen here, or 0. */
    knownVersion: (listId: string): number => tracker.version(listId),

    /**
     * Show a version already on relays, without saving anything. Not one older than what's
     * here. `over`: the version it was saved over, if Dinner changes saved it just now.
     */
    adopt(list: GroceryList, createdAt: number, over?: { list: GroceryList; at: number }): void {
      if (listOf(list.id) && (shown.get(list.id)?.at ?? 0) > createdAt) return;
      tracker.adopted(list.id);
      tracker.sawVersion(list.id, createdAt);
      const version = { at: createdAt, id: '' };
      // A save from here: another device's version may be missing in it. If it went over an
      // earlier one from here, it's without what that one missed, too.
      const origin = origins.get(list.id);
      const asOurs = () => {
        if (!over) return;
        const replaced = { at: over.at, id: '' };
        if (!isOurs(list.id, replaced)) {
          origins.set(list.id, { version: replaced, list: over.list });
        } else if (origin) origins.set(list.id, origin);
        else origins.delete(list.id);
        const earlier = sent.get(list.id) ?? NONE_SENT;
        const save = { ...sentList({ id: '', list }, over.list, earlier), at: createdAt };
        sent.set(list.id, [...earlier, save]);
      };
      // Edited since that version was read: the edit goes on top, and is saved as usual.
      if (tracker.isDirty(list.id) && listOf(list.id)) {
        takeNewest(list.id, { status: 'newer', list, version });
        asOurs();
        // A save under way is without this version, so there's more to save after it.
        if (saving.has(list.id)) tracker.edited(list.id);
        return unsavedChanged();
      }
      shown.set(list.id, version);
      bases.set(list.id, list);
      nowIn(list.id, version, list);
      asOurs();
      update((s) => ({
        ...s,
        lists: s.lists.some((l) => l.id === list.id)
          ? s.lists.map((l) => (l.id === list.id ? list : l))
          : [list, ...s.lists]
      }));
    },

    /**
     * Force save all pending changes immediately
     */
    async saveNow(): Promise<void> {
      await flushPendingSaves();
    },

    clear,

    /**
     * Initialize the store and set up pubkey change listener
     */
    init(): void {
      if (!browser) return;

      // Clean up any existing subscription
      if (pubkeyUnsubscribe) {
        pubkeyUnsubscribe();
      }

      // Subscribe to pubkey changes to clear store on logout
      let previous = get(userPublickey);
      pubkeyUnsubscribe = userPublickey.subscribe(pubkey => {
        // Logged out, or switched account. Loads keep the lists that are
        // here, so another cook's must not be.
        if (!pubkey || (previous && pubkey !== previous)) {
          this.clear();
        }
        previous = pubkey;
      });

      stopWatching?.();
      stopWatching = watch();

      registerMealPlanGrocerySync((weekId, plan, before) => {
        this.syncMealPlanSources(weekId, plan, before);
      });
    },

    /**
     * Cleanup subscriptions
     */
    destroy(): void {
      clearAllTimers();
      registerMealPlanGrocerySync(null);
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

// ═══════════════════════════════════════════════════════════════
// SINGLETON EXPORT
// ═══════════════════════════════════════════════════════════════

export const groceryStore = createGroceryStore();

// Initialize on import (browser only)
if (browser) {
  groceryStore.init();
}

// ═══════════════════════════════════════════════════════════════
// DERIVED STORES
// ═══════════════════════════════════════════════════════════════

/**
 * Derived store: just the lists array
 */
export const groceryLists = derived(groceryStore, $store => $store.lists);

/**
 * Derived store: loading state
 */
export const groceryLoading = derived(groceryStore, $store => $store.loading);

/**
 * Derived store: saving state
 */
export const grocerySaving = derived(groceryStore, $store => $store.saving);

/**
 * Derived store: initialized state
 */
export const groceryInitialized = derived(groceryStore, $store => $store.initialized);

/**
 * Derived store: the last load couldn't confirm it found every list
 */
export const groceryLoadFailed = derived(groceryStore, $store => $store.loadFailed);

/** Lists that exist but couldn't be unlocked. */
export const groceryLocked = derived(groceryStore, $store => $store.locked);

/**
 * Derived store: total item count across all lists
 */
export const totalGroceryItems = derived(groceryStore, $store => 
  $store.lists.reduce((total, list) => total + list.items.length, 0)
);

/**
 * Derived store: total unchecked items across all lists
 */
export const uncheckedGroceryItems = derived(groceryStore, $store =>
  $store.lists.reduce(
    (total, list) => total + list.items.filter(item => !item.checked).length,
    0
  )
);

/**
 * Get a specific list by ID (reactive)
 */
export function getGroceryList(listId: string) {
  return derived(groceryStore, $store => 
    $store.lists.find(list => list.id === listId) || null
  );
}

/**
 * Get items for a specific list, optionally filtered by category
 */
export function getGroceryItems(listId: string, category?: GroceryCategory) {
  return derived(groceryStore, $store => {
    const list = $store.lists.find(l => l.id === listId);
    if (!list) return [];
    
    if (category) {
      return list.items.filter(item => item.category === category);
    }
    return list.items;
  });
}

/**
 * Get items grouped by category for a specific list
 */
export function getGroceryItemsByCategory(listId: string) {
  return derived(groceryStore, $store => {
    const list = $store.lists.find(l => l.id === listId);
    if (!list) return new Map<GroceryAisle, GroceryItem[]>();
    
    const grouped = new Map<GroceryAisle, GroceryItem[]>();
    
    for (const category of GROCERY_CATEGORIES) {
      const items = list.items.filter(
        (item) => canonicalizeGroceryCategory(item.category, item.name) === category
      );
      if (items.length > 0) {
        grouped.set(category, items);
      }
    }
    
    return grouped;
  });
}

// ═══════════════════════════════════════════════════════════════
// RE-EXPORTS FROM SERVICE
// ═══════════════════════════════════════════════════════════════

export type { GroceryList, GroceryItem, GroceryCategory } from '$lib/services/groceryService';
export { inferCategory, createGroceryItem } from '$lib/services/groceryService';
export { inferGroceryCategory } from '$lib/grocery/categories';
