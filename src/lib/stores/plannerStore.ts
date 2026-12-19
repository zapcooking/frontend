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
 */

import { writable, derived, get } from 'svelte/store';
import { browser } from '$app/environment';
import { askAgain } from '$lib/askAgain';
import { userPublickey } from '$lib/nostr';
import {
  fetchMealPlans,
  saveMealPlan,
  deleteMealPlan,
  type MealPlanFetchResult,
  type WeekTap
} from '$lib/services/plannerService';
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
import { dinnerChangesFlag } from '$lib/mealplan/dinnerChange/flag';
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

const SAVE_DEBOUNCE_MS = 2000;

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
  /** Goes up when the store is cleared, so a load for the last account is dropped. */
  let generation = 0;

  const unsavedWeeks = () => Object.keys(get({ subscribe }).weeks).filter(tracker.isDirty);
  // The save may finish while the browser is asking, but it can't be counted on:
  // a signer may need to approve it.
  const leaveWarning = createLeaveWarning(
    () => unsavedWeeks().length > 0,
    () => void flushPendingSaves()
  );

  function scheduleSave(weekId: string): void {
    tracker.edited(weekId);
    leaveWarning.update();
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
    const run = (async () => {
      await saveWeek(weekId, false);
      while (startedIn === generation && saveAgain.delete(weekId)) {
        await saveWeek(weekId, true);
      }
      if (startedIn !== generation) return;
      pendingSaves.delete(weekId);
      if (pendingSaves.size === 0) update((s) => ({ ...s, saving: false }));
      leaveWarning.update();
    })();
    pendingSaves.set(weekId, run);
    return tracker.track(weekId, run);
  }

  async function saveWeek(weekId: string, straightAfter: boolean): Promise<void> {
    // This sends the latest edit, so that edit's own timer would only send it again.
    clearTimeout(saveTimers.get(weekId));
    saveTimers.delete(weekId);
    const startedIn = generation;
    // Weeks are cleared when the account changes, so these belong to this one.
    const pubkey = get(userPublickey);
    update((s) => ({ ...s, saving: true }));

    try {
      // Read the LATEST week state (not a captured closure)
      const weekState = get({ subscribe }).weeks[weekId];
      if (weekState?.status === 'ok' && !weekState.readOnly) {
        await tracker.run(weekId, async () => {
          // With Dinner changes on, a save is always dated after the version it replaces.
          // So is one sent straight after another: two in the same second have no order.
          const dated = get(dinnerChangesFlag) || straightAfter;
          const after = dated ? tracker.version(weekId) : undefined;
          const event = await saveMealPlan(weekState.plan, { pubkey, after });
          return event?.created_at;
        });
        if (startedIn !== generation) return;
        update((s) => ({ ...s, lastSaved: Date.now(), error: null }));
        console.log('[PlannerStore] Week saved:', weekId);
      }
    } catch (error) {
      console.error('[PlannerStore] Failed to save week:', error);
      if (startedIn !== generation) return;
      update((s) => ({
        ...s,
        error: error instanceof Error ? error.message : 'Failed to save meal plan'
      }));
    }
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
    await Promise.all([...weeks].map(performSave));
  }

  /** Switching tab, locking the phone or closing the page. A failed save isn't retried here. */
  const saveWhenHidden = () => {
    if (document.visibilityState === 'hidden') void flushPendingSaves();
  };
  const saveOnPageHide = () => void flushPendingSaves();

  function clearAllTimers(): void {
    for (const timer of saveTimers.values()) {
      clearTimeout(timer);
    }
    saveTimers.clear();
  }

  /** Fetch the given weeks in one multi-#d call, skipping loaded ones. */
  async function loadWeeks(weekIds: string[], force = false, tap?: WeekTap): Promise<void> {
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
      await saveUnsaved();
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

    /** Delete a week's plan (kind-5) and reset it to an empty editable plan. */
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
      const editsGone = tracker.mark(weekId);

      try {
        await deleteMealPlan(weekId);
        editsGone();
        leaveWarning.update();
        update((s) => ({
          ...s,
          weeks: {
            ...s.weeks,
            [weekId]: {
              status: 'ok',
              plan: createEmptyMealPlan(weekId),
              readOnly: false
            }
          },
          error: null
        }));
        notifyMealPlanMutated(
          weekId,
          createEmptyMealPlan(weekId),
          deleted?.status === 'ok' ? deleted.plan : undefined
        );
      } catch (error) {
        console.error('[PlannerStore] Failed to delete week:', error);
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
      tracker.sawVersion(weekId, createdAt);
      update((s) => ({
        ...s,
        weeks: { ...s.weeks, [weekId]: { status: 'ok', plan, readOnly: false } }
      }));
    },

    /** Flush all pending debounced saves immediately. */
    async saveNow(): Promise<void> {
      await flushPendingSaves();
    },

    clear(): void {
      generation += 1;
      clearAllTimers();
      pendingSaves.clear();
      saveAgain.clear();
      tracker.clear();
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
    },

    destroy(): void {
      clearAllTimers();
      leaveWarning.stop();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', saveWhenHidden);
        window.removeEventListener('pagehide', saveOnPageHide);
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
