/**
 * Between the synced items and where the features keep theirs on this device:
 * `$lib/kitchenProfile/profile` and `$lib/keepers/keepers`. The nutrition goal
 * and "Swaps I always make" don't sync, and stay as they are.
 */
import {
  keepersStorageKey,
  KEEPERS_VERSION,
  readKeepers,
  writeKeepers,
  type Keeper
} from '$lib/keepers/keepers';
import {
  KITCHEN_MEMORY_SOURCES,
  KITCHEN_PROFILE_SCHEMA_VERSION,
  kitchenProfileStorageKey,
  localDay,
  readKitchenMemory,
  writeKitchenProfile,
  type KitchenMemorySource,
  type KitchenProfile
} from '$lib/kitchenProfile/profile';
import type { LocalItems, SyncState } from './device';
import { compareBytes, dict, SYNCED_FIELDS } from './record';
import type { SyncStorage } from './storage';

/**
 * Null when something is stored that this version can't read. The features treat
 * that as empty; here it would look as if the cook had removed everything.
 */
export function readLocalItems(
  storage: SyncStorage,
  pubkey: string
): Omit<LocalItems, 'autoMemory'> | null {
  const readable = (key: string | null, version: number): boolean => {
    if (!key) return false;
    try {
      const raw = storage.getItem(key);
      if (raw === null) return true;
      const v = JSON.parse(raw)?.v;
      return typeof v === 'number' && v <= version;
    } catch {
      return false;
    }
  };
  if (
    !readable(kitchenProfileStorageKey(pubkey), KITCHEN_PROFILE_SCHEMA_VERSION) ||
    !readable(keepersStorageKey(pubkey), KEEPERS_VERSION)
  ) {
    return null;
  }
  const { profile, meta } = readKitchenMemory(storage, pubkey);
  const fields: LocalItems['fields'] = {};
  for (const field of SYNCED_FIELDS) {
    const value = profile[field];
    if (value === undefined) continue;
    const source = meta[field]?.source;
    fields[field] = source ? { value, source } : { value };
  }
  const favorites = dict(
    readKeepers(storage, pubkey).map(({ a, hash, on }) => [a, { hash, on }] as const)
  );
  return { fields, favorites };
}

/** False when it couldn't all be stored. Then `SyncState` must not be stored either. */
export function writeLocalItems(
  storage: SyncStorage,
  pubkey: string,
  items: Pick<SyncState, 'fields' | 'favorites'>
): boolean {
  const { profile, meta } = readKitchenMemory(storage, pubkey);
  const nextProfile: Record<string, unknown> = { ...profile };
  const nextMeta = { ...meta };
  for (const field of SYNCED_FIELDS) {
    const item = items.fields[field];
    const before = nextMeta[field];
    delete nextProfile[field];
    delete nextMeta[field];
    if (!item || item.removed) continue;
    nextProfile[field] = item.value;
    const source = item.source as KitchenMemorySource;
    if (!KITCHEN_MEMORY_SOURCES.includes(source)) continue;
    const unchanged = before?.source === source && profile[field] === item.value;
    nextMeta[field] = unchanged ? before : { source, on: localDay(new Date(item.at * 1000)) };
  }

  const old = readKeepers(storage, pubkey);
  const place = new Map(old.map(({ a }, i) => [a, i]));
  const kept: Array<Keeper & { at: number }> = [];
  for (const [a, item] of Object.entries(items.favorites)) {
    if (!item.removed) kept.push({ a, hash: item.hash, on: item.on, at: item.at });
  }
  // Oldest first, as the list is kept. Those dated together stay in the order they had.
  kept.sort(
    (x, y) =>
      x.at - y.at ||
      (place.get(x.a) ?? Infinity) - (place.get(y.a) ?? Infinity) ||
      compareBytes(x.on, y.on) ||
      compareBytes(x.a, y.a)
  );
  const keepers = kept.map(({ a, hash, on }) => ({ a, hash, on }));
  const same = JSON.stringify(old) === JSON.stringify(keepers);
  return (
    writeKitchenProfile(storage, pubkey, nextProfile as KitchenProfile, nextMeta) &&
    (same || writeKeepers(storage, pubkey, keepers))
  );
}
