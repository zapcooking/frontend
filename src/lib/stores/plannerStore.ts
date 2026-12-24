/**
 * Meal Planner Store
 *
 * Reactive state over plannerService, on the groceryStore architecture:
 * per-key (weekId) debounced saves, optimistic local mutations, and the
 * userPublickey-watcher logout clear.
 *
 * Planner-specific behavior per docs/mealplan-contract.md and the
 * Phase 3 findings:
 * - Weeks carry the service's discriminated result end-to-end: an
 *   'ok' week (possibly an empty plan) is NEVER conflated with a
 *   'decrypt-failed' week — the UI must be able to render "couldn't
 *   unlock this week". Nor with a 'load-failed' one: a week is empty
 *   only when relays confirm there's no plan for it. A save replaces
 *   the whole week, so editing one that didn't load would erase it.
 * - Navigation loads the visible week plus both neighbors in ONE
 *   multi-value #d fetch (the shared decrypt queue serializes signer
 *   popups; batching avoids a popup per navigation step). Loaded
 *   weeks are not refetched on navigation; refresh() force-refetches.
 * - schemaVersion > 1 weeks are read-only: mutations are rejected at
 *   the store level (mutators return false).
 * - A save replaces the whole week, so each one first looks for a newer
 *   version, saved somewhere else, and puts the cook's changes on top of it.
 *   It counts as saved only once a relay takes it. Until then the changes
 *   stay here, and `notices` says why.
 * - Until then they're also kept in this browser, encrypted ($lib/keptChanges).
 *   If the page closes first, the next visit puts them back, and they're saved
 *   by the same rules as if it had never closed.
 */

import { writable, derived, get } from 'svelte/store';
import { browser } from '$app/environment';
import { askAgain, type AskAgain } from '$lib/askAgain';
import { createKeptTab, readKept, type Copy, type KeptTab } from '$lib/keptChanges';
import { ndk, userPublickey } from '$lib/nostr';
import { isOutOfDate } from '$lib/otherTabAccount';
import { NDKEvent, type NostrEvent } from '@nostr-dev-kit/ndk';
import {
  checkMealPlan,
  deleteMealPlan,
  fetchMealPlans,
  publishMealPlan,
  signMealPlan,
  type MealPlanFetchResult,
  type FoundPlan,
  type PlanCheck,
  type WeekTap
} from '$lib/services/plannerService';
import { signerAsks } from '$lib/services/pantryService';
import { inTurn, tellTabs } from '$lib/services/saveTurn';
import { createSilentRelays } from '$lib/services/silentRelays';
import {
  createEmptyMealPlan,
  type MealPlan,
  type MealPlanDay,
  type MealPlanDayKey,
  type MealSlot,
  type MealSlotKey
} from '$lib/mealplan/schema';
import {
  currentWeekId,
  dTagForWeek,
  isValidWeekId,
  nextWeekId,
  prevWeekId
} from '$lib/mealplan/week';
import { notifyMealPlanMutated } from '$lib/grocery/hooks';
import { combinePlans } from '$lib/mealplan/combine';
import { parseKeptWeek, type KeptWeek } from '$lib/mealplan/keptWeek';
import type { NotSaved, WeekNotice } from '$lib/mealplan/saveCopy';
import { isNewerVersion, NO_VERSION, type ListVersion } from '$lib/grocery/deleteStopped';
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

export type PlannerWeekState =
  | { status: 'ok'; plan: MealPlan; readOnly: boolean }
  | { status: 'decrypt-failed'; error: string }
  /** Relays didn't say whether there's a plan. Can't be edited or synced. */
  | { status: 'load-failed' };

export interface PlannerStoreState {
  /** Loaded weeks keyed by weekId. An absent key = not loaded yet. */
  weeks: Record<string, PlannerWeekState>;
  /** Weeks on screen whose last refresh failed, so they may be out of date. */
  staleWeeks: string[];
  currentWeekId: string;
  loading: boolean;
  initialized: boolean;
  error: string | null;
  saving: boolean;
  lastSaved: number | null;
}

const SAVE_DEBOUNCE_MS = 2000;
const NONE_SENT: KeptWeek['sent'] = [];

/** A save that's signed, and what it holds. */
interface SignedPlan {
  event: Awaited<ReturnType<typeof signMealPlan>>;
  plan: MealPlan;
  at: number;
}
type SentPlan = { version: ListVersion; plan: MealPlan };
type NewerPlan = Extract<PlanCheck, { status: 'newer' }>;
type LockedPlan = Extract<PlanCheck, { status: 'locked' }>;

function createPlannerStore() {
  const { subscribe, set, update } = writable<PlannerStoreState>({
    weeks: {},
    staleWeeks: [],
    currentWeekId: browser ? currentWeekId() : '1970-W01',
    loading: false,
    initialized: false,
    error: null,
    saving: false,
    lastSaved: null
  });

  // Debounce timers for saves (keyed by weekId)
  const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const pendingSaves = new Map<string, Promise<void>>();
  /** Edited and due while a save was already under way: save again after it. */
  const saveAgain = new Set<string>();
  let pubkeyUnsubscribe: (() => void) | null = null;
  const tracker = createSaveTracker();
  /** Goes up when the store is cleared, so work for the last account is dropped. */
  let generation = 0;

  /** The version each week on screen is built on. */
  const shown = new Map<string, ListVersion>();
  /** What that version held. The cook's unsaved changes are the difference from it. */
  const bases = new Map<string, MealPlan>();
  /**
   * The last version in here that isn't a save from here. A save that replaced a later
   * one on relays doesn't have that one's changes (`isMissed`).
   */
  const origins = new Map<string, { version: ListVersion; plan: MealPlan }>();
  /** Date of a newer version that couldn't be unlocked. It still exists if its relay goes quiet. */
  const held = new Map<string, number>();
  /** A version a load found that's missing here: newer, or replaced by a save from here. */
  const foundMeanwhile = new Map<string, NewerPlan | LockedPlan>();
  /** Saves sent since that version. One can reach a relay even when it looked like it failed. */
  const sent = new Map<string, SentPlan[]>();
  /** Every save sent since the one in `origins`, also by Dinner changes. */
  const ours = new Map<string, SentPlan[]>();
  /** The last save signed. Sent again while the week stays the same, so the signer isn't asked again. */
  const signed = new Map<string, SignedPlan>();
  /** The newer version the cook has to choose about. */
  const choices = new Map<string, NewerPlan>();
  /** Date of the last deletion, made here or somewhere else, that's been taken in. */
  const deletions = new Map<string, number>();
  /** The cook tapped Retry: passed to the next check. */
  const taps = new Map<string, AskAgain>();
  const notices = writable<Record<string, WeekNotice>>({});
  const silentRelays = createSilentRelays();
  const saveStatus = createSaveStatus();
  const resends = createResends((weekId) => performSave(weekId));
  /** The cook asked to save these again, so they're saving until that's done. */
  const retrying = new Set<string>();

  /** This account's unsaved weeks, as kept in this browser by this tab. */
  let kept: KeptTab<KeptWeek> | null = null;
  /** What was last kept of each, so nothing is written twice. */
  const lastKept = new Map<string, unknown[]>();
  /** More kept changes to a week that still has unsaved ones here. Each waits its turn. */
  const keptWaiting = new Map<string, Copy<KeptWeek>[]>();
  /**
   * Changes of another open tab, being saved from here because the cook is signing
   * out. They stay that tab's: its copy is only deleted once a relay has them, and
   * they leave this one again if they can't be saved.
   */
  const borrowed = new Map<string, Copy<KeptWeek>>();
  const fromOpenTab = new WeakSet<Copy<KeptWeek>>();

  const keptHere = () =>
    (kept ??= createKeptTab(
      get(userPublickey),
      'planner',
      parseKeptWeek,
      () => void deletedElsewhere()
    ));
  const puttingBack = createPutBack(keptHere, putBack);

  const unsavedWeeks = () => Object.keys(get({ subscribe }).weeks).filter(tracker.isDirty);
  // The save may finish while the browser is asking, but it can't be counted on:
  // a signer may need to approve it.
  const leaveWarning = createLeaveWarning(
    () => unsavedWeeks().length > 0,
    () => void flushPendingSaves()
  );

  /**
   * Keep every unsaved week in this browser as it is now, and delete the copies of
   * the ones a relay has. Cheap to call: it only writes what changed.
   */
  function keepUnsaved(): void {
    if (!get(userPublickey)) return;
    const unsaved = unsavedWeeks();
    for (const [weekId, copy] of [...borrowed]) {
      if (unsaved.includes(weekId)) continue;
      borrowed.delete(weekId);
      keptHere().nowHere(weekId, copy);
      keptHere().keep(weekId, null);
    }
    for (const weekId of unsaved) {
      const plan = planOf(weekId);
      if (!plan) continue;
      const copy = borrowed.get(weekId);
      const base = bases.get(weekId) ?? null;
      const have = shown.get(weekId) ?? NO_VERSION;
      const tries = sent.get(weekId) ?? NONE_SENT;
      const save = signed.get(weekId);
      const ready = save?.plan === plan ? save : undefined;
      const now = [plan, base, have, tries, ready];
      if (lastKept.get(weekId)?.every((part, i) => part === now[i])) continue;
      // What's borrowed is already kept, by its own tab. Only edits made here are kept too.
      const own = copy && withoutBorrowed(weekId, copy, plan);
      if (own && !own.mineChanged) continue;
      lastKept.set(weekId, now);
      if (own) {
        const part = { plan: own.mine, base, have, sent: NONE_SENT, signed: null };
        keptHere().keep(weekId, () => part);
        continue;
      }
      keptHere().keep(weekId, () => ({
        plan,
        base,
        have,
        sent: tries,
        signed: ready ? { event: ready.event.rawEvent() as NostrEvent, at: ready.at } : null
      }));
    }
    for (const weekId of [...lastKept.keys()]) {
      if (unsaved.includes(weekId)) continue;
      lastKept.delete(weekId);
      kept?.keep(weekId, null);
    }
  }

  /** Call when a week may have started or stopped being unsaved. */
  function unsavedChanged(justSaved: string | null = null): void {
    leaveWarning.update();
    keepUnsaved();
    const unsaved = unsavedWeeks().sort();
    const hasFailed = (weekId: string) => {
      const notice = get(notices)[weekId];
      return !!notice && !notice.signingAgain && !retrying.has(weekId);
    };
    saveStatus.show(unsaved, hasFailed, justSaved);
  }

  const planOf = (weekId: string): MealPlan | undefined => {
    const week = get({ subscribe }).weeks[weekId];
    return week?.status === 'ok' ? week.plan : undefined;
  };
  const putOnScreen = (weekId: string, plan: MealPlan, readOnly = false) =>
    update((s) => ({
      ...s,
      weeks: { ...s.weeks, [weekId]: { status: 'ok', plan, readOnly } }
    }));

  function setNotice(weekId: string, notice: WeekNotice | null): void {
    notices.update((all) => {
      const next = { ...all };
      if (notice) next[weekId] = notice;
      else delete next[weekId];
      return next;
    });
    unsavedChanged();
  }
  function notSaved(weekId: string, why: NotSaved): false {
    setNotice(weekId, { why });
    if (why === 'unconfirmed') resends.later(weekId);
    return false;
  }

  /** The connection is back. Only for saves that were waiting on relays: never ask a signer again here. */
  function sendUnconfirmed(): void {
    for (const weekId of unsavedWeeks()) {
      if (get(notices)[weekId]?.why !== 'unconfirmed') continue;
      resends.stop(weekId);
      void performSave(weekId);
    }
  }

  function scheduleSave(weekId: string): void {
    tracker.edited(weekId);
    resends.stop(weekId);
    unsavedChanged();
    startTimer(weekId);
  }

  function startTimer(weekId: string): void {
    clearTimeout(saveTimers.get(weekId));
    const timer = setTimeout(() => {
      saveTimers.delete(weekId);
      void performSave(weekId);
    }, SAVE_DEBOUNCE_MS);
    saveTimers.set(weekId, timer);
  }

  /** Save a week now, or straight after the save already under way for it. */
  function performSave(weekId: string): Promise<void> {
    const running = pendingSaves.get(weekId);
    if (running) {
      saveAgain.add(weekId);
      return running;
    }
    const startedIn = generation;
    const wasUnsaved = tracker.isDirty(weekId);
    const run = (async () => {
      await publishEdits(weekId);
      while (startedIn === generation && saveAgain.delete(weekId)) {
        await publishEdits(weekId);
      }
      // Started over (`deletedElsewhere`): this ends when the save that replaced it does.
      if (startedIn !== generation) return pendingSaves.get(weekId);
      pendingSaves.delete(weekId);
      if (pendingSaves.size === 0) update((s) => ({ ...s, saving: false }));
      retrying.delete(weekId);
      unsavedChanged(wasUnsaved && !tracker.isDirty(weekId) ? weekId : null);
      putBackNext(weekId);
    })();
    pendingSaves.set(weekId, run);
    return tracker.track(weekId, run);
  }

  function putBack(copy: Copy<KeptWeek>): void {
    const weekId = copy.name;
    if (tracker.isDirty(weekId) || pendingSaves.has(weekId)) {
      keptWaiting.set(weekId, [...(keptWaiting.get(weekId) ?? []), copy]);
      return;
    }
    const { plan, base, have, sent: tries, signed: save } = copy.value;
    const week = get({ subscribe }).weeks[weekId];
    const loaded = shown.get(weekId);
    const loadedPlan = bases.get(weekId);

    shown.set(weekId, have);
    if (base) bases.set(weekId, base);
    else bases.delete(weekId);
    startsAgain(weekId);
    sent.set(weekId, tries);
    ours.set(weekId, tries);
    if (save) signed.set(weekId, { event: new NDKEvent(get(ndk), save.event), plan, at: save.at });
    else signed.delete(weekId);
    tracker.sawVersion(weekId, have.at);
    tracker.edited(weekId);
    update((s) => ({
      ...s,
      weeks: { ...s.weeks, [weekId]: { status: 'ok', plan, readOnly: false } },
      staleWeeks: s.staleWeeks.filter((w) => w !== weekId),
      initialized: true
    }));
    if (fromOpenTab.has(copy)) {
      borrowed.set(weekId, copy);
      keptHere().borrow(copy);
    } else keptHere().nowHere(weekId, copy);
    unsavedChanged();

    // This tab already loaded a newer version: the changes go on top of it.
    let canSave = true;
    if (loaded && isNewerVersion(loaded, have)) {
      if (week?.status === 'decrypt-failed') held.set(weekId, loaded.at);
      if (week?.status === 'ok') {
        const version = loaded;
        const newer = loadedPlan ?? createEmptyMealPlan(weekId);
        const { readOnly } = week;
        canSave = takeNewest(weekId, {
          status: 'newer',
          plan: newer,
          version,
          readOnly,
          deleted: false
        });
        unsavedChanged();
      }
    }
    if (canSave) void performSave(weekId);
  }

  /** This week as it would be with only the edits made here. */
  const withoutBorrowed = (weekId: string, copy: Copy<KeptWeek>, mine: MealPlan) =>
    combinePlans(copy.value.plan, mine, bases.get(weekId) ?? createEmptyMealPlan(weekId));

  /**
   * What was borrowed couldn't be saved, so it's the other tab's again. That one may
   * still save it, or take it back, and this one must not undo that later.
   */
  function giveBack(weekId: string, copy: Copy<KeptWeek>): void {
    borrowed.delete(weekId);
    const mine = planOf(weekId);
    if (!mine || !tracker.isDirty(weekId)) return;
    const left = withoutBorrowed(weekId, copy, mine);
    // If one of these saves did reach a relay, it's the other tab's change there too.
    sent.delete(weekId);
    signed.delete(weekId);
    choices.delete(weekId);
    startsAgain(weekId);
    putOnScreen(weekId, left.mine);
    if (left.mineChanged) return unsavedChanged();
    tracker.mark(weekId)();
    resends.stop(weekId);
    setNotice(weekId, null);
  }

  /** The week is saved, so the next kept changes to it can go on top. */
  function putBackNext(weekId: string): void {
    if (tracker.isDirty(weekId) || pendingSaves.has(weekId)) return;
    const [next, ...rest] = keptWaiting.get(weekId) ?? [];
    if (rest.length) keptWaiting.set(weekId, rest);
    else keptWaiting.delete(weekId);
    if (next) putBack(next);
  }

  /** By date when an id isn't known: Dinner changes only knows dates. */
  const isOurs = (weekId: string, { at, id }: ListVersion): boolean =>
    (ours.get(weekId) ?? []).some(({ version: v }) => (v.id && id ? v.id === id : v.at === at));
  /** This version is in here now. */
  function nowIn(weekId: string, version: ListVersion, plan: MealPlan): void {
    if (isOurs(weekId, version)) return;
    origins.set(weekId, { version, plan });
    const since = (ours.get(weekId) ?? []).filter((s) => isNewerVersion(s.version, version));
    ours.set(weekId, since);
  }
  /** What's here counts as the start: which saves came from here is being forgotten. */
  function startsAgain(weekId: string): void {
    ours.delete(weekId);
    const version = shown.get(weekId) ?? NO_VERSION;
    origins.set(weekId, { version, plan: bases.get(weekId) ?? createEmptyMealPlan(weekId) });
  }
  /** Saved somewhere else since the last one that's in here. Relays may have a save from here instead. */
  const isMissed = (weekId: string, version: ListVersion): boolean =>
    isNewerVersion(version, origins.get(weekId)?.version ?? NO_VERSION) && !isOurs(weekId, version);

  /** The cook's changes now go on top of `newer`, and `plan` is the two together. */
  function accept(weekId: string, newer: NewerPlan, plan: MealPlan, changed: boolean): void {
    shown.set(weekId, newer.version);
    bases.set(weekId, newer.plan);
    nowIn(weekId, newer.version, newer.plan);
    if (newer.deleted) deletions.set(weekId, newer.version.at);
    tracker.sawVersion(weekId, newer.version.at);
    // Relays have dropped the older ones for this.
    const later = (sent.get(weekId) ?? []).filter((s) => isNewerVersion(s.version, newer.version));
    sent.set(weekId, later);
    signed.delete(weekId);
    choices.delete(weekId);
    if (!changed) tracker.mark(weekId)();
    putOnScreen(weekId, plan, newer.readOnly);
  }

  function noteFound(weekId: string, found: NewerPlan | LockedPlan): void {
    if (!isMissed(weekId, found.version)) return;
    const before = foundMeanwhile.get(weekId)?.version ?? NO_VERSION;
    if (isNewerVersion(found.version, before)) foundMeanwhile.set(weekId, found);
  }

  /**
   * Take in the one a load found, if it's still missing. False when the cook has to
   * choose first, or it can't be read here.
   */
  function takeFound(weekId: string): boolean {
    const found = foundMeanwhile.get(weekId);
    foundMeanwhile.delete(weekId);
    if (!found || !planOf(weekId) || !isMissed(weekId, found.version)) return true;
    if (isNewerVersion(found.version, shown.get(weekId) ?? NO_VERSION)) {
      return takeNewest(weekId, found);
    }
    // Relays have a save from here in its place. If it can't be unlocked, nothing can be added.
    if (found.status !== 'newer') return true;
    // Both go on top of what was here before those saves, as if no relay had confirmed them.
    // The next check finds the last one, and asks the signer only if there's more to save.
    bases.set(weekId, origins.get(weekId)?.plan ?? createEmptyMealPlan(weekId));
    sent.set(weekId, ours.get(weekId) ?? []);
    const canSave = takeNewest(weekId, found);
    tracker.edited(weekId);
    unsavedChanged();
    return canSave;
  }

  const combineWith = (weekId: string, mine: MealPlan, newer: MealPlan) =>
    combinePlans(
      bases.get(weekId) ?? createEmptyMealPlan(weekId),
      mine,
      newer,
      (sent.get(weekId) ?? []).map((s) => s.plan)
    );

  /**
   * Take in what relays have now. False when the cook's changes can't go on top
   * of it, and so can't be saved: the notice says why.
   */
  function takeNewest(weekId: string, check: PlanCheck): boolean {
    if (check.status === 'unavailable') return notSaved(weekId, 'unconfirmed');
    const at = shown.get(weekId)?.at ?? 0;
    if (check.status === 'locked') {
      held.set(weekId, Math.max(check.version.at, held.get(weekId) ?? 0));
      return notSaved(weekId, 'locked');
    }
    const foundAt = check.status === 'newer' ? check.version.at : 0;
    if ((held.get(weekId) ?? 0) > Math.max(at, foundAt)) return notSaved(weekId, 'locked');
    const mine = planOf(weekId);
    // The one the cook has to choose about is still there if its relay goes quiet, or if
    // the cook's own save turned out to be newer.
    const foundId = check.status === 'newer' ? check.version.id : '';
    const isSent = !!foundId && (sent.get(weekId) ?? []).some((s) => s.version.id === foundId);
    if (check.status === 'same' || isSent) check = choices.get(weekId) ?? check;
    if (check.status === 'same' || !mine) return true;
    if (check.readOnly) {
      choices.set(weekId, check);
      setNotice(weekId, { why: 'newer-app', other: check.plan });
      return false;
    }
    const combined = combineWith(weekId, mine, check.plan);
    if (combined.conflicts.length) {
      choices.set(weekId, check);
      setNotice(weekId, { conflicts: combined.conflicts, other: combined.newer });
      return false;
    }
    accept(weekId, check, combined.mine, combined.mineChanged);
    return true;
  }

  /**
   * Signed out in another tab, where the cook chose to delete what wasn't saved. Takes
   * that off the weeks here, and starts over with only the edits made since, if any.
   */
  async function deletedElsewhere(): Promise<boolean> {
    const startedIn = generation;
    const tab = kept;
    if (!tab || !(await tab.wasDeleted())) return false;
    if (startedIn !== generation) return true;

    const state = get({ subscribe });
    const weeks = { ...state.weeks };
    const edited: string[] = [];
    for (const weekId of unsavedWeeks()) {
      let mine = planOf(weekId);
      if (!mine) continue;
      const base = bases.get(weekId) ?? createEmptyMealPlan(weekId);
      const copy = borrowed.get(weekId);
      if (copy) mine = withoutBorrowed(weekId, copy, mine).mine;
      const old = tab.deleted(weekId)?.plan;
      if (old) mine = combinePlans(old, mine, base).mine;
      if (combinePlans(base, mine, base).mineChanged) edited.push(weekId);
      weeks[weekId] = { status: 'ok', plan: mine, readOnly: false };
    }
    // What relays have, as far as this tab knows. Not `sent` or `signed`: those hold what's deleted.
    const known = [shown, bases, held, deletions] as Map<string, unknown>[];
    const had = known.map((map) => [...map]);
    const beingSaved = edited.filter((weekId) => pendingSaves.has(weekId));
    // Also stops every save under way.
    clear(true);
    known.forEach((map, i) => had[i].forEach(([weekId, value]) => map.set(weekId, value)));
    for (const weekId of shown.keys()) startsAgain(weekId);
    for (const [weekId, { at }] of shown) tracker.sawVersion(weekId, at);
    set({ ...state, weeks, loading: false, saving: false });
    edited.forEach(scheduleSave);
    for (const weekId of beingSaved) void performSave(weekId);
    if (state.initialized) void loadWeeks(neighborhood(state.currentWeekId), true);
    return true;
  }
  /** The cook is back at this tab or window, maybe from signing out in another. */
  const lookAgain = () => {
    if (unsavedWeeks().length) void deletedElsewhere();
  };

  /** Save what's been edited so far. Publishes nothing when there's no unsaved edit. */
  async function publishEdits(weekId: string): Promise<void> {
    // This sends the latest edit, so that edit's own timer would only send it again.
    clearTimeout(saveTimers.get(weekId));
    saveTimers.delete(weekId);
    if (!tracker.isDirty(weekId)) return;
    resends.pause(weekId);
    const startedIn = generation;
    // Weeks are cleared when the account changes, so these belong to this one.
    const pubkey = get(userPublickey);
    const again = taps.get(weekId);
    taps.delete(weekId);
    update((s) => ({ ...s, saving: true }));

    /** Changes when Dinner changes puts a week in place, also one the cook has to choose about. */
    const inPlace = () => choices.get(weekId) ?? shown.get(weekId);
    /** `asked`: it's this tab's turn, so what's found is unlocked after that. */
    const look = async (asked?: Promise<void>): Promise<PlanCheck | FoundPlan> => {
      const before = inPlace();
      const versions = {
        have: shown.get(weekId) ?? NO_VERSION,
        known: held.get(weekId) ?? 0,
        seenDeletion: deletions.get(weekId) ?? 0
      };
      const found = await checkMealPlan(weekId, versions, silentRelays, again, asked).catch(
        (error): PlanCheck => {
          console.error('[PlannerStore] Failed to check for a newer week:', error);
          return { status: 'unavailable' };
        }
      );
      // What was found may be older than one put in place meanwhile, and the signer would be
      // asked twice.
      const replaced = startedIn === generation && inPlace() !== before;
      return replaced && found.status !== 'unavailable' ? look(asked) : found;
    };
    const open = async (found: PlanCheck | FoundPlan) =>
      found.status === 'found' ? found.open() : found;

    let newest = await open(await look());
    for (let changedMeanwhile = 0; ;) {
      if (await deletedElsewhere()) return;
      if (startedIn !== generation || !takeNewest(weekId, newest)) return;
      if (!takeFound(weekId)) return;
      // Everything changed here was already there.
      if (!tracker.isDirty(weekId)) break;

      const done = tracker.mark(weekId);
      const plan = planOf(weekId);
      if (!plan) return;
      const before = inPlace();
      let save = signed.get(weekId);
      const tooOld = !!again && !!save && Date.now() - save.at > SIGNED_KEPT_MS;
      if (!save || save.plan !== plan || tooOld) {
        const replaces = Math.max(
          shown.get(weekId)?.at ?? 0,
          held.get(weekId) ?? 0,
          ...(sent.get(weekId) ?? []).map((s) => s.version.at)
        );
        try {
          const event = await signMealPlan(plan, { pubkey, after: replaces });
          save = { event, plan, at: Date.now() };
        } catch (error) {
          console.error('[PlannerStore] Failed to sign week:', error);
          if (startedIn === generation) notSaved(weekId, 'refused');
          return;
        }
        if (startedIn !== generation) return;
        signed.set(weekId, save);
        keepUnsaved();
        if (get(notices)[weekId]?.signingAgain) setNotice(weekId, null);
      }

      const { event } = save;
      const version = { at: event.created_at ?? 0, id: event.id };
      const result = await inTurn(pubkey, dTagForWeek(weekId), async (asked) => {
        // A signer can take minutes, and so can a turn: one may have been saved
        // somewhere else since.
        const found = await look(asked);
        if (startedIn !== generation) return 'stopped';
        // What was signed is without one put in place since.
        if (found.status !== 'same' || inPlace() !== before) return found;

        if ((await deletedElsewhere()) || startedIn !== generation) return 'stopped';
        const earlier = (sent.get(weekId) ?? []).filter((s) => s.version.id !== version.id);
        sent.set(weekId, [...earlier, { version, plan }]);
        if (!isOurs(weekId, version)) {
          ours.set(weekId, [...(ours.get(weekId) ?? []), { version, plan }]);
        }
        keepUnsaved();
        try {
          await publishMealPlan(event, pubkey);
        } catch (error) {
          console.error('[PlannerStore] Failed to publish week:', error);
          return 'failed';
        }
        tellTabs(event);
        return 'sent';
      });
      if (startedIn !== generation || result === 'stopped') return;
      if (result === 'failed') {
        // A relay may have what was sent, and then only this tab has the one a load found.
        if (!takeFound(weekId)) return;
        if (tracker.isDirty(weekId)) return void notSaved(weekId, 'unconfirmed');
        // That one was saved on top of this edit, so everything is saved.
        break;
      }
      if (result !== 'sent') {
        newest = await open(result);
        if (startedIn !== generation) return;
        // Drop what was signed and start from the newer one, but only once.
        if (newest.status === 'newer' && ++changedMeanwhile === 2) {
          return void notSaved(weekId, 'changed');
        }
        if (newest.status === 'newer' && signerAsks()) setNotice(weekId, { signingAgain: true });
        continue;
      }
      const other = foundMeanwhile.get(weekId);
      const isNewest = (v: ListVersion) =>
        isNewerVersion(v, version) && isNewerVersion(v, shown.get(weekId) ?? NO_VERSION);
      if (other && isMissed(weekId, other.version) && isNewest(other.version)) {
        // Relays keep that one: the changes here have to go on top of it.
        foundMeanwhile.delete(weekId);
        newest = other;
        continue;
      }
      done();
      if (inPlace() !== before) {
        // One was put in place meanwhile. What was sent is without it, and stays in `sent`.
        signed.delete(weekId);
        tracker.sawVersion(weekId, version.at);
        newest = await open(await look());
        continue;
      }
      shown.set(weekId, version);
      bases.set(weekId, plan);
      sent.delete(weekId);
      signed.delete(weekId);
      tracker.sawVersion(weekId, version.at);
      if (!foundMeanwhile.has(weekId)) break;
      // Relays keep what was just sent, without that one's changes: those go on top.
      if (!takeFound(weekId)) return;
      if (!tracker.isDirty(weekId)) break;
      newest = await open(await look());
    }
    resends.stop(weekId);
    setNotice(weekId, null);
    update((s) => ({ ...s, lastSaved: Date.now() }));
  }

  /** Save every edit that's waiting. They start together: the page may be closing. */
  async function flushPendingSaves(): Promise<void> {
    const waiting = [...saveTimers.keys()];
    clearAllTimers();
    await Promise.all(waiting.map(performSave));
  }

  /**
   * The cook asked: also try again with edits whose save failed. A week that's
   * still saving is left alone unless it has a newer edit, or the signer would be
   * asked for the same change twice.
   */
  async function saveUnsaved(): Promise<void> {
    const failed = unsavedWeeks().filter((weekId) => !pendingSaves.has(weekId));
    const weeks = new Set([...saveTimers.keys(), ...failed]);
    clearAllTimers();
    for (const weekId of failed) retrying.add(weekId);
    unsavedChanged();
    await Promise.all([...weeks].map(performSave));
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
      looking: lookAgain,
      online: sendUnconfirmed
    });

  function clearAllTimers(): void {
    for (const timer of saveTimers.values()) {
      clearTimeout(timer);
    }
    saveTimers.clear();
  }

  /** Fetch the given weeks in one multi-#d call, skipping loaded ones. */
  async function loadWeeks(weekIds: string[], force = false, tap?: WeekTap): Promise<void> {
    const loadedIn = generation;
    await puttingBack.start();
    if (loadedIn !== generation) return;
    const state = get({ subscribe });
    const targets = weekIds
      .filter((w) => {
        const week = state.weeks[w];
        return isValidWeekId(w) && (force || !week || week.status === 'load-failed');
      })
      // Never clobber a week with unsaved local edits: a force-refetch
      // racing the 2s debounce would replace the edited plan with the
      // relay state (possibly absent), and the pending save would then
      // publish the reverted plan — silent data loss.
      .filter((w) => !saveTimers.has(w) && !pendingSaves.has(w));
    if (targets.length === 0) return;

    const startedIn = generation;
    update((s) => ({ ...s, loading: true }));
    const before = new Map(targets.map((w) => [w, tracker.adoptions(w)]));
    const results = await fetchMealPlans(targets, tap).catch((error) => {
      console.error('[PlannerStore] Failed to load weeks:', error);
      return new Map<string, MealPlanFetchResult>(
        targets.map((w) => [w, { status: 'unavailable', weekId: w }])
      );
    });
    // Signed out, or switched account.
    if (startedIn !== generation) return;

    /** Older than what's here, and maybe missing in it. */
    const older: string[] = [];
    update((s) => {
      const weeks = { ...s.weeks };
      const staleWeeks = new Set(s.staleWeeks);
      for (const weekId of targets) {
        const result = results.get(weekId);
        const fetchedAt = result?.event?.created_at ?? 0;
        const onScreen = weeks[weekId];
        staleWeeks.delete(weekId);
        if (
          result?.status === 'ok' &&
          onScreen?.status === 'ok' &&
          isNewerVersion(shown.get(weekId) ?? NO_VERSION, { at: fetchedAt, id: result.event.id })
        ) {
          const version = { at: fetchedAt, id: result.event.id };
          const { plan, readOnly } = result;
          noteFound(weekId, { status: 'newer', plan, version, readOnly, deleted: false });
          older.push(weekId);
        }
        // Dinner changes put a newer version in place, maybe while this fetch was under way.
        if (
          tracker.adoptions(weekId) !== before.get(weekId) ||
          (tracker.adoptions(weekId) > 0 && fetchedAt < tracker.version(weekId))
        ) {
          continue;
        }
        // Edited while this fetch was under way. A save looks for a newer one itself, but
        // may already have.
        if (tracker.isDirty(weekId)) {
          if (result?.event) {
            const version = { at: fetchedAt, id: result.event.id };
            noteFound(
              weekId,
              result.status === 'ok'
                ? {
                    status: 'newer',
                    plan: result.plan,
                    version,
                    readOnly: result.readOnly,
                    deleted: false
                  }
                : { status: 'locked', version }
            );
          }
          continue;
        }
        // Keep what's here when relays didn't answer, or sent an older version.
        if (result?.status === 'unavailable') {
          if (onScreen && onScreen.status !== 'load-failed') staleWeeks.add(weekId);
          else weeks[weekId] = { status: 'load-failed' };
          continue;
        }
        if (onScreen && fetchedAt < tracker.version(weekId)) continue;
        // The same version that's on screen, only not unlocked this time.
        if (
          onScreen?.status === 'ok' &&
          result?.status === 'decrypt-failed' &&
          fetchedAt === tracker.version(weekId)
        ) {
          staleWeeks.add(weekId);
          continue;
        }
        tracker.sawVersion(weekId, fetchedAt);
        shown.set(weekId, { at: fetchedAt, id: result?.event?.id ?? '' });
        if (result?.status === 'ok') bases.set(weekId, result.plan);
        else bases.delete(weekId);
        nowIn(weekId, shown.get(weekId)!, bases.get(weekId) ?? createEmptyMealPlan(weekId));
        weeks[weekId] = toWeekState(weekId, result);
      }
      return {
        ...s,
        weeks,
        staleWeeks: [...staleWeeks],
        error: null,
        loading: false,
        initialized: true
      };
    });
    for (const weekId of older) {
      // A save under way does this itself, and so will the next save of an unsaved week.
      if (pendingSaves.has(weekId) || tracker.isDirty(weekId)) continue;
      // If a save from here replaced it on relays, its changes are saved again.
      if (takeFound(weekId) && tracker.isDirty(weekId)) startTimer(weekId);
    }
  }

  function toWeekState(
    weekId: string,
    result: Exclude<MealPlanFetchResult, { status: 'unavailable' }> | undefined
  ): PlannerWeekState {
    if (!result) {
      // Relays confirmed there's nothing: an empty local plan, editable.
      return { status: 'ok', plan: createEmptyMealPlan(weekId), readOnly: false };
    }
    if (result.status === 'decrypt-failed') {
      // Contract: never collapse into "empty week".
      return { status: 'decrypt-failed', error: result.error };
    }
    return { status: 'ok', plan: result.plan, readOnly: result.readOnly };
  }

  /** Visible week + both neighbors, one fetch. */
  function neighborhood(weekId: string): string[] {
    return [weekId, prevWeekId(weekId), nextWeekId(weekId)];
  }

  /**
   * Guarded immutable mutation of an editable week's plan. Returns
   * false (no state change, no save) when the week didn't load, is
   * decrypt-failed, or is read-only.
   */
  function mutatePlan(weekId: string, mutate: (plan: MealPlan) => MealPlan): boolean {
    if (isOutOfDate()) {
      console.warn('[PlannerStore] Mutation rejected — another account signed in, in another tab');
      return false;
    }
    const weekState = get({ subscribe }).weeks[weekId];
    if (!weekState || weekState.status === 'load-failed') {
      console.warn('[PlannerStore] Mutation rejected — week not loaded:', weekId);
      return false;
    }
    if (weekState.status === 'decrypt-failed') {
      console.warn('[PlannerStore] Mutation rejected — week failed to decrypt:', weekId);
      return false;
    }
    if (weekState.readOnly) {
      console.warn('[PlannerStore] Mutation rejected — week is read-only (newer schema):', weekId);
      return false;
    }
    if (get(notices)[weekId]?.why === 'newer-app') {
      console.warn('[PlannerStore] Mutation rejected — a newer app changed this week:', weekId);
      return false;
    }

    const nextPlan = mutate(weekState.plan);
    update((s) => ({
      ...s,
      weeks: {
        ...s.weeks,
        [weekId]: { status: 'ok', plan: nextPlan, readOnly: false }
      }
    }));
    scheduleSave(weekId);
    notifyMealPlanMutated(weekId, nextPlan, weekState.plan);
    return true;
  }

  function withDay(
    plan: MealPlan,
    day: MealPlanDayKey,
    mutateDay: (day: MealPlanDay) => MealPlanDay
  ): MealPlan {
    const existing = plan.days[day] || {};
    return { ...plan, days: { ...plan.days, [day]: mutateDay(existing) } };
  }

  /** `deleting`: the cook is signing out, and chose to delete what isn't saved. */
  function clear(deleting = false): void {
    generation += 1;
    // What's kept stays for this account. Signing out deletes it (sessionCleanup).
    void kept?.end(deleting);
    kept = null;
    borrowed.clear();
    puttingBack.clear();
    lastKept.clear();
    keptWaiting.clear();
    clearAllTimers();
    pendingSaves.clear();
    saveAgain.clear();
    retrying.clear();
    tracker.clear();
    resends.clear();
    for (const map of [
      shown,
      bases,
      held,
      foundMeanwhile,
      origins,
      sent,
      ours,
      signed,
      choices,
      deletions,
      taps
    ]) {
      map.clear();
    }
    silentRelays.clear();
    notices.set({});
    saveStatus.clear();
    leaveWarning.stop();
    set({
      weeks: {},
      staleWeeks: [],
      currentWeekId: browser ? currentWeekId() : '1970-W01',
      loading: false,
      initialized: false,
      error: null,
      saving: false,
      lastSaved: null
    });
  }

  return {
    subscribe,

    /** Set up the logout watcher (mirrors groceryStore.init). */
    init(): void {
      if (!browser) return;
      if (pubkeyUnsubscribe) {
        pubkeyUnsubscribe();
      }
      let previous = get(userPublickey);
      pubkeyUnsubscribe = userPublickey.subscribe((pubkey) => {
        // Signed out, or switched account.
        if (!pubkey || (previous && pubkey !== previous)) this.clear();
        previous = pubkey;
      });
      stopWatching?.();
      stopWatching = watch();
    },

    /** My Kitchen opened: put back what an earlier visit couldn't send, and send it. */
    putBackKept: puttingBack.start,

    /**
     * Before signing out: whether any change isn't saved, kept from an earlier visit or
     * in another tab included, and how many kept copies can't be opened. Sends nothing.
     */
    async unsent(): Promise<{ unsaved: boolean; unopened: number }> {
      const found = await readKept(get(userPublickey), 'planner', parseKeptWeek).catch((error) => {
        // There may be some, so signing out asks first.
        console.warn('[PlannerStore] Could not read kept changes:', error);
        return { copies: [], unopened: 1 };
      });
      const elsewhere = found.copies.some((copy) => !kept?.has(copy));
      return { unsaved: elsewhere || unsavedWeeks().length > 0, unopened: found.unopened };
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
        const found = await readKept(get(userPublickey), 'planner', parseKeptWeek).catch(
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
      for (const weekId of [...keptWaiting.keys()]) putBackNext(weekId);
      for (const weekId of unsavedWeeks()) taps.set(weekId, askAgain());
      let weeks = unsavedWeeks();
      while (weeks.length && startedIn === generation) {
        await saveUnsaved();
        await Promise.all([...pendingSaves.values()]);
        // Kept changes whose turn came, and edits made meanwhile.
        weeks = unsavedWeeks().filter((weekId) => !get(notices)[weekId]);
      }
      for (const [weekId, copy] of [...borrowed]) {
        // It may be trying again by itself.
        await pendingSaves.get(weekId);
        if (startedIn !== generation) return;
        if (borrowed.get(weekId) === copy) giveBack(weekId, copy);
      }
      for (const [weekId, copies] of [...keptWaiting]) {
        keptWaiting.set(
          weekId,
          copies.filter((copy) => !fromOpenTab.has(copy))
        );
        putBackNext(weekId);
      }
    },

    /** Load the current week + neighbors (one multi-#d fetch). */
    async load(): Promise<void> {
      if (!browser || !get(userPublickey)) return;
      await loadWeeks(neighborhood(get({ subscribe }).currentWeekId));
    },

    /** Force-refetch the current week + neighbors (pull-to-refresh). */
    async refresh(): Promise<void> {
      if (!browser || !get(userPublickey)) return;
      // Flush pending edits first so the refetch reflects them instead
      // of racing them (see the dirty-week guard in loadWeeks).
      await saveUnsaved();
      await loadWeeks(neighborhood(get({ subscribe }).currentWeekId), true);
    },

    /** The cook tapped Retry: refresh, and let their signer be asked again about this week. */
    async retry(): Promise<void> {
      if (!browser || !get(userPublickey)) return;
      const tap = { again: askAgain(), weekId: get({ subscribe }).currentWeekId };
      taps.set(tap.weekId, tap.again);
      await saveUnsaved();
      taps.delete(tap.weekId);
      await loadWeeks(neighborhood(tap.weekId), true, tap);
    },

    /** Navigate to a week; loads it (+ neighbors) unless already loaded. */
    async goToWeek(weekId: string): Promise<void> {
      if (!isValidWeekId(weekId)) {
        console.warn('[PlannerStore] Invalid week id:', weekId);
        return;
      }
      update((s) => ({ ...s, currentWeekId: weekId }));
      await loadWeeks(neighborhood(weekId));
    },

    async nextWeek(): Promise<void> {
      await this.goToWeek(nextWeekId(get({ subscribe }).currentWeekId));
    },

    async prevWeek(): Promise<void> {
      await this.goToWeek(prevWeekId(get({ subscribe }).currentWeekId));
    },

    async goToCurrentWeek(): Promise<void> {
      await this.goToWeek(currentWeekId());
    },

    /** Load a week without changing the visible planner week. */
    async ensureWeek(weekId: string): Promise<void> {
      if (!isValidWeekId(weekId)) return;
      await loadWeeks([weekId]);
    },

    // ── Mutations (PR9 API). All return false when rejected. ──

    setSlot(weekId: string, day: MealPlanDayKey, slot: MealSlotKey, entry: MealSlot): boolean {
      return mutatePlan(weekId, (plan) =>
        withDay(plan, day, (d) => ({ ...d, slots: { ...d.slots, [slot]: entry } }))
      );
    },

    /**
     * Apply an approved Cheffy plan in one mutation / one scheduled save.
     * `fill-empty` skips slots that already have a meal; `replace-selected`
     * writes every provided slot. Preferences are not stored on the plan.
     */
    applyGeneratedPlan(
      weekId: string,
      meals: Array<{ day: MealPlanDayKey; slot: MealSlotKey; a: string; title: string }>,
      strategy: 'fill-empty' | 'replace-selected' = 'fill-empty'
    ): boolean {
      if (!meals.length) return false;
      const weekState = get({ subscribe }).weeks[weekId];
      if (!weekState || weekState.status !== 'ok' || weekState.readOnly) {
        return false;
      }

      const applicable = meals.filter((meal) => {
        if (strategy === 'fill-empty') {
          return !weekState.plan.days[meal.day]?.slots?.[meal.slot];
        }
        return true;
      });
      if (applicable.length === 0) return false;

      return mutatePlan(weekId, (plan) => {
        let next = plan;
        for (const meal of applicable) {
          next = withDay(next, meal.day, (d) => ({
            ...d,
            slots: {
              ...d.slots,
              [meal.slot]: { type: 'recipe' as const, a: meal.a, title: meal.title }
            }
          }));
        }
        return next;
      });
    },

    clearSlot(weekId: string, day: MealPlanDayKey, slot: MealSlotKey): boolean {
      return mutatePlan(weekId, (plan) =>
        withDay(plan, day, (d) => {
          const slots = { ...d.slots };
          delete slots[slot];
          return { ...d, slots };
        })
      );
    },

    setDayNotes(weekId: string, day: MealPlanDayKey, notes: string): boolean {
      return mutatePlan(weekId, (plan) =>
        withDay(plan, day, (d) => {
          const next = { ...d };
          if (notes) next.notes = notes;
          else delete next.notes;
          return next;
        })
      );
    },

    setWeekNotes(weekId: string, notes: string): boolean {
      return mutatePlan(weekId, (plan) => {
        const next = { ...plan };
        if (notes) next.notes = notes;
        else delete next.notes;
        return next;
      });
    },

    /** What to say about each week's last save, by week id. */
    notices: { subscribe: notices.subscribe },

    /** Which weeks are still unsaved, whichever week is on screen. */
    saveStatus: { subscribe: saveStatus.subscribe },

    /** Retry, on a week whose changes weren't saved. */
    async retrySave(weekId: string): Promise<void> {
      taps.set(weekId, askAgain());
      resends.stop(weekId);
      retrying.add(weekId);
      unsavedChanged();
      await performSave(weekId);
    },

    /** The cook chose their own version of what both sides changed. The rest of both is kept. */
    async keepMine(weekId: string): Promise<void> {
      if (isOutOfDate()) return;
      const newer = choices.get(weekId);
      const mine = planOf(weekId);
      if (!newer || !mine || newer.readOnly || pendingSaves.has(weekId)) return;
      const both = combineWith(weekId, mine, newer.plan);
      accept(weekId, newer, both.mine, both.mineChanged);
      setNotice(weekId, null);
      await performSave(weekId);
    },

    /**
     * The cook chose the other version of what both sides changed. The rest of both
     * is kept, except that nothing can go on top of a newer app's version.
     */
    async useOther(weekId: string): Promise<void> {
      if (isOutOfDate()) return;
      const newer = choices.get(weekId);
      const mine = planOf(weekId);
      if (!newer || !mine || pendingSaves.has(weekId)) return;
      const both = combineWith(weekId, mine, newer.plan);
      const plan = newer.readOnly ? newer.plan : both.newer;
      // A save from here that's newer has to be replaced, though nothing else changed.
      const sentLater = (sent.get(weekId) ?? []).some((s) =>
        isNewerVersion(s.version, newer.version)
      );
      accept(weekId, newer, plan, !newer.readOnly && (both.newerChanged || sentLater));
      setNotice(weekId, null);
      // Takes the meals the cook gave up off the grocery list.
      notifyMealPlanMutated(weekId, plan, mine);
      await performSave(weekId);
    },

    /**
     * Delete a week's plan (kind-5) and reset it to an empty editable plan. Not when
     * it changed somewhere else: the cook sees that version first.
     */
    async deleteWeek(weekId: string): Promise<void> {
      const deleted = get({ subscribe }).weeks[weekId];
      if (!deleted || deleted.status === 'load-failed') {
        console.warn('[PlannerStore] Delete rejected — week not loaded:', weekId);
        return;
      }

      const timer = saveTimers.get(weekId);
      if (timer) {
        clearTimeout(timer);
        saveTimers.delete(weekId);
      }
      const startedIn = generation;
      const pubkey = get(userPublickey);
      // One still under way could land after the deletion, and bring the plan back.
      await pendingSaves.get(weekId);
      if (startedIn !== generation) return;
      const editsGone = tracker.mark(weekId);

      try {
        const have = shown.get(weekId) ?? NO_VERSION;
        const known = deleted.status === 'ok' ? (held.get(weekId) ?? 0) : 0;
        const seenDeletion = deletions.get(weekId) ?? 0;
        const check = await checkMealPlan(weekId, { have, known, seenDeletion }, silentRelays);
        if (startedIn !== generation) return;
        if (check.status === 'newer') {
          if (tracker.isDirty(weekId)) takeNewest(weekId, check);
          else accept(weekId, check, check.plan, false);
        }
        if (check.status !== 'same' || known > have.at) throw new Error('Meal plan not deleted');
        const at = Math.max(have.at, ...(sent.get(weekId) ?? []).map((s) => s.version.at));
        // Never saved, so there's nothing on relays to delete.
        if (at) await deleteMealPlan(weekId, { pubkey, at });
        if (startedIn !== generation) return;
        deletions.set(weekId, at);
        shown.set(weekId, { at, id: '' });
        for (const map of [bases, sent, signed, choices, held]) map.delete(weekId);
        startsAgain(weekId);
        resends.stop(weekId);
        setNotice(weekId, null);
        editsGone();
        putOnScreen(weekId, createEmptyMealPlan(weekId));
        unsavedChanged();
        update((s) => ({ ...s, error: null }));
        notifyMealPlanMutated(
          weekId,
          createEmptyMealPlan(weekId),
          deleted.status === 'ok' ? deleted.plan : undefined
        );
        putBackNext(weekId);
      } catch (error) {
        console.error('[PlannerStore] Failed to delete week:', error);
        if (startedIn !== generation) return;
        // The week is still here, and so is the edit that was about to be saved.
        if (timer && tracker.isDirty(weekId)) startTimer(weekId);
        update((s) => ({
          ...s,
          error: error instanceof Error ? error.message : 'Failed to delete meal plan'
        }));
      }
    },

    // ── Dinner changes ──

    /** Save any pending edit to this week now. False when it couldn't be saved. */
    async settle(weekId: string): Promise<boolean> {
      const timer = saveTimers.get(weekId);
      if (timer) {
        clearTimeout(timer);
        saveTimers.delete(weekId);
      }
      return tracker.settle(weekId, () => performSave(weekId));
    },

    /** Does this week have an edit that isn't saved? */
    hasUnsavedEdit: (weekId: string): boolean => tracker.isDirty(weekId),

    /** Date (seconds) of the newest version of this week seen here, or 0. */
    knownVersion: (weekId: string): number => tracker.version(weekId),

    /**
     * Show a version already on relays. Saves nothing, and doesn't sync groceries.
     * Not one older than what's here. `over`: the version it was saved over, if Dinner
     * changes saved it just now.
     */
    adopt(
      weekId: string,
      plan: MealPlan,
      createdAt: number,
      over?: { plan: MealPlan; at: number }
    ): void {
      if (planOf(weekId) && (shown.get(weekId)?.at ?? 0) > createdAt) return;
      tracker.adopted(weekId);
      const version = { at: createdAt, id: '' };
      // A save from here: another device's version may be missing in it. If it went over an
      // earlier one from here, it's without what that one missed, too.
      if (over) {
        nowIn(weekId, { at: over.at, id: '' }, over.plan);
        ours.set(weekId, [...(ours.get(weekId) ?? []), { version, plan }]);
      }
      const newer: NewerPlan = {
        status: 'newer',
        plan,
        version,
        readOnly: false,
        deleted: false
      };
      // Edited since that version was read: the edit goes on top, and is saved as usual.
      if (tracker.isDirty(weekId)) {
        takeNewest(weekId, newer);
        // A save under way is without this version, so there's more to save after it.
        if (pendingSaves.has(weekId)) tracker.edited(weekId);
      } else accept(weekId, newer, plan, false);
      unsavedChanged();
    },

    /** Flush all pending debounced saves immediately. */
    async saveNow(): Promise<void> {
      await flushPendingSaves();
    },

    clear,

    destroy(): void {
      clearAllTimers();
      leaveWarning.stop();
      stopWatching?.();
      stopWatching = null;
      if (pubkeyUnsubscribe) {
        pubkeyUnsubscribe();
        pubkeyUnsubscribe = null;
      }
    }
  };
}

// ═══════════════════════════════════════════════════════════════
// SINGLETON EXPORT
// ═══════════════════════════════════════════════════════════════

export const plannerStore = createPlannerStore();

// Initialize on import (browser only)
if (browser) {
  plannerStore.init();
}

// ═══════════════════════════════════════════════════════════════
// DERIVED STORES
// ═══════════════════════════════════════════════════════════════

export const plannerCurrentWeekId = derived(plannerStore, ($s) => $s.currentWeekId);
export const plannerLoading = derived(plannerStore, ($s) => $s.loading);
export const plannerSaving = derived(plannerStore, ($s) => $s.saving);
export const plannerError = derived(plannerStore, ($s) => $s.error);
export const plannerInitialized = derived(plannerStore, ($s) => $s.initialized);

/** The visible week's state (undefined until loaded). */
export const plannerCurrentWeek = derived(
  plannerStore,
  ($s): PlannerWeekState | undefined => $s.weeks[$s.currentWeekId]
);

/** The visible week's last refresh failed: it's still shown, but may be out of date. */
export const plannerCurrentWeekStale = derived(plannerStore, ($s) =>
  $s.staleWeeks.includes($s.currentWeekId)
);

export type { MealPlan, MealPlanDayKey, MealSlot, MealSlotKey } from '$lib/mealplan/schema';
