/**
 * What one device does with the encrypted record: what it takes from it, what
 * it would save, and how forgetting, stopping and turning sync on work.
 * Rule numbers refer to docs/cooking-sync-contract.md.
 *
 * Pure: no clock, storage, relays or signer. Every function returns a new state.
 * Android and iPhone need the same results for the shared examples in
 * `src/test/fixtures/cooking-sync.vectors.json`.
 */
import {
  byteLength,
  canonical,
  compareBytes,
  COOKING_SYNC_MAX_BYTES,
  dict,
  emptyRecord,
  has,
  joinIds,
  latestDate,
  MARKER_SECONDS,
  newerAutoMemory,
  newerItem,
  sameIds,
  sameItem,
  serializeRecord,
  SYNCED_FIELDS,
  type AutoMemory,
  type CookingRecord,
  type FavoriteItem,
  type FavoriteValue,
  type FieldItem,
  type FieldValue,
  type Item,
  type SyncedField
} from './record';

export interface SyncState {
  v: 1;
  /** `off`: the cook turned it off here. `stopped`: it was stopped on every device. */
  mode: 'on' | 'off' | 'stopped';
  forgets: string[];
  stops: string[];
  /** Ids from this device that haven't been seen in a record yet. */
  unsentIds: string[];
  autoMemory?: AutoMemory;
  /** Only while sync is on. */
  fields: Partial<Record<SyncedField, FieldItem>>;
  favorites: Record<string, FavoriteItem>;
  other: Record<string, unknown>;
  otherFields: Record<string, unknown>;
  /** Changes no relay has taken yet: item → date of the version it replaced. */
  unsent: Record<string, number>;
  /** Favorites waiting for the cook to say whether to add them (rule 14). */
  held: string[];
  /** `created_at` of the newest version read, merged or not. */
  seen: number;
  /** `created_at` of the last version merged. */
  merged: number;
  markersSince: number;
}

/** What the features on this device use. */
export interface LocalItems {
  fields: Partial<Record<SyncedField, { value: number | true; source?: string }>>;
  favorites: Record<string, { hash: string; on: string }>;
  autoMemory: 'on' | 'off';
}

export type RecordRead =
  /** Enough relays answered, and there's no record. Never use this for a failed read. */
  | { status: 'none' }
  | { status: 'ok' | 'newer'; createdAt: number; record: CookingRecord }
  /** There's one, and it can't be opened. */
  | { status: 'unreadable'; createdAt: number };

export interface Clock {
  /** Seconds. Our server's time when `known`, except that a right clock is used as it is. */
  now: number;
  /** Our server answered. */
  known: boolean;
  /** This device's clock isn't more than five minutes ahead. False when `known` is. */
  right: boolean;
}

export interface Save {
  record: CookingRecord;
  createdAt: number;
  /** Only the lists and the automatic memory setting. */
  idsOnly: boolean;
}

export interface Opened {
  state: SyncState;
  /** The cook forgot everything on another device: clear this one. */
  forgotten: boolean;
  /** Sync was turned off here just now, by a stop. */
  stopped: boolean;
  /** Stopped because the removal markers alone no longer fit. */
  full: boolean;
  /** What this device should now hold, when it changed or may have. */
  items: Pick<SyncState, 'fields' | 'favorites'> | null;
  readOnly: boolean;
  unreadable: boolean;
  /** Favorites to ask about before adding them. */
  ask: string[];
  /** Favorites that stay on this device because the record is full. */
  leftOut: string[];
  save: Save | null;
  /** There's something to save, but not until the clock is right. */
  waiting: boolean;
}

export const AUTO_MEMORY_KEY = 'autoMemory';
export const fieldKey = (field: SyncedField): string => `fields.${field}`;
export const favoriteKey = (address: string): string => `favorites.${address}`;

const copy = <T>(value: T): T => structuredClone(value);
const without = <T>(o: Record<string, T>, drop: (key: string, value: T) => boolean) =>
  dict(Object.entries(o).filter(([key, value]) => !drop(key, value)));
/** Later than what it replaces, even if this device's clock is behind (rule 2). */
const after = (now: number, replaced: number | undefined): number =>
  Math.max(now, (replaced ?? -1) + 1);

export function newState(): SyncState {
  const { forgets, stops, markersSince, fields, favorites, other, otherFields } = emptyRecord();
  return {
    v: 1,
    mode: 'off',
    forgets,
    stops,
    unsentIds: [],
    fields,
    favorites,
    other,
    otherFields,
    unsent: {},
    held: [],
    seen: 0,
    merged: 0,
    markersSince
  };
}

function dropItems(s: SyncState): void {
  s.fields = {};
  s.favorites = {};
  s.other = {};
  s.otherFields = {};
  s.held = [];
  const auto = s.unsent[AUTO_MEMORY_KEY];
  s.unsent = auto === undefined ? {} : { [AUTO_MEMORY_KEY]: auto };
}

// ── What the cook does ──────────────────────────────────────────

/** Dates whatever the cook changed since the last look. Does nothing while sync is off. */
export function noteChanges(prev: SyncState, local: LocalItems, now: number): SyncState {
  if (prev.mode !== 'on') return prev;
  const s = copy(prev);
  let changed = false;
  const edit = (key: string, before: Item | AutoMemory | undefined): number => {
    changed = true;
    // Replacing a change that was never sent: what that one replaced still counts.
    if (!has(s.unsent, key)) s.unsent[key] = before?.at ?? 0;
    return after(now, before?.at);
  };

  for (const field of SYNCED_FIELDS) {
    const [have, want] = [s.fields[field], local.fields[field]];
    if (!want) {
      if (have && !have.removed) {
        s.fields[field] = { removed: true, at: edit(fieldKey(field), have) };
      }
      continue;
    }
    const same =
      have &&
      !have.removed &&
      have.value === want.value &&
      (want.source === undefined || want.source === have.source);
    if (!same) s.fields[field] = fieldValue(want, edit(fieldKey(field), have), have);
  }
  for (const [address, have] of Object.entries(s.favorites)) {
    if (have.removed || has(local.favorites, address)) continue;
    s.favorites[address] = { removed: true, at: edit(favoriteKey(address), have) };
  }
  for (const [address, want] of Object.entries(local.favorites)) {
    const have = s.favorites[address] as FavoriteItem | undefined;
    if (have && !have.removed && have.hash === want.hash && have.on === want.on) continue;
    s.favorites[address] = favoriteValue(want, edit(favoriteKey(address), have), have);
  }
  if (local.autoMemory !== (s.autoMemory?.value ?? 'on')) {
    s.autoMemory = { value: local.autoMemory, at: edit(AUTO_MEMORY_KEY, s.autoMemory) };
  }
  s.held = s.held.filter((address) => s.favorites[address] && !s.favorites[address].removed);
  return changed ? s : prev;
}

/** Keeps the parts of the old version that this app doesn't know. */
function fieldValue(
  { value, source }: { value: number | true; source?: string },
  at: number,
  old?: FieldItem
): FieldValue {
  const item: FieldValue = { ...(old && !old.removed ? old : {}), value, at };
  if (source === undefined) delete item.source;
  else item.source = source;
  return item;
}
const favoriteValue = (
  { hash, on }: { hash: string; on: string },
  at: number,
  old?: FavoriteItem
): FavoriteValue => ({ ...(old && !old.removed ? old : {}), hash, on, at });

/** The caller clears this device too. `id`: a new random one (`newId`). */
export function forgetEverything(prev: SyncState, id: string): SyncState {
  const s = copy(prev);
  dropItems(s);
  s.forgets = joinIds(s.forgets, [id]);
  s.unsentIds = joinIds(s.unsentIds, [id]);
  return s;
}

/** Every device keeps what it has, and asks before syncing again. */
export function stopEverywhere(prev: SyncState, id: string): SyncState {
  const s = copy(prev);
  dropItems(s);
  s.mode = 'stopped';
  s.stops = joinIds(s.stops, [id]);
  s.unsentIds = joinIds(s.unsentIds, [id]);
  return s;
}

/** On this device only. It keeps what it has, and the record stays. */
export function turnOffHere(prev: SyncState): SyncState {
  const s = copy(prev);
  dropItems(s);
  s.unsent = {};
  s.mode = 'off';
  return s;
}

/** The answer to `ask`: those left out count as removed (rule 14). */
export function answerHeld(prev: SyncState, leaveOut: readonly string[], now: number): SyncState {
  if (prev.mode !== 'on') return prev;
  const s = copy(prev);
  for (const address of s.held) {
    const have = s.favorites[address];
    if (!have || have.removed || !leaveOut.includes(address)) continue;
    const key = favoriteKey(address);
    if (!has(s.unsent, key)) s.unsent[key] = have.at;
    s.favorites[address] = { removed: true, at: after(now, have.at) };
  }
  s.held = [];
  return s;
}

// ── Opening the record ──────────────────────────────────────────

/**
 * Runs each time the app opens, and before each save.
 * `newId`: makes an id, for when the markers no longer fit.
 */
export function openRecord(
  prev: SyncState,
  read: RecordRead,
  clock: Clock,
  newId: () => string
): Opened {
  const s = copy(prev);
  const result: Opened = {
    state: s,
    forgotten: false,
    stopped: false,
    full: false,
    items: null,
    readOnly: read.status === 'newer',
    unreadable: read.status === 'unreadable',
    ask: [],
    leftOut: [],
    save: null,
    waiting: false
  };
  const createdAt = read.status === 'none' ? 0 : read.createdAt;
  if (clock.known) redateUnsent(s, clock.now);

  if (read.status === 'unreadable') {
    s.seen = Math.max(s.seen, createdAt);
    // Rule 26: what's in there isn't known, so automatic memory goes off.
    if (s.unsentIds.length) {
      result.save = idsSave(s, { value: 'off', at: after(clock.now, createdAt) }, 0, clock);
    }
    return result;
  }

  const record = read.status === 'none' ? emptyRecord() : read.record;
  // Rule 6, even when the record is an old one.
  const [forgets, stops] = [joinIds(s.forgets, record.forgets), joinIds(s.stops, record.stops)];
  const wasOn = s.mode === 'on';
  if (forgets.length > s.forgets.length && s.mode !== 'off') {
    result.forgotten = true;
    dropItems(s);
  }
  if (stops.length > s.stops.length && wasOn) {
    result.stopped = true;
    dropItems(s);
    s.mode = 'stopped';
  }
  s.forgets = forgets;
  s.stops = stops;
  s.unsentIds = s.unsentIds.filter(
    (id) => !record.forgets.includes(id) && !record.stops.includes(id)
  );
  const listed = sameIds(record.forgets, forgets) && sameIds(record.stops, stops);
  // Rules 7 and 17.
  const usable = listed && createdAt >= s.seen;
  s.seen = Math.max(s.seen, createdAt);

  const readable = read.status !== 'newer';
  if (wasOn && readable) s.autoMemory = newerAutoMemory(s.autoMemory, record.autoMemory);

  if (s.mode !== 'on' || !readable) {
    if (listed) return result;
    // Rule 8. A setting that was there and couldn't be read counts as off (rule 26).
    const theirs: AutoMemory | undefined =
      record.autoMemory ??
      (read.status === 'none' ? undefined : { value: 'off', at: after(clock.now, createdAt) });
    const mine = wasOn || has(s.unsent, AUTO_MEMORY_KEY) || !theirs ? s.autoMemory : undefined;
    result.save = idsSave(s, newerAutoMemory(mine, theirs), record.markersSince, clock);
    return result;
  }

  if (usable) mergeItems(s, record, createdAt, clock);
  s.markersSince = Math.max(s.markersSince, record.markersSince);
  // Rule 13. Never by a clock nobody has checked.
  const today = Math.max(clock.known ? clock.now : 0, createdAt);
  s.favorites = without(
    s.favorites,
    (_, item) =>
      !!item.removed &&
      item.saved !== undefined &&
      item.saved <= s.markersSince &&
      today - item.saved > MARKER_SECONDS
  );
  result.items = { fields: copy(s.fields), favorites: copy(s.favorites) };
  result.ask = [...s.held];

  if (!clock.right) {
    if (!listed) result.save = idsSave(s, s.autoMemory, record.markersSince, clock);
    // Those ids aren't all that's waiting, if there are items too.
    const wanted = buildSave(s, usable ? record : null, record.markersSince, clock);
    result.leftOut = wanted?.leftOut ?? [];
    result.waiting = !wanted || !sameRecord(wanted.save.record, record);
    return result;
  }

  const built = buildSave(s, usable ? record : null, record.markersSince, clock);
  if (!built) {
    // Rule 23: the markers alone don't fit.
    const again = openRecord(stopEverywhere(s, newId()), read, clock, newId);
    return { ...result, state: again.state, save: again.save, ask: [], stopped: true, full: true };
  }
  result.leftOut = built.leftOut;
  if (!sameRecord(built.save.record, record)) result.save = built.save;
  return result;
}

/** Rule 27: a record that can't be opened is replaced by what's on this device. Null: not now. */
export function replaceUnreadable(
  prev: SyncState,
  read: RecordRead,
  clock: Clock,
  id: string
): { state: SyncState; save: Save; leftOut: string[] } | null {
  if (read.status !== 'unreadable' || prev.mode !== 'on' || !clock.right) return null;
  const s = copy(prev);
  redateUnsent(s, clock.now);
  s.seen = Math.max(s.seen, read.createdAt);
  s.stops = joinIds(s.stops, [id]);
  s.unsentIds = joinIds(s.unsentIds, [id]);
  const built = buildSave(s, null, 0, clock);
  return built && { state: s, ...built };
}

/**
 * The same on a device where sync is off or was never on (`prev`: null): what's here becomes
 * the record, and sync goes on. Automatic memory counts as off, because the old setting can't
 * be read (rule 26). Store it once a relay has the record, not before.
 */
export function turnOnReplacing(
  prev: SyncState | null,
  read: RecordRead,
  local: LocalItems,
  clock: Clock,
  id: string
): { state: SyncState; save: Save; leftOut: string[] } | null {
  if (read.status !== 'unreadable' || prev?.mode === 'on' || !clock.right) return null;
  if (prev && read.createdAt < prev.seen) return null;
  const s = copy(prev ?? newState());
  dropItems(s);
  s.unsent = {};
  for (const field of SYNCED_FIELDS) {
    const mine = local.fields[field];
    if (mine) s.fields[field] = fieldValue(mine, clock.now);
  }
  s.favorites = dict(
    Object.entries(local.favorites).map(
      ([address, mine]) => [address, favoriteValue(mine, clock.now)] as const
    )
  );
  s.autoMemory = { value: 'off', at: after(clock.now, read.createdAt) };
  s.stops = joinIds(s.stops, [id]);
  s.unsentIds = joinIds(s.unsentIds, [id]);
  s.mode = 'on';
  s.seen = Math.max(s.seen, read.createdAt);
  s.merged = read.createdAt;
  s.markersSince = 0;
  const built = buildSave(s, null, 0, clock);
  if (!built) return null;
  // Those that don't fit are still to be sent.
  for (const address of built.leftOut) s.unsent[favoriteKey(address)] = 0;
  return { state: s, ...built };
}

/** A relay took it. `merged` doesn't change: that's only for a record that was read (rule 14). */
export function saveAccepted(prev: SyncState, { record, createdAt }: Save): SyncState {
  const s = copy(prev);
  s.seen = Math.max(s.seen, createdAt);
  s.unsentIds = s.unsentIds.filter(
    (id) => !record.forgets.includes(id) && !record.stops.includes(id)
  );
  s.markersSince = Math.max(s.markersSince, record.markersSince);
  dropSent(s, record);
  return s;
}

const itemAt = (from: Pick<CookingRecord, 'fields' | 'favorites' | 'autoMemory'>, key: string) => {
  if (key === AUTO_MEMORY_KEY) return from.autoMemory;
  if (key.startsWith('fields.')) return from.fields[key.slice('fields.'.length) as SyncedField];
  return from.favorites[key.slice('favorites.'.length)] as FavoriteItem | undefined;
};

/** A change is sent once the record has it. */
function dropSent(s: SyncState, record: CookingRecord): void {
  s.unsent = without(s.unsent, (key) => {
    const [mine, theirs] = [itemAt(s, key), itemAt(record, key)];
    if (!mine) return true;
    if (!theirs || mine.at !== theirs.at) return false;
    const bothRemoved = 'removed' in mine && 'removed' in theirs && mine.removed && theirs.removed;
    return !!bothRemoved || sameItem(mine, theirs);
  });
}

/** Rule 21: once the time is known, an unsent change isn't left dated in the future. */
function redateUnsent(s: SyncState, now: number): void {
  for (const [key, replaced] of Object.entries(s.unsent)) {
    const item = itemAt(s, key);
    if (item && item.at > now) item.at = after(now, replaced);
  }
}

function mergeItems(s: SyncState, record: CookingRecord, createdAt: number, clock: Clock): void {
  const isFavorite = (item: FavoriteItem | undefined) => !!item && !item.removed;
  const theirs = (address: string) => record.favorites[address] as FavoriteItem | undefined;
  // Rule 14: markers this device never saw may have been dropped since.
  const missed = s.merged < record.markersSince;
  const held = new Set(s.held);
  if (missed) for (const address of Object.keys(s.favorites)) held.add(address);

  for (const field of SYNCED_FIELDS) {
    const item = newerItem(s.fields[field], record.fields[field]);
    if (item) s.fields[field] = copy(item);
  }
  const today = Math.max(clock.known ? clock.now : 0, createdAt);
  const merged = new Map<string, FavoriteItem>();
  for (const address of new Set([...Object.keys(s.favorites), ...Object.keys(record.favorites)])) {
    const [mine, other] = [s.favorites[address] as FavoriteItem | undefined, theirs(address)];
    const item = copy(newerItem(mine, other)!);
    // Rule 13: it goes back into the record, as a new marker.
    if (item.removed && !other?.removed && item.saved !== undefined) {
      const stillNeeded =
        !!other || item.saved > record.markersSince || today - item.saved <= MARKER_SECONDS;
      if (stillNeeded) delete item.saved;
    }
    merged.set(address, item);
  }
  s.favorites = dict(merged);
  s.held = [...held]
    .filter((address) => isFavorite(merged.get(address)) && !isFavorite(theirs(address)))
    .sort(compareBytes);
  s.other = copy(record.other);
  s.otherFields = copy(record.otherFields);
  s.merged = createdAt;
  dropSent(s, record);
}

// ── Saving ──────────────────────────────────────────────────────

const sameRecord = (a: CookingRecord, b: CookingRecord): boolean =>
  serializeRecord(a) === serializeRecord(b);

function idsSave(
  s: SyncState,
  autoMemory: AutoMemory | undefined,
  markersSince: number,
  clock: Clock
): Save {
  const record: CookingRecord = {
    ...emptyRecord(),
    forgets: [...s.forgets],
    stops: [...s.stops],
    markersSince: Math.max(s.markersSince, markersSince)
  };
  if (autoMemory) record.autoMemory = { ...autoMemory };
  const createdAt = Math.max(clock.now, s.seen + 1, latestDate(record));
  return { record, createdAt, idsOnly: true };
}

/** What goes first when not everything fits (rule 23). */
const byDate = ([a, x]: [string, FavoriteValue], [b, y]: [string, FavoriteValue]): number =>
  y.at - x.at || compareBytes(y.on, x.on) || compareBytes(a, b);

/**
 * The record this device would save. `current`: the one it just merged, or null.
 * Null when the removal markers alone don't fit.
 */
function buildSave(
  s: SyncState,
  current: CookingRecord | null,
  markersSince: number,
  clock: Clock
): { save: Save; leftOut: string[] } | null {
  const record: CookingRecord = {
    ...emptyRecord(),
    forgets: [...s.forgets],
    stops: [...s.stops],
    fields: copy(s.fields),
    other: copy(s.other),
    otherFields: copy(s.otherFields)
  };
  if (s.autoMemory) record.autoMemory = { ...s.autoMemory };
  const createdAt = Math.max(
    clock.now,
    s.seen + 1,
    latestDate({ ...record, favorites: s.favorites, markersSince: s.markersSince })
  );
  const theirs = (address: string) => current?.favorites[address] as FavoriteItem | undefined;

  // Markers, each with the date of the save that put it in the record (rule 12).
  const markers = new Map<string, FavoriteItem>();
  let since = Math.max(s.markersSince, markersSince);
  for (const [address, item] of Object.entries(s.favorites)) {
    if (!item.removed) continue;
    const other = theirs(address);
    const known = other?.removed && other.at === item.at && item.saved !== undefined;
    const marker = { ...item, saved: known ? item.saved! : createdAt };
    if (createdAt - marker.saved > MARKER_SECONDS) since = Math.max(since, marker.saved);
    markers.set(address, marker);
  }
  for (const [address, marker] of markers) {
    if (marker.removed && marker.saved! <= since) markers.delete(address);
  }
  record.markersSince = since;

  // A favorite that isn't sent leaves the record's marker for it in place.
  const favorites = Object.entries(s.favorites).filter(
    (entry): entry is [string, FavoriteValue] => !entry[1].removed
  );
  for (const [address] of favorites) {
    const other = theirs(address);
    if (other?.removed && other.saved! > since) markers.set(address, other);
  }

  const entrySize = (address: string, item: FavoriteItem) =>
    byteLength(`${JSON.stringify(address)}:${canonical(item)},`);
  // Each entry is counted with a comma, and the last one has none.
  const fits = (bytes: number, entries: number) =>
    bytes - (entries ? 1 : 0) <= COOKING_SYNC_MAX_BYTES;
  let size = byteLength(serializeRecord(record));
  for (const [address, marker] of markers) size += entrySize(address, marker);
  if (!fits(size, markers.size)) return null;

  const chosen = new Map(markers);
  const leftOut: string[] = [];
  const synced = ([address]: [string, FavoriteValue]) => {
    const other = theirs(address);
    return !!other && !other.removed;
  };
  const offered = favorites.filter(([address]) => !s.held.includes(address));
  for (const [address, item] of [
    ...offered.filter(synced).sort(byDate),
    ...offered.filter((entry) => !synced(entry)).sort(byDate)
  ]) {
    const marker = markers.get(address);
    const extra = entrySize(address, item) - (marker ? entrySize(address, marker) : 0);
    if (!fits(size + extra, 1)) leftOut.push(address);
    else {
      size += extra;
      chosen.set(address, item);
    }
  }
  record.favorites = copy(dict(chosen));
  return { save: { record, createdAt, idsOnly: false }, leftOut };
}

// ── Turning it on ───────────────────────────────────────────────

export interface TurnOnPreview {
  /** In the record, and not here. */
  addsHere: string[];
  /** Here, and not in the record. */
  addsThere: string[];
  /** Different values: the cook picks one. */
  differ: SyncedField[];
}
export interface TurnOnChoices {
  /** From `addsHere` and `addsThere`: these end up on no device that syncs. */
  leaveOut: readonly string[];
  /** For each of `differ`. */
  use: Partial<Record<SyncedField, 'device' | 'synced'>>;
}
export type TurnOn =
  /** An older version than one already seen, a newer app's, or one that can't be opened. */
  | { status: 'notNow'; why: 'old' | 'newer' | 'unreadable' | 'clock' }
  | {
      status: 'ready';
      base: SyncState;
      /** Everything was forgotten since: this device is cleared first (rule 10). */
      forgotten: boolean;
      preview: TurnOnPreview;
    };

const usableItems = (s: SyncState, read: RecordRead): CookingRecord =>
  read.status === 'ok' &&
  sameIds(read.record.forgets, s.forgets) &&
  sameIds(read.record.stops, s.stops)
    ? read.record
    : emptyRecord();

/** What the cook sees before anything is sent (rule 25). `prev`: null when it was never on. */
export function prepareTurnOn(
  prev: SyncState | null,
  read: RecordRead,
  local: LocalItems,
  clock: Clock,
  newId: () => string
): TurnOn {
  if (!clock.right) return { status: 'notNow', why: 'clock' };
  if (read.status === 'newer') return { status: 'notNow', why: 'newer' };
  const createdAt = read.status === 'none' ? 0 : read.createdAt;
  // None at all isn't an old one: the cook's relays may have changed or dropped it.
  if (prev && read.status !== 'none' && createdAt < prev.seen) {
    return { status: 'notNow', why: 'old' };
  }
  if (read.status === 'unreadable') return { status: 'notNow', why: 'unreadable' };
  const opened = openRecord(prev ?? newState(), read, clock, newId);
  const base = opened.state;
  const here: LocalItems = opened.forgotten ? { ...local, fields: {}, favorites: {} } : local;
  const theirs = usableItems(base, read);

  const preview: TurnOnPreview = { addsHere: [], addsThere: [], differ: [] };
  for (const field of SYNCED_FIELDS) {
    const [mine, other] = [here.fields[field], theirs.fields[field]];
    const value = other && !other.removed ? other.value : undefined;
    if (mine && value === undefined) preview.addsThere.push(fieldKey(field));
    else if (!mine && value !== undefined) preview.addsHere.push(fieldKey(field));
    else if (mine && mine.value !== value) preview.differ.push(field);
  }
  for (const [address, item] of Object.entries(theirs.favorites)) {
    if (!item.removed && !has(here.favorites, address)) preview.addsHere.push(favoriteKey(address));
  }
  for (const address of Object.keys(here.favorites)) {
    const other = theirs.favorites[address] as FavoriteItem | undefined;
    if (!other || other.removed) preview.addsThere.push(favoriteKey(address));
  }
  return { status: 'ready', base, forgotten: opened.forgotten, preview };
}

/** The cook confirmed. Same `read` as the preview: if there's a newer one, prepare again. */
export function turnOn(
  { base, forgotten }: Extract<TurnOn, { status: 'ready' }>,
  read: RecordRead,
  local: LocalItems,
  choices: TurnOnChoices,
  clock: Clock,
  newId: () => string
): Opened {
  const s = copy(base);
  // Old removal markers go: with new dates they could remove favorites added since.
  dropItems(s);
  s.unsent = {};
  const here: LocalItems = forgotten ? { ...local, fields: {}, favorites: {} } : local;
  const theirs = usableItems(s, read);
  const leftOut = (key: string) => choices.leaveOut.includes(key);
  const date = (key: string, other: Item | undefined): number => {
    s.unsent[key] = other?.at ?? 0;
    return after(clock.now, other?.at);
  };

  for (const field of SYNCED_FIELDS) {
    const [mine, other, key] = [here.fields[field], theirs.fields[field], fieldKey(field)];
    if (leftOut(key)) {
      if (other && !other.removed) s.fields[field] = { removed: true, at: date(key, other) };
    } else if (mine) {
      const differs = other && !other.removed && other.value !== mine.value;
      if (differs && choices.use[field] !== 'device') continue;
      s.fields[field] = fieldValue(mine, date(key, other), other);
    }
  }
  const favorites = new Map<string, FavoriteItem>();
  for (const address of new Set([
    ...Object.keys(here.favorites),
    ...Object.keys(theirs.favorites)
  ])) {
    const key = favoriteKey(address);
    const other = theirs.favorites[address] as FavoriteItem | undefined;
    if (leftOut(key)) {
      if (other && !other.removed) favorites.set(address, { removed: true, at: date(key, other) });
    } else if (has(here.favorites, address)) {
      favorites.set(address, favoriteValue(here.favorites[address], date(key, other), other));
    }
  }
  s.favorites = dict(favorites);

  // Rule 11: "off" on either side wins.
  const other = read.status === 'ok' ? read.record.autoMemory : undefined;
  if (other && (other.value === 'off' || local.autoMemory === 'on')) s.autoMemory = { ...other };
  else {
    s.unsent[AUTO_MEMORY_KEY] = other?.at ?? 0;
    s.autoMemory = { value: local.autoMemory, at: after(clock.now, other?.at) };
  }
  s.mode = 'on';
  s.seen = read.status === 'none' ? s.seen : Math.max(s.seen, read.createdAt);
  s.merged = read.status === 'none' ? 0 : read.createdAt;
  s.markersSince = read.status === 'ok' ? read.record.markersSince : 0;
  return openRecord(s, read, clock, newId);
}

/** Random, so two devices that forget at the same moment make different ones. */
export function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
