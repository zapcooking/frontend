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
 */

import { writable, derived, get } from 'svelte/store';
import { browser } from '$app/environment';
import { userPublickey } from '$lib/nostr';
import {
  fetchGroceryLists,
  saveGroceryList,
  checkBeforeDelete,
  publishGroceryDeletion,
  signGroceryDeletion,
  createEmptyList,
  createGroceryItem,
  type GroceryList,
  type GroceryListEvent,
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
  type GroceryRequirement,
  type SnapshotList
} from '$lib/grocery/requirements';
import { unknownFields } from '$lib/grocery/unknownFields';
import { registerMealPlanGrocerySync } from '$lib/grocery/hooks';
import { weekDisplayRange } from '$lib/mealplan/week';
import type { MealPlan } from '$lib/mealplan/schema';
import { dinnerChangesFlag } from '$lib/mealplan/dinnerChange/flag';
import { isSignerConnected } from '$lib/signerConnected';
import { askAgain, isOver, type AskAgain } from '$lib/askAgain';
import { NEWER_LOCKED } from '$lib/grocery/lockedCopy';
import type {
  ConfirmedDelete,
  DeleteResult,
  DeleteStopped,
  ListVersion
} from '$lib/grocery/deleteStopped';
import { createSilentRelays } from '$lib/services/silentRelays';
import { createSaveTracker } from './saveTracker';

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
  /** Why the last save failed. */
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

export function toSnapshot(list: GroceryList): SnapshotList {
  return {
    ...list,
    pantryCovered: list.pantryCovered?.map((item) => ({
      ...unknownFields('pantryCovered', item),
      name: item.name,
      quantity: item.quantity,
      normalizedName: item.normalizedName || groceryConsolidationKey(item.name),
      category: canonicalizeGroceryCategory(item.category, item.name),
      unit: item.unit,
      sources: item.sources || (item.recipeId
        ? [{
            recipeId: item.recipeId,
            occurrenceId: `recipe:${item.recipeId}`,
            quantity: item.quantity,
            originalName: item.name
          }]
        : [])
    }))
  };
}

export function fromSnapshot(snapshot: SnapshotList, previous: GroceryList): GroceryList {
  return {
    ...previous,
    ...snapshot,
    items: snapshot.items as GroceryItem[],
    recipeLinks: snapshot.recipeLinks,
    pantryCovered: snapshot.pantryCovered,
    pantryOverrides: snapshot.pantryOverrides,
    sourceWeekId: snapshot.sourceWeekId,
    stats: snapshot.stats,
    unresolvedRecipes: snapshot.unresolvedRecipes,
    updatedAt: snapshot.updatedAt
  };
}

// ═══════════════════════════════════════════════════════════════
// STORE CREATION
// ═══════════════════════════════════════════════════════════════

function createGroceryStore() {
  const { subscribe, set, update } = writable<GroceryStoreState>({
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

  // Debounce timers for saves (keyed by list ID)
  const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  
  // Pending saves queue (for lists being saved)
  const pendingSaves = new Set<string>();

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
  const silentRelays = createSilentRelays();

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

  /** One save. With Dinner changes on, it's always dated after the version it replaces. */
  function publish(list: GroceryList): Promise<void> {
    return tracker.run(list.id, async () => {
      // Saving would replace a newer version that nobody has seen.
      if ((locked.get(list.id) ?? 0) > tracker.version(list.id)) {
        throw new Error(NEWER_LOCKED);
      }
      const after = get(dinnerChangesFlag) ? tracker.version(list.id) : undefined;
      const pubkey = get(userPublickey);
      const event = await saveGroceryList(list, { pubkey, after });
      if (event && get(userPublickey) === pubkey) {
        shown.set(list.id, { at: event.created_at ?? 0, id: event.id });
      }
      return event?.created_at;
    });
  }

  /**
   * Schedule a debounced save for a list
   */
  function scheduleSave(listId: string): void {
    tracker.edited(listId);
    // Clear existing timer for this list
    const existingTimer = saveTimers.get(listId);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    // Schedule new save
    const timer = setTimeout(async () => {
      saveTimers.delete(listId);
      await performSave(listId);
    }, SAVE_DEBOUNCE_MS);

    saveTimers.set(listId, timer);
  }

  /**
   * Actually perform the save to Nostr
   */
  function performSave(listId: string): Promise<void> {
    return tracker.track(listId, saveList(listId));
  }

  async function saveList(listId: string): Promise<void> {
    // Don't save if already saving this list
    if (pendingSaves.has(listId)) {
      return;
    }

    pendingSaves.add(listId);
    update(s => ({ ...s, saving: true }));

    try {
      // Get latest version of the list from store
      const currentState = get({ subscribe });
      const currentList = currentState.lists.find(l => l.id === listId);
      
      if (currentList) {
        await publish(currentList);
        update(s => ({ 
          ...s, 
          lastSaved: Date.now(),
          error: null
        }));
        console.log('[GroceryStore] List saved:', listId);
      }
    } catch (error) {
      console.error('[GroceryStore] Failed to save list:', error);
      update(s => ({ 
        ...s, 
        error: error instanceof Error ? error.message : 'Failed to save list'
      }));
    } finally {
      pendingSaves.delete(listId);
      
      // Only set saving to false if no more pending saves
      if (pendingSaves.size === 0) {
        update(s => ({ ...s, saving: false }));
      }
    }
  }

  /**
   * Flush all pending saves immediately
   */
  async function flushPendingSaves(): Promise<void> {
    const currentState = get({ subscribe });
    
    // Clear all timers and save immediately
    for (const [listId, timer] of saveTimers) {
      clearTimeout(timer);
      saveTimers.delete(listId);
      
      const list = currentState.lists.find(l => l.id === listId);
      if (list) {
        await performSave(listId);
      }
    }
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

  return {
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
      const before = new Map(
        get({ subscribe }).lists.map((list) => [list.id, tracker.adoptions(list.id)])
      );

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
      update(s => {
        const lists = mergeLoaded(s.lists, result.lists, before, complete);
        for (const { list, event } of result.lists) {
          if (lists.includes(list)) shown.set(list.id, { at: event.created_at ?? 0, id: event.id });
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

    /** Try again, on a list whose edit wasn't saved: loads again, then saves what it can. */
    async retryUnsaved(listId: string): Promise<void> {
      await this.load({ again: askAgain(), listId });
      for (const { id } of get({ subscribe }).lists) {
        if (tracker.isDirty(id)) await performSave(id);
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
      const newList = createEmptyList(title);

      // Add to local state immediately
      update(s => ({
        ...s,
        lists: [newList, ...s.lists],
        error: null
      }));

      // Save to Nostr (immediately, no debounce for new lists)
      try {
        tracker.edited(newList.id);
        await tracker.track(newList.id, publish(newList));
        update(s => ({ ...s, lastSaved: Date.now() }));
      } catch (error) {
        console.error('[GroceryStore] Failed to save new list:', error);
        update(s => ({ 
          ...s, 
          error: error instanceof Error ? error.message : 'Failed to create grocery list'
        }));
        // Keep in local state even if save fails - will retry on next change
      }

      return newList;
    },

    /**
     * Update a list's metadata (title, notes)
     */
    updateList(
      listId: string, 
      updates: Partial<Pick<GroceryList, 'title' | 'notes' | 'recipeLinks' | 'pantryCovered' | 'pantryOverrides' | 'sourceWeekId' | 'stats' | 'unresolvedRecipes'>>
    ): void {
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
      const waiting = ids.filter((id) => saveTimers.has(id));
      for (const id of waiting) {
        clearTimeout(saveTimers.get(id));
        saveTimers.delete(id);
      }
      await Promise.all(ids.map((id) => tracker.settle(id, async () => {})));

      // The name to look for now, or the one the cook chose if it's no longer there.
      const title = (id: string) =>
        (onScreen(id)?.title ?? confirmed.titles.get(id)) || 'Grocery List';
      const stop = (stopped: DeleteStopped): DeleteResult => {
        if (get(userPublickey) === pubkey) waiting.forEach(scheduleSave);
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
      for (const [id, at] of found.locked) locked.set(id, at);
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
      if (get(userPublickey) === pubkey) {
        update((s) => ({ ...s, lists: s.lists.filter((list) => !ids.includes(list.id)) }));
      }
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

      try {
        tracker.edited(populated.id);
        await tracker.track(populated.id, publish(populated));
        update((s) => ({ ...s, lastSaved: Date.now() }));
      } catch (error) {
        console.error('[GroceryStore] Failed to save week grocery list:', error);
        update((s) => ({
          ...s,
          error: error instanceof Error ? error.message : 'Failed to create grocery list'
        }));
      }

      return populated;
    },

    mergeRequirements(
      listId: string,
      requirements: GroceryRequirement[],
      pantryCovered: GroceryRequirement[] = []
    ): void {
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
      const timer = saveTimers.get(listId);
      if (timer) {
        clearTimeout(timer);
        saveTimers.delete(listId);
      }
      return tracker.settle(listId, () => performSave(listId));
    },

    /** Does this list have an edit that isn't saved? */
    hasUnsavedEdit: (listId: string): boolean => tracker.isDirty(listId),

    /** Date (seconds) of the newest version of this list seen here, or 0. */
    knownVersion: (listId: string): number => tracker.version(listId),

    /** Show a version already on relays, without saving anything. */
    adopt(list: GroceryList, createdAt: number): void {
      tracker.adopted(list.id);
      tracker.sawVersion(list.id, createdAt);
      shown.set(list.id, { at: createdAt, id: '' });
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

    /**
     * Clear the store (call on logout)
     */
    clear(): void {
      clearAllTimers();
      pendingSaves.clear();
      tracker.clear();
      shown.clear();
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
    },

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
 * Derived store: error state
 */
export const groceryError = derived(groceryStore, $store => $store.error);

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
