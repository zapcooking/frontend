/**
 * Keepers: recipes the cook tapped "Make again" for, on this device only.
 *
 * Pure, like `$lib/kitchenProfile/profile`; `$lib/stores/keepers` binds it
 * to the signed-in account. An entry is the recipe's address, a hash of the
 * recipe text it was saved from, and the day. No title, servings, swaps,
 * request text or history. Items are kept oldest first, so the order breaks
 * ties between Keepers saved on the same day.
 */
import { parseCoordinate, formatCoordinate } from '$lib/coordinate';

export const KEEPERS_PREFIX = 'zc.keepers.v1:';
export const KEEPERS_VERSION = 1;
/** Public recipes only: gated recipes can't be opened in Sous Chef's Cook view. */
const KEEPER_KIND = 30023;

export interface Keeper {
  /** Recipe address, `30023:<pubkey>:<d>`. */
  a: string;
  /** `computeContentHash` of the recipe text when it was saved. */
  hash: string;
  /** Local day it was saved, `YYYY-MM-DD`. */
  on: string;
}

export type KeeperStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const PUBKEY = /^[0-9a-f]{64}$/;
const HASH = /^[0-9a-f]{64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export function keepersStorageKey(pubkey: string | null | undefined): string | null {
  const pk = String(pubkey ?? '')
    .trim()
    .toLowerCase();
  return PUBKEY.test(pk) ? KEEPERS_PREFIX + pk : null;
}

export function keeperAddress(a: string): string | null {
  const c = parseCoordinate(a);
  if (!c || Number(c.kind) !== KEEPER_KIND || !c.identifier) return null;
  return formatCoordinate({ ...c, pubkey: c.pubkey.toLowerCase() });
}

function sanitizeKeeper(raw: unknown): Keeper | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { a, hash, on } = raw as Record<string, unknown>;
  if (typeof a !== 'string' || typeof hash !== 'string' || typeof on !== 'string') return null;
  const address = keeperAddress(a);
  if (!address || !HASH.test(hash) || !DAY.test(on)) return null;
  return { a: address, hash, on };
}

/** What is stored: unreadable entries are skipped and an address is kept once (the latest). */
export function readKeepers(storage: KeeperStorage | null, pubkey: string): Keeper[] {
  const key = keepersStorageKey(pubkey);
  if (!storage || !key) return [];
  try {
    const raw = JSON.parse(storage.getItem(key) ?? 'null');
    if (raw?.v !== KEEPERS_VERSION || !Array.isArray(raw.items)) return [];
    const byA = new Map<string, Keeper>();
    for (const item of raw.items) {
      const k = sanitizeKeeper(item);
      if (!k) continue;
      byA.delete(k.a);
      byA.set(k.a, k);
    }
    return [...byA.values()];
  } catch {
    return [];
  }
}

/** True when the entry was written by a newer version of the app: never overwrite it. */
function fromNewerVersion(storage: KeeperStorage, key: string): boolean {
  try {
    const v = JSON.parse(storage.getItem(key) ?? 'null')?.v;
    return typeof v === 'number' && v > KEEPERS_VERSION;
  } catch {
    return false;
  }
}

/** Writes the list; an empty list removes the entry. False when it couldn't be stored. */
export function writeKeepers(
  storage: KeeperStorage | null,
  pubkey: string,
  items: readonly Keeper[]
): boolean {
  const key = keepersStorageKey(pubkey);
  if (!storage || !key) return false;
  try {
    if (fromNewerVersion(storage, key)) return false;
    if (items.length === 0) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify({ v: KEEPERS_VERSION, items }));
    return true;
  } catch {
    return false;
  }
}

export function sameKeeper(x: Keeper | undefined, y: Keeper | undefined): boolean {
  return Boolean(x && y && x.a === y.a && x.hash === y.hash && x.on === y.on);
}

/** What Undo needs: the entry that was saved, and the one it replaced (with its place in the list). */
export interface KeeperSave {
  pubkey: string;
  saved: Keeper;
  previous: { entry: Keeper; index: number } | null;
}

/** Adds the recipe as the newest Keeper, replacing an entry for the same address. */
export function addKeeper(
  items: readonly Keeper[],
  entry: Keeper
): { items: Keeper[]; previous: KeeperSave['previous'] } {
  const index = items.findIndex((k) => k.a === entry.a);
  return {
    items: [...items.filter((k) => k.a !== entry.a), entry],
    previous: index < 0 ? null : { entry: items[index], index }
  };
}

/** The list without that save, or null when the entry is no longer the one it stored. */
export function undoKeeper(items: readonly Keeper[], save: KeeperSave): Keeper[] | null {
  if (
    !sameKeeper(
      items.find((k) => k.a === save.saved.a),
      save.saved
    )
  )
    return null;
  const rest = items.filter((k) => k.a !== save.saved.a);
  if (save.previous) rest.splice(save.previous.index, 0, save.previous.entry);
  return rest;
}
