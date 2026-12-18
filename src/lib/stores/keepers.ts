/**
 * Keepers store: binds `$lib/keepers/keepers` to the signed-in account,
 * with the same rules as the Kitchen Profile store.
 *
 * - Read from this device's localStorage whenever `userPublickey` changes,
 *   so it never holds the previous account's Keepers.
 * - Every write starts from what is stored now, and `storage` events and
 *   focus refresh it, so several tabs agree.
 * - Signed out: empty, and saves are refused. The entry stays on the device.
 *
 * Nothing here calls the network, publishes an event or touches the
 * profile, bookmarks or automatic memory.
 */
import { browser } from '$app/environment';
import { derived, get, writable, type Readable } from 'svelte/store';
import { userPublickey } from '$lib/nostr';
import { localDay } from '$lib/kitchenProfile/profile';
import {
  addKeeper,
  KEEPERS_PREFIX,
  keeperAddress,
  readKeepers,
  undoKeeper,
  writeKeepers,
  type Keeper,
  type KeeperSave,
  type KeeperStorage
} from '$lib/keepers/keepers';

/**
 * Set by the root layout: PUBLIC_KEEPERS_ENABLED and
 * PUBLIC_SOUS_CHEF_COOK_ENABLED must both be exactly 'true'. Off by default.
 */
export const keepersFlag = writable(false);

function storage(): KeeperStorage | null {
  if (!browser) return null;
  try {
    return localStorage;
  } catch {
    return null;
  }
}

function account(): string {
  return String(get(userPublickey) ?? '')
    .trim()
    .toLowerCase();
}

const state = writable<{ pubkey: string; items: Keeper[] }>({ pubkey: '', items: [] });

/** Re-read this account's Keepers from the device. */
export function refreshKeepers(): Keeper[] {
  const pubkey = account();
  const items = readKeepers(storage(), pubkey);
  const now = get(state);
  if (now.pubkey !== pubkey || JSON.stringify(now.items) !== JSON.stringify(items)) {
    state.set({ pubkey, items });
  }
  return items;
}
userPublickey.subscribe(() => void refreshKeepers());

/** The signed-in account's Keepers, oldest first. */
export const keepers: Readable<Keeper[]> = derived(state, ($s) => $s.items);

export type SaveKeeperResult =
  { status: 'saved'; save: KeeperSave } | { status: 'already' } | { status: 'failed' };

/**
 * Save a recipe. `pubkey` is the account whose screen the cook tapped on:
 * if another account is active by now, nothing is saved.
 */
export function saveKeeper(pubkey: string, recipe: { a: string; hash: string }): SaveKeeperResult {
  const a = keeperAddress(recipe.a);
  if (!a || !/^[0-9a-f]{64}$/.test(recipe.hash) || !pubkey || pubkey !== account())
    return { status: 'failed' };
  const items = readKeepers(storage(), pubkey);
  const existing = items.find((k) => k.a === a);
  // Already saved from this same text (say, in another tab): nothing to change.
  if (existing?.hash === recipe.hash) {
    refreshKeepers();
    return { status: 'already' };
  }
  const saved: Keeper = { a, hash: recipe.hash, on: localDay() };
  const next = addKeeper(items, saved);
  if (!writeKeepers(storage(), pubkey, next.items)) return { status: 'failed' };
  refreshKeepers();
  return { status: 'saved', save: { pubkey, saved, previous: next.previous } };
}

/** Put back what was there before `save`. False when the entry has changed since, or can't be written. */
export function undoKeeperSave(save: KeeperSave): boolean {
  if (save.pubkey !== account()) return false;
  const next = undoKeeper(readKeepers(storage(), save.pubkey), save);
  const ok = next !== null && writeKeepers(storage(), save.pubkey, next);
  refreshKeepers();
  return ok;
}

export function removeKeeper(a: string): boolean {
  const pubkey = account();
  const ok = writeKeepers(
    storage(),
    pubkey,
    readKeepers(storage(), pubkey).filter((k) => k.a !== a)
  );
  refreshKeepers();
  return ok;
}

export function removeAllKeepers(): boolean {
  const ok = writeKeepers(storage(), account(), []);
  refreshKeepers();
  return ok;
}

type TabTarget = {
  addEventListener: (type: string, fn: (e: { key?: string | null }) => void) => void;
  removeEventListener: (type: string, fn: (e: { key?: string | null }) => void) => void;
};

/** Refresh when another tab changes this account's Keepers. Returns a stop function. */
export function watchKeepersInOtherTabs(target: TabTarget): () => void {
  const onStorage = (e: { key?: string | null }) => {
    if (e.key == null || e.key.startsWith(KEEPERS_PREFIX)) refreshKeepers();
  };
  const onFocus = () => void refreshKeepers();
  target.addEventListener('storage', onStorage);
  target.addEventListener('focus', onFocus);
  return () => {
    target.removeEventListener('storage', onStorage);
    target.removeEventListener('focus', onFocus);
  };
}

if (browser && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  watchKeepersInOtherTabs(window as unknown as TabTarget);
}
