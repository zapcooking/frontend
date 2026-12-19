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
 * stay here as not saved.
 *
 * schemaVersion > 1 is read-only.
 */

import { writable, derived, get } from 'svelte/store';
import { browser } from '$app/environment';
import { userPublickey } from '$lib/nostr';
import {
  fetchPantry,
  publishPantry,
  signPantry,
  signerAsks,
  type PantryFetchResult
} from '$lib/services/pantryService';
import { createSilentRelays } from '$lib/services/silentRelays';
import type { AskAgain } from '$lib/askAgain';
import { baseFor, combinePantries, type SentSave } from '$lib/pantry/combine';
import { normalizeIngredientName, parseQuantityInput } from '$lib/pantry/normalization';
import {
  createEmptyPantry,
  generatePantryItemId,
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

type Loaded = Extract<PantryFetchResult, { status: 'ok' }>;
/** Which of two versions is newer is decided as relays do: by date, then the lowest id. */
interface Version {
  at: number;
  id: string;
}
const NONE: Version = { at: 0, id: '' };
const versionOf = (event: { created_at?: number; id: string }): Version => ({
  at: event.created_at ?? 0,
  id: event.id
});
const isNewer = (a: Version, b: Version) => a.at > b.at || (a.at === b.at && a.id < b.id);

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
  /** A newer version the changes here can't go on top of. `loaded`: from a newer app, for `useNewer`. */
  let held: Version & { loaded?: Loaded } = NONE;
  const silentRelays = createSilentRelays();
  /** Saves sent this session. One can reach a relay even when it looked like it failed. */
  let sent: SentSave[] = [];
  /** Removed here but kept, until the save that says so is done. */
  let kept = new Set<string>();
  /** The cook tapped Try again: passed to the next read. */
  let tap: AskAgain | undefined;
  let edits = 0;
  let savedEdits = 0;
  /** Goes up when the store is cleared, so work for the last account is dropped. */
  let generation = 0;

  const hasUnsavedEdit = () => edits > savedEdits;

  const warnBeforeLeaving = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    // Some browsers only ask when this is set.
    event.returnValue = true;
  };

  /** Call when an edit is made or saved. Closing or reloading the page would lose the unsaved ones. */
  function noteUnsaved(): void {
    const unsaved = hasUnsavedEdit();
    if (unsaved === get({ subscribe }).unsaved) return;
    update((s) => ({ ...s, unsaved }));
    if (typeof window === 'undefined') return;
    if (unsaved) window.addEventListener('beforeunload', warnBeforeLeaving);
    else window.removeEventListener('beforeunload', warnBeforeLeaving);
  }

  function notSaved(why: NotSaved): false {
    update((s) => ({ ...s, notSaved: why }));
    return false;
  }

  /**
   * Take in what relays have now. False when the cook's changes can't go on top of
   * it, and so can't be saved.
   */
  function takeNewest(result: PantryFetchResult): boolean {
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
      held = { ...found, loaded: result };
      return notSaved('newer-app');
    }
    const mine = get({ subscribe }).pantry;
    const combined = combinePantries(
      baseFor({ id: found.id, pantry: result.pantry }, base, sent),
      mine,
      result.pantry
    );
    for (const item of combined.kept) kept.add(item.id);
    version = found;
    base = result.pantry;
    if (!combined.changed) savedEdits = edits;
    update((s) => ({ ...s, pantry: combined.pantry }));
    noteUnsaved();
    return true;
  }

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
    const again = tap;
    tap = undefined;
    update((s) => ({ ...s, saving: true }));
    const read = () =>
      fetchPantry({ beforeSave: silentRelays, have: version.id, again }).catch(
        (error): PantryFetchResult => {
          console.error('[PantryStore] Failed to check for a newer pantry:', error);
          return { status: 'unavailable' };
        }
      );
    try {
      let newest: PantryFetchResult | null = null;
      let changedMeanwhile = 0;
      while (hasUnsavedEdit()) {
        if (!isReady(get({ subscribe })) || !owner) return;
        newest ??= await read();
        if (startedIn !== generation) return;
        if (!takeNewest(newest)) return;
        newest = null;
        // Everything changed here was already there.
        if (!hasUnsavedEdit()) break;

        const edit = edits;
        const { pantry } = get({ subscribe });
        let event;
        try {
          event = await signPantry(pantry, {
            pubkey: owner,
            after: Math.max(version.at, held.at)
          });
        } catch (error) {
          console.error('[PantryStore] Failed to sign pantry:', error);
          if (startedIn === generation) notSaved('refused');
          return;
        }
        if (startedIn !== generation) return;
        update((s) => ({ ...s, signingAgain: false }));

        // A signer can take minutes, and one may have been saved somewhere else since.
        const check = await read();
        if (startedIn !== generation) return;
        if (check.status === 'unavailable') return void notSaved('unconfirmed');
        const now = 'event' in check ? versionOf(check.event) : version;
        if (isNewer(now, version) || isNewer(held, version)) {
          // Drop what was signed and start from the newer one, but only once.
          if (++changedMeanwhile === 2) return void notSaved('changed');
          newest = check;
          if (check.status === 'ok' && !check.readOnly && signerAsks()) {
            update((s) => ({ ...s, signingAgain: true }));
          }
          continue;
        }

        sent.push({ id: event.id, pantry });
        try {
          await publishPantry(event, owner);
        } catch (error) {
          console.error('[PantryStore] Failed to publish pantry:', error);
          if (startedIn === generation) notSaved('unconfirmed');
          return;
        }
        if (startedIn !== generation) return;
        changedMeanwhile = 0;
        savedEdits = edit;
        version = versionOf(event);
        base = pantry;
        noteUnsaved();
      }
      finished();
    } finally {
      if (startedIn === generation) update((s) => ({ ...s, saving: false, signingAgain: false }));
    }
  }

  /** Everything is saved. Say which removed items are back. */
  function finished(): void {
    const { items } = get({ subscribe }).pantry;
    const names = items.filter((i) => kept.has(i.id)).map((i) => i.name);
    kept = new Set();
    update((s) => ({
      ...s,
      lastSaved: Date.now(),
      // Relays answered just before this.
      loadFailed: false,
      error: null,
      notSaved: null,
      kept: names.length ? names : s.kept
    }));
  }

  function mutate(mutator: (pantry: Pantry) => Pantry): boolean {
    const state = get({ subscribe });
    if (!isEditable(state) || !owner || owner !== get(userPublickey)) return false;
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
    // So the load brings the edit back, rather than undoing it.
    tap = again ?? tap;
    cancelSaveTimer();
    await saveEdits();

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
      // The save just before this couldn't finish. What's here stays, on top of anything newer.
      const ready = takeNewest(result);
      update((s) => ({ ...s, loading: false, loadFailed: false }));
      if (ready && hasUnsavedEdit()) scheduleSave();
      else if (ready) finished();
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
      version = found;
      base = loaded;
    }
    owner = pubkey;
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
      if (typeof window !== 'undefined') {
        window.addEventListener('online', () => {
          if (hasUnsavedEdit()) void this.saveNow();
        });
      }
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

    /** Save an unsaved edit now, without waiting. Does nothing when there isn't one. */
    async saveNow(): Promise<void> {
      cancelSaveTimer();
      await saveEdits();
    },

    /** Try again, on changes that weren't saved. */
    async retrySave(again: AskAgain): Promise<void> {
      tap = again;
      await this.saveNow();
    },

    /** The cook has read which items were kept. */
    dismissKept(): void {
      update((s) => ({ ...s, kept: [] }));
    },

    /** Use the pantry from a newer app. The cook's unsaved changes are dropped. */
    useNewer(): void {
      const newer = held.loaded;
      if (!newer || get({ subscribe }).notSaved !== 'newer-app') return;
      cancelSaveTimer();
      // So a save under way can't finish with the changes that were just dropped.
      generation += 1;
      saving = loading = null;
      savedEdits = edits;
      version = versionOf(newer.event);
      base = newer.pantry;
      held = NONE;
      kept = new Set();
      update((s) => ({
        ...s,
        pantry: newer.pantry,
        readOnly: true,
        loading: false,
        saving: false,
        signingAgain: false,
        notSaved: null,
        error: null
      }));
      noteUnsaved();
    },

    clear(): void {
      cancelSaveTimer();
      generation += 1;
      saving = loading = owner = base = null;
      tap = undefined;
      version = held = NONE;
      silentRelays.clear();
      sent = [];
      kept = new Set();
      edits = savedEdits = 0;
      noteUnsaved();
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
export const pantryInitialized = derived(pantryStore, ($s) => $s.initialized);
/** The last load got no answer: say so, and never call the pantry empty. */
export const pantryLoadFailed = derived(pantryStore, ($s) => $s.loadFailed);
export const pantryEditable = derived(pantryStore, isEditable);
export const pantryReadOnly = derived(pantryStore, ($s) => $s.readOnly);
export const pantryDecryptFailed = derived(pantryStore, ($s) => $s.decryptFailed);
export const pantryNotSaved = derived(pantryStore, ($s) => $s.notSaved);
export const pantrySigningAgain = derived(pantryStore, ($s) => $s.signingAgain);
export const pantryKept = derived(pantryStore, ($s) => $s.kept);
