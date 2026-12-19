/**
 * Pantry Store
 *
 * Reactive state over pantryService, mirroring groceryStore / plannerStore:
 * optimistic local mutations, a single debounced save, and a
 * userPublickey-watcher logout clear.
 *
 * Pantry is one list per user, saved as ONE record: every save replaces all of
 * it. So nothing can be edited or saved until this account's pantry has loaded,
 * or relays have confirmed there isn't one.
 *
 * schemaVersion > 1 is read-only.
 */

import { writable, derived, get } from 'svelte/store';
import { browser } from '$app/environment';
import { userPublickey } from '$lib/nostr';
import { fetchPantry, savePantry } from '$lib/services/pantryService';
import { normalizeIngredientName, parseQuantityInput } from '$lib/pantry/normalization';
import {
  createEmptyPantry,
  generatePantryItemId,
  nowUnixSeconds,
  type Pantry,
  type PantryItem
} from '$lib/pantry/schema';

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
  decryptFailed: false
});

const isEditable = (s: PantryStoreState) => s.initialized && !s.readOnly && !s.decryptFailed;

function createPantryStore() {
  const { subscribe, set, update } = writable<PantryStoreState>(initialState());

  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let saving: Promise<void> | null = null;
  let loading: Promise<void> | null = null;
  let pubkeyUnsubscribe: (() => void) | null = null;
  let lastPubkey: string | null | undefined = undefined;

  /** Whose pantry this is. Null until one loads. */
  let owner: string | null = null;
  /** Date (seconds) of the newest version seen here. */
  let version = 0;
  let edits = 0;
  let savedEdits = 0;
  /** Goes up when the store is cleared, so work for the last account is dropped. */
  let generation = 0;

  const hasUnsavedEdit = () => edits > savedEdits;

  function cancelSaveTimer(): void {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
  }

  function scheduleSave(): void {
    cancelSaveTimer();
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void saveEdits();
    }, SAVE_DEBOUNCE_MS);
  }

  /** Save what's been edited. Publishes nothing when there's no unsaved edit. */
  function saveEdits(): Promise<void> {
    // A save already under way picks up edits made since it started.
    if (saving) return saving;
    if (!hasUnsavedEdit()) return Promise.resolve();
    const run = publishEdits().finally(() => {
      if (saving === run) saving = null;
    });
    return (saving = run);
  }

  async function publishEdits(): Promise<void> {
    const startedIn = generation;
    update((s) => ({ ...s, saving: true }));
    try {
      while (hasUnsavedEdit()) {
        const state = get({ subscribe });
        if (!isEditable(state) || !owner) break;
        const edit = edits;
        const event = await savePantry(state.pantry, { pubkey: owner, after: version });
        if (startedIn !== generation) return;
        savedEdits = edit;
        version = Math.max(version, event.created_at ?? 0);
        update((s) => ({ ...s, lastSaved: Date.now(), error: null }));
      }
    } catch (error) {
      console.error('[PantryStore] Failed to save pantry:', error);
      if (startedIn !== generation) return;
      update((s) => ({
        ...s,
        error: error instanceof Error ? error.message : 'Failed to save pantry'
      }));
    } finally {
      if (startedIn === generation) update((s) => ({ ...s, saving: false }));
    }
  }

  function mutate(mutator: (pantry: Pantry) => Pantry): boolean {
    const state = get({ subscribe });
    if (!isEditable(state) || !owner || owner !== get(userPublickey)) return false;
    const pantry = mutator(state.pantry);
    if (pantry === state.pantry) return true;
    edits += 1;
    update((s) => ({ ...s, pantry, error: null }));
    scheduleSave();
    return true;
  }

  async function loadPantry(pubkey: string): Promise<void> {
    const startedIn = generation;
    update((s) => ({ ...s, loading: true }));
    // So the load brings the edit back, rather than undoing it.
    cancelSaveTimer();
    await saveEdits();

    const result = await fetchPantry().catch((error) => {
      console.error('[PantryStore] Failed to load pantry:', error);
      return { status: 'unavailable' as const };
    });
    // Signed out, or switched account.
    if (startedIn !== generation) return;

    if (result.status === 'unavailable') {
      update((s) => ({ ...s, loading: false, loadFailed: true }));
      return;
    }
    if (result.status === 'decrypt-failed') {
      version = Math.max(version, result.event.created_at ?? 0);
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

    const loaded = result.status === 'ok' ? result.pantry : createEmptyPantry();
    const loadedVersion = result.status === 'ok' ? (result.event.created_at ?? 0) : 0;
    // There's a newer pantry that couldn't be unlocked, so this isn't the one to edit.
    if (get({ subscribe }).decryptFailed && loadedVersion < version) {
      update((s) => ({ ...s, loading: false }));
      return;
    }
    // Keep what's here if it has an unsaved edit, or relays sent an older one.
    const keep = hasUnsavedEdit() || loadedVersion < version;
    version = Math.max(version, loadedVersion);
    owner = pubkey;
    update((s) => ({
      ...s,
      pantry: keep ? s.pantry : loaded,
      loading: false,
      initialized: true,
      loadFailed: false,
      error: hasUnsavedEdit() ? s.error : null,
      readOnly: result.status === 'ok' && result.readOnly,
      decryptFailed: false
    }));
    if (hasUnsavedEdit()) scheduleSave();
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

  return {
    subscribe,

    init(): void {
      if (!browser) return;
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

    async load(): Promise<void> {
      if (!browser) return;
      const pubkey = get(userPublickey);
      if (!pubkey) {
        this.clear();
        return;
      }
      if (loading) return loading;
      const run = loadPantry(pubkey).finally(() => {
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

    /** Save an unsaved edit now, without waiting. Does nothing when there isn't one. */
    async saveNow(): Promise<void> {
      cancelSaveTimer();
      await saveEdits();
    },

    clear(): void {
      cancelSaveTimer();
      generation += 1;
      saving = loading = owner = null;
      version = edits = savedEdits = 0;
      set(initialState());
    },

    destroy(): void {
      cancelSaveTimer();
      if (pubkeyUnsubscribe) {
        pubkeyUnsubscribe();
        pubkeyUnsubscribe = null;
      }
    }
  };
}

export const pantryStore = createPantryStore();

if (browser) {
  pantryStore.init();
}

export const pantryItems = derived(pantryStore, ($s) => $s.pantry.items);
export const pantryLoading = derived(pantryStore, ($s) => $s.loading);
export const pantrySaving = derived(pantryStore, ($s) => $s.saving);
export const pantryError = derived(pantryStore, ($s) => $s.error);
export const pantryInitialized = derived(pantryStore, ($s) => $s.initialized);
/** The last load got no answer: say so, and never call the pantry empty. */
export const pantryLoadFailed = derived(pantryStore, ($s) => $s.loadFailed);
export const pantryEditable = derived(pantryStore, isEditable);
export const pantryReadOnly = derived(pantryStore, ($s) => $s.readOnly);
export const pantryDecryptFailed = derived(pantryStore, ($s) => $s.decryptFailed);
