/**
 * The encrypted record that carries cooking preferences and favorites between
 * a cook's devices: its shape, what counts as a valid value, and how two
 * versions of one item are compared. Rules: docs/cooking-sync-contract.md.
 *
 * Pure. What a device does with a record is in `device.ts`; reading and saving
 * it is in `$lib/services/cookingSyncService`.
 */
import { keeperAddress } from '$lib/keepers/keepers';
import { sanitizeHouseholdServings, sanitizeWeeknightMinutes } from '$lib/kitchenProfile/profile';

export const COOKING_SYNC_KIND = 30078;
export const COOKING_SYNC_D_TAG = 'zapcooking-cooking-profile';
export const COOKING_SYNC_SCHEMA_VERSION = 1;

/** The most a record may hold before encryption, in bytes. The only place it's set. */
export const COOKING_SYNC_MAX_BYTES = 40_000;
/** How long a favorite's removal marker is kept after the save that put it in the record. */
export const MARKER_SECONDS = 180 * 24 * 60 * 60;

export const SYNCED_FIELDS = ['householdServings', 'weeknightMaxMinutes', 'pantryFirst'] as const;
export type SyncedField = (typeof SYNCED_FIELDS)[number];

/** Parts of an item this version doesn't know are kept, so `unknown`. */
export interface Removed {
  removed: true;
  at: number;
  /** Favorites only: `created_at` of the save that put this marker in the record. */
  saved?: number;
  [other: string]: unknown;
}
export interface FieldValue {
  value: number | true;
  at: number;
  source?: string;
  removed?: undefined;
  [other: string]: unknown;
}
export interface FavoriteValue {
  hash: string;
  on: string;
  at: number;
  removed?: undefined;
  [other: string]: unknown;
}
export type FieldItem = FieldValue | Removed;
export type FavoriteItem = FavoriteValue | Removed;
export type Item = FieldItem | FavoriteItem;

export interface AutoMemory {
  value: 'on' | 'off';
  at: number;
}

export interface CookingRecord {
  /** Sorted, each once. */
  forgets: string[];
  /** Sorted, each once. */
  stops: string[];
  markersSince: number;
  autoMemory?: AutoMemory;
  fields: Partial<Record<SyncedField, FieldItem>>;
  favorites: Record<string, FavoriteItem>;
  /** What this version doesn't recognize, kept as it is. */
  other: Record<string, unknown>;
  otherFields: Record<string, unknown>;
}

export const emptyRecord = (): CookingRecord => ({
  forgets: [],
  stops: [],
  markersSince: 0,
  fields: {},
  favorites: {},
  other: {},
  otherFields: {}
});

/** An object whose keys can be anything a record holds, `__proto__` included. */
export const dict = <T>(entries: Iterable<readonly [string, T]> = []): Record<string, T> =>
  Object.fromEntries(entries) as Record<string, T>;

export const has = (o: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(o, key);

// ── Comparing ───────────────────────────────────────────────────

const encoder = new TextEncoder();
export const byteLength = (text: string): number => encoder.encode(text).length;

/** By UTF-8 bytes, so that every app sorts alike. JavaScript's own order differs for emoji. */
export function compareBytes(a: string, b: string): number {
  if (a === b) return 0;
  const [x, y] = [encoder.encode(a), encoder.encode(b)];
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}

/** JSON with sorted keys and no spaces. Records are written, measured and compared this way. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonical(v ?? null)).join(',')}]`;
  if (value && typeof value === 'object') {
    const parts = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => compareBytes(a, b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`);
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(value);
}

export const sameItem = (a: unknown, b: unknown): boolean =>
  a === b || (a !== undefined && b !== undefined && canonical(a) === canonical(b));

/** Which of two versions of one item wins (rules 1 to 3). `theirs` is the record's. */
export function newerItem<T extends Item>(
  mine: T | undefined,
  theirs: T | undefined
): T | undefined {
  if (!mine || !theirs) return mine ?? theirs;
  if (mine.at !== theirs.at) return mine.at > theirs.at ? mine : theirs;
  // The same removal: the record knows when it was saved.
  if (theirs.removed) return theirs;
  if (mine.removed) return mine;
  return compareBytes(canonical(mine), canonical(theirs)) > 0 ? mine : theirs;
}

/** The later one, and "off" when the dates are equal (rule 11). */
export function newerAutoMemory(a?: AutoMemory, b?: AutoMemory): AutoMemory | undefined {
  if (!a || !b) return a ?? b;
  if (a.at !== b.at) return a.at > b.at ? a : b;
  return a.value === 'off' ? a : b;
}

export const joinIds = (a: readonly string[], b: readonly string[]): string[] =>
  [...new Set([...a, ...b])].sort(compareBytes);
export const sameIds = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((id, i) => id === b[i]);

// ── Reading ─────────────────────────────────────────────────────

const HASH = /^[0-9a-f]{64}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const isDate = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

/** Within today's limits, and written as they're saved: nothing is rounded or corrected. */
export function isFieldValue(field: SyncedField, value: unknown): value is number | true {
  if (field === 'pantryFirst') return value === true;
  const clean =
    field === 'householdServings'
      ? sanitizeHouseholdServings(value)
      : sanitizeWeeknightMinutes(value);
  return clean !== undefined && clean === value;
}

function readField(field: SyncedField, raw: unknown): FieldItem | undefined {
  if (!isObject(raw) || !isDate(raw.at)) return undefined;
  if (raw.removed === true) return raw as Removed;
  if (raw.removed !== undefined || !isFieldValue(field, raw.value)) return undefined;
  if (raw.source !== undefined && typeof raw.source !== 'string') return undefined;
  return raw as FieldValue;
}

function readFavorite(address: string, raw: unknown, savedAt: number): FavoriteItem | undefined {
  if (keeperAddress(address) !== address || !isObject(raw) || !isDate(raw.at)) return undefined;
  // A marker without its date counts from the version it came in.
  if (raw.removed === true) {
    return { ...raw, saved: isDate(raw.saved) ? raw.saved : savedAt } as Removed;
  }
  if (raw.removed !== undefined) return undefined;
  if (typeof raw.hash !== 'string' || !HASH.test(raw.hash)) return undefined;
  if (typeof raw.on !== 'string' || !DAY.test(raw.on)) return undefined;
  return raw as FavoriteValue;
}

/** Null when the list isn't one. Ids are only ever added, so none is dropped for looking odd. */
function readIds(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.some((id) => typeof id !== 'string' || !id)) return null;
  return joinIds(raw as string[], []);
}

export type ParsedRecord =
  | { status: 'ok'; record: CookingRecord }
  /** Made by a newer version of the app: shown, and never merged into. */
  | { status: 'newer'; record: CookingRecord }
  /** Not something this version can read. */
  | { status: 'unreadable' };

const KNOWN = new Set([
  'schemaVersion',
  'forgets',
  'stops',
  'markersSince',
  'autoMemory',
  'fields',
  'favorites'
]);
/** Never saved, wherever it turns up (rule 24). */
const NEVER = 'dietaryGoal';

/** `createdAt`: the event's date. Bad values are dropped without dropping the rest (rule 18). */
export function parseRecord(text: string, createdAt: number): ParsedRecord {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { status: 'unreadable' };
  }
  if (!isObject(raw)) return { status: 'unreadable' };
  const version = raw.schemaVersion;
  if (!Number.isSafeInteger(version) || (version as number) < 1) return { status: 'unreadable' };
  const [forgets, stops] = [readIds(raw.forgets), readIds(raw.stops)];
  if (!forgets || !stops) return { status: 'unreadable' };

  const record = emptyRecord();
  record.forgets = forgets;
  record.stops = stops;
  if (isDate(raw.markersSince)) record.markersSince = raw.markersSince;
  const auto = raw.autoMemory;
  if (isObject(auto) && isDate(auto.at) && (auto.value === 'on' || auto.value === 'off')) {
    record.autoMemory = auto as unknown as AutoMemory;
  }
  const otherFields: [string, unknown][] = [];
  if (isObject(raw.fields)) {
    for (const [name, item] of Object.entries(raw.fields)) {
      if ((SYNCED_FIELDS as readonly string[]).includes(name)) {
        const read = readField(name as SyncedField, item);
        if (read) record.fields[name as SyncedField] = read;
      } else if (name !== NEVER) otherFields.push([name, item]);
    }
  }
  record.otherFields = dict(otherFields);
  if (isObject(raw.favorites)) {
    const favorites: [string, FavoriteItem][] = [];
    for (const [address, item] of Object.entries(raw.favorites)) {
      const read = readFavorite(address, item, createdAt);
      if (read) favorites.push([address, read]);
    }
    record.favorites = dict(favorites);
  }
  record.other = dict(Object.entries(raw).filter(([key]) => !KNOWN.has(key) && key !== NEVER));
  return {
    status: (version as number) > COOKING_SYNC_SCHEMA_VERSION ? 'newer' : 'ok',
    record
  };
}

/** The text that gets encrypted. */
export function serializeRecord(record: CookingRecord): string {
  const { other, otherFields, fields, ...known } = record;
  return canonical({
    ...other,
    ...known,
    schemaVersion: COOKING_SYNC_SCHEMA_VERSION,
    fields: { ...otherFields, ...fields }
  });
}

/** The latest date in it. A save is never dated before that (rule 20). */
export function latestDate(record: CookingRecord): number {
  let latest = Math.max(record.markersSince, record.autoMemory?.at ?? 0);
  for (const item of [...Object.values(record.fields), ...Object.values(record.favorites)]) {
    if (item) latest = Math.max(latest, item.at);
  }
  return latest;
}
