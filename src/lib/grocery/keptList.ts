/** A grocery list's unsent changes, as they're kept in this browser. */
import type { NostrEvent } from '@nostr-dev-kit/ndk';
import { readGroceryList, type GroceryList } from '$lib/services/groceryService';
import type { SentList } from './combine';
import type { ListVersion } from './deleteStopped';

/** A save that was sent, with its date (seconds). */
export type SentSave = SentList & { at: number };

/** What's needed to carry on saving a list as if the page had never closed. */
export interface KeptList {
  /** The cook's version. */
  list: GroceryList;
  /** The version it was changed from, if there was one, and that version's date and id. */
  base: GroceryList | null;
  have: ListVersion;
  /** Saves that were sent, but that no relay confirmed. */
  sent: readonly SentSave[];
  /** `list`, already signed, and when (ms). */
  signed: { event: NostrEvent; at: number } | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isVersion = (value: unknown): value is ListVersion =>
  isRecord(value) && Number.isFinite(value.at) && typeof value.id === 'string';

/** Null when it isn't one, so it counts as a copy that couldn't be opened. */
export function parseKeptList(listId: string, value: unknown): KeptList | null {
  if (!isRecord(value) || !isVersion(value.have) || !Array.isArray(value.sent)) return null;
  const listFrom = (raw: unknown) => {
    if (!isRecord(raw) || raw.id !== listId || !Array.isArray(raw.items)) return null;
    return readGroceryList(raw, { tags: [], created_at: Number(raw.updatedAt) || 0 }, listId);
  };
  const list = listFrom(value.list);
  const base = value.base === null ? null : listFrom(value.base);
  if (!list || (value.base !== null && !base)) return null;
  const sent: SentSave[] = [];
  for (const save of value.sent) {
    if (!isRecord(save) || !isVersion(save) || !Array.isArray(save.added)) return null;
    const held = listFrom(save.list);
    if (!held) return null;
    const added = save.added.filter((id: unknown) => typeof id === 'string');
    sent.push({ at: save.at, id: save.id, list: held, added });
  }
  const { signed } = value;
  const isSigned = isRecord(signed) && isRecord(signed.event) && Number.isFinite(signed.at);
  return {
    list,
    base,
    have: value.have,
    sent,
    signed: isSigned ? (signed as unknown as KeptList['signed']) : null
  };
}
