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
import { whenAuthManagerCreated, type AuthManager } from '$lib/authManager';
import { createKeptTab, readKept, type Copy, type KeptTab } from '$lib/keptChanges';
import { ndk, userPublickey } from '$lib/nostr';
import { NDKEvent, type NostrEvent } from '@nostr-dev-kit/ndk';
import {
  checkMealPlan,
  deleteMealPlan,
  fetchMealPlans,
  publishMealPlan,
  signMealPlan,
  type MealPlanFetchResult,
  type PlanCheck,
  type WeekTap
} from '$lib/services/plannerService';
import { signerAsks } from '$lib/services/pantryService';
import { createSilentRelays } from '$lib/services/silentRelays';
import {
  createEmptyMealPlan,
  type MealPlan,
  type MealPlanDay,
  type MealPlanDayKey,
  type MealSlot,
  type MealSlotKey
} from '$lib/mealplan/schema';
import { currentWeekId, isValidWeekId, nextWeekId, prevWeekId } from '$lib/mealplan/week';
import { notifyMealPlanMutated } from '$lib/grocery/hooks';
import { combinePlans } from '$lib/mealplan/combine';
import { parseKeptWeek, type KeptWeek } from '$lib/mealplan/keptWeek';
import type { NotSaved, WeekNotice } from '$lib/mealplan/saveCopy';
import { isNewerVersion, NO_VERSION, type ListVersion } from '$lib/grocery/deleteStopped';
import { createLeaveWarning } from './leaveWarning';
import { createSaveTracker } from './saveTracker';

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

/** Weeks with changes no relay has confirmed, oldest first, for the status shown while scrolling. */
export interface PlannerSaveStatus {
  /** Waiting to save, or saving. */
  saving: string[];
  /** The last save failed, or the cook has to choose. Sending again by itself doesn't change this. */
  failed: string[];
  /** Set for a moment once a relay has confirmed every change: the week saved last. */
  saved: string | null;
}

const SAVE_DEBOUNCE_MS = 2000;
/** How long "Saved" shows. */
const SAVED_MS = 2000;
/** Waits before sending again when no relay answered or took a save. */
const RESEND_MS = [5000, 15000, 30000, 60000, 120000];
/** After this, Retry signs the week again: a relay may not want one that old. */
const SIGNED_KEPT_MS = 600_000;
/** The planner doesn't wait longer than this for the browser's storage before it loads. */
const PUT_BACK_MS = 3000;
const NONE_SENT: KeptWeek['sent'] = [];

/** A save that's signed, and what it holds. */
interface SignedPlan {
  event: Awaited<ReturnType<typeof signMealPlan>>;
  plan: MealPlan;
  at: number;
}
type NewerPlan = Extract<PlanCheck, { status: 'newer' }>;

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
  /** Date of a newer version that couldn't be unlocked. It still exists if its relay goes quiet. */
  const held = new Map<string, number>();
  /** Saves sent since that version. One can reach a relay even when it looked like it failed. */
  const sent = new Map<string, { version: ListVersion; plan: MealPlan }[]>();
  /** The last save signed. Sent again while the week stays the same, so the signer isn't asked again. */
  const signed = new Map<string, SignedPlan>();
  /** The newer version the cook has to choose about. */
  const choices = new Map<string, NewerPlan>();
  /** Date of the last deletion, made here or somewhere else, that's been taken in. */
  const deletions = new Map<string, number>();
  /** The next of RESEND_MS, and how many have been used. */
  const resends = new Map<string, { timer?: ReturnType<typeof setTimeout>; tries: number }>();
  /** The cook tapped Retry: passed to the next check. */
  const taps = new Map<string, AskAgain>();
  const notices = writable<Record<string, WeekNotice>>({});
  const silentRelays = createSilentRelays();
  const saveStatus = writable<PlannerSaveStatus>({ saving: [], failed: [], saved: null });
  /** The cook asked to save these again, so they're saving until that's done. */
  const retrying = new Set<string>();
  let savedTimer: ReturnType<typeof setTimeout> | undefined;

  /** This account's unsaved weeks, as kept in this browser by this tab. */
  let kept: KeptTab<KeptWeek> | null = null;
  /** What was last kept of each, so nothing is written twice. */
  const lastKept = new Map<string, unknown[]>();
  /** More kept changes to a week that still has unsaved ones here. Each waits its turn. */
  const keptWaiting = new Map<string, Copy<KeptWeek>[]>();
  let puttingBack: Promise<void> | null = null;
  let stopWaitingForSignIn: (() => void) | null = null;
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
    const failed = unsaved.filter(hasFailed);
    const saving = unsaved.filter((weekId) => !failed.includes(weekId));
    if (unsaved.length || justSaved) clearTimeout(savedTimer);
    const now = get(saveStatus);
    const saved = unsaved.length ? null : (justSaved ?? now.saved);
    const same =
      now.saved === saved && `${now.saving}` === `${saving}` && `${now.failed}` === `${failed}`;
    if (!same) saveStatus.set({ saving, failed, saved });
    if (saved && justSaved) {
      savedTimer = setTimeout(() => saveStatus.update((s) => ({ ...s, saved: null })), SAVED_MS);
    }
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
    if (why === 'unconfirmed') sendLater(weekId);
    return false;
  }

  /** Relays can be connected and still too slow, so don't count on a reconnect. */
  function sendLater(weekId: string): void {
    const tries = resends.get(weekId)?.tries ?? 0;
    clearTimeout(resends.get(weekId)?.timer);
    if (tries >= RESEND_MS.length) return;
    const timer = setTimeout(() => void performSave(weekId), RESEND_MS[tries]);
    resends.set(weekId, { timer, tries: tries + 1 });
  }
  function stopResending(weekId: string): void {
    clearTimeout(resends.get(weekId)?.timer);
    resends.delete(weekId);
  }

  /** The connection is back. Only for saves that were waiting on relays: never ask a signer again here. */
  function sendUnconfirmed(): void {
    for (const weekId of unsavedWeeks()) {
      if (get(notices)[weekId]?.why !== 'unconfirmed') continue;
      stopResending(weekId);
      void performSave(weekId);
    }
  }

  function scheduleSave(weekId: string): void {
    tracker.edited(weekId);
    stopResending(weekId);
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

  /** The page may still be getting its session back. `$userPublickey` is there before that. */
  async function whenRestored(): Promise<AuthManager> {
    const auth = await whenAuthManagerCreated();
    await auth.whenRestored();
    return auth;
  }
  /** Not so for a locked passkey session, though `$userPublickey` is set. */
  function isSignedIn(auth: AuthManager): boolean {
    const { isAuthenticated, publicKey } = auth.getState();
    return isAuthenticated && publicKey === get(userPublickey);
  }

  /**
   * Put back what closed tabs kept for this account, once it's signed in. Resolves
   * when that's on screen, so it's there before anything loads. Sending comes after.
   */
  function putBackKept(): Promise<void> {
    if (!browser || !get(userPublickey)) return Promise.resolve();
    if (puttingBack) return puttingBack;
    const startedIn = generation;
    const pickUp = () =>
      keptHere().pickUp((copies) => {
        if (startedIn === generation) copies.forEach(putBack);
      });
    const failed = (error: unknown) =>
      console.warn('[PlannerStore] Could not read kept changes:', error);
    const pickedUp = keptHere()
      .anyElsewhere()
      .then(async (any) => {
        // Nothing to put back, so nothing to wait for.
        if (!any) return;
        const auth = await whenRestored();
        if (startedIn !== generation) return;
        if (isSignedIn(auth)) return pickUp();
        // Locked, or its signer isn't back: nothing is opened or shown until it is.
        const stop = auth.subscribe(() => {
          if (startedIn !== generation || !isSignedIn(auth)) return;
          stopWaitingForSignIn?.();
          pickUp().catch(failed);
        });
        stopWaitingForSignIn = () => {
          stop();
          stopWaitingForSignIn = null;
        };
      })
      .catch(failed);
    const longEnough = new Promise<void>((resolve) => setTimeout(resolve, PUT_BACK_MS));
    return (puttingBack = Promise.race([pickedUp, longEnough]));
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
    sent.set(weekId, tries);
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
    putOnScreen(weekId, left.mine);
    if (left.mineChanged) return unsavedChanged();
    tracker.mark(weekId)();
    stopResending(weekId);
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

  /** The cook's changes now go on top of `newer`, and `plan` is the two together. */
  function accept(weekId: string, newer: NewerPlan, plan: MealPlan, changed: boolean): void {
    shown.set(weekId, newer.version);
    bases.set(weekId, newer.plan);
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
    // The one the cook has to choose about is still there if its relay goes quiet.
    if (check.status === 'same') check = choices.get(weekId) ?? check;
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
    for (const [weekId, { at }] of shown) tracker.sawVersion(weekId, at);
    set({ ...state, weeks, loading: false, saving: false });
    edited.forEach(scheduleSave);
    for (const weekId of beingSaved) void performSave(weekId);
    if (state.initialized) void loadWeeks(neighborhood(state.currentWeekId), true);
    return true;
  }
  /** The cook is back at this tab or window, maybe from signing out in another. */
  const lookAgain = () => {
    if (document.visibilityState !== 'hidden' && unsavedWeeks().length) void deletedElsewhere();
  };

  /** Save what's been edited so far. Publishes nothing when there's no unsaved edit. */
  async function publishEdits(weekId: string): Promise<void> {
    // This sends the latest edit, so that edit's own timer would only send it again.
    clearTimeout(saveTimers.get(weekId));
    saveTimers.delete(weekId);
    if (!tracker.isDirty(weekId)) return;
    clearTimeout(resends.get(weekId)?.timer);
    const startedIn = generation;
    // Weeks are cleared when the account changes, so these belong to this one.
    const pubkey = get(userPublickey);
    const again = taps.get(weekId);
    taps.delete(weekId);
    update((s) => ({ ...s, saving: true }));

    const check = (): Promise<PlanCheck> => {
      const versions = {
        have: shown.get(weekId) ?? NO_VERSION,
        known: held.get(weekId) ?? 0,
        seenDeletion: deletions.get(weekId) ?? 0
      };
      return checkMealPlan(weekId, versions, silentRelays, again).catch((error): PlanCheck => {
        console.error('[PlannerStore] Failed to check for a newer week:', error);
        return { status: 'unavailable' };
      });
    };

    let newest = await check();
    for (let changedMeanwhile = 0; ;) {
      if (await deletedElsewhere()) return;
      if (startedIn !== generation || !takeNewest(weekId, newest)) return;
      // Everything changed here was already there.
      if (!tracker.isDirty(weekId)) break;

      const done = tracker.mark(weekId);
      const plan = planOf(weekId);
      if (!plan) return;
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

        // A signer can take minutes, and one may have been saved somewhere else since.
        newest = await check();
        if (startedIn !== generation) return;
        if (newest.status !== 'same') {
          // Drop what was signed and start from the newer one, but only once.
          if (newest.status === 'newer' && ++changedMeanwhile === 2) {
            return void notSaved(weekId, 'changed');
          }
          if (newest.status === 'newer' && signerAsks()) setNotice(weekId, { signingAgain: true });
          continue;
        }
      }

      if ((await deletedElsewhere()) || startedIn !== generation) return;
      const version = { at: save.event.created_at ?? 0, id: save.event.id };
      const earlier = (sent.get(weekId) ?? []).filter((s) => s.version.id !== version.id);
      sent.set(weekId, [...earlier, { version, plan }]);
      keepUnsaved();
      try {
        await publishMealPlan(save.event, pubkey);
      } catch (error) {
        console.error('[PlannerStore] Failed to publish week:', error);
        if (startedIn === generation) notSaved(weekId, 'unconfirmed');
        return;
      }
      if (startedIn !== generation) return;
      done();
      shown.set(weekId, version);
      bases.set(weekId, plan);
      sent.delete(weekId);
      signed.delete(weekId);
      tracker.sawVersion(weekId, version.at);
      break;
    }
    stopResending(weekId);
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

  /** Switching tab, locking the phone or closing the page. A failed save isn't retried here. */
  const saveWhenHidden = () => {
    if (document.visibilityState === 'hidden') void flushPendingSaves();
    else lookAgain();
  };
  const saveOnPageHide = () => {
    kept?.leave();
    void flushPendingSaves();
  };
  /** Back, to a page the browser had put aside. */
  const keepAgain = ({ persisted }: PageTransitionEvent) => {
    if (!persisted) return;
    kept?.back();
    // Another tab may have picked them up meanwhile.
    lastKept.clear();
    keepUnsaved();
  };

  function clearAllTimers(): void {
    for (const timer of saveTimers.values()) {
      clearTimeout(timer);
    }
    saveTimers.clear();
  }

  /** Fetch the given weeks in one multi-#d call, skipping loaded ones. */
  async function loadWeeks(weekIds: string[], force = false, tap?: WeekTap): Promise<void> {
    const loadedIn = generation;
    await putBackKept();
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

    update((s) => {
      const weeks = { ...s.weeks };
      const staleWeeks = new Set(s.staleWeeks);
      for (const weekId of targets) {
        const result = results.get(weekId);
        const fetchedAt = result?.event?.created_at ?? 0;
        const onScreen = weeks[weekId];
        staleWeeks.delete(weekId);
        // Dinner changes put a newer version in place, maybe while this fetch was under way.
        if (
          tracker.adoptions(weekId) !== before.get(weekId) ||
          (tracker.adoptions(weekId) > 0 && fetchedAt < tracker.version(weekId))
        ) {
          continue;
        }
        // Edited while this fetch was under way.
        if (tracker.isDirty(weekId)) continue;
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
    stopWaitingForSignIn?.();
    borrowed.clear();
    puttingBack = null;
    lastKept.clear();
    keptWaiting.clear();
    clearAllTimers();
    pendingSaves.clear();
    saveAgain.clear();
    retrying.clear();
    clearTimeout(savedTimer);
    tracker.clear();
    for (const { timer } of resends.values()) clearTimeout(timer);
    for (const map of [shown, bases, held, sent, signed, choices, deletions, resends, taps]) {
      map.clear();
    }
    silentRelays.clear();
    notices.set({});
    saveStatus.set({ saving: [], failed: [], saved: null });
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
      if (typeof document === 'undefined') return;
      document.addEventListener('visibilitychange', saveWhenHidden);
      window.addEventListener('pagehide', saveOnPageHide);
      window.addEventListener('pageshow', keepAgain);
      window.addEventListener('focus', lookAgain);
      window.addEventListener('online', sendUnconfirmed);
    },

    /** My Kitchen opened: put back what an earlier visit couldn't send, and send it. */
    putBackKept,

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
      await putBackKept();
      const auth = await whenRestored();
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
      stopResending(weekId);
      retrying.add(weekId);
      unsavedChanged();
      await performSave(weekId);
    },

    /** The cook chose their own version of what both sides changed. The rest of both is kept. */
    async keepMine(weekId: string): Promise<void> {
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
      const newer = choices.get(weekId);
      const mine = planOf(weekId);
      if (!newer || !mine || pendingSaves.has(weekId)) return;
      const both = combineWith(weekId, mine, newer.plan);
      const plan = newer.readOnly ? newer.plan : both.newer;
      accept(weekId, newer, plan, !newer.readOnly && both.newerChanged);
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
        stopResending(weekId);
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

    /** Show a version already on relays. Saves nothing, and doesn't sync groceries. */
    adopt(weekId: string, plan: MealPlan, createdAt: number): void {
      tracker.adopted(weekId);
      const version = { at: createdAt, id: '' };
      const newer: NewerPlan = {
        status: 'newer',
        plan,
        version,
        readOnly: false,
        deleted: false
      };
      // Edited since that version was read: the edit goes on top, and is saved as usual.
      if (tracker.isDirty(weekId)) takeNewest(weekId, newer);
      else accept(weekId, newer, plan, false);
      unsavedChanged();
    },

    /** Flush all pending debounced saves immediately. */
    async saveNow(): Promise<void> {
      await flushPendingSaves();
    },

    clear,

    destroy(): void {
      clearAllTimers();
      clearTimeout(savedTimer);
      leaveWarning.stop();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', saveWhenHidden);
        window.removeEventListener('pagehide', saveOnPageHide);
        window.removeEventListener('pageshow', keepAgain);
        window.removeEventListener('online', sendUnconfirmed);
      }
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
