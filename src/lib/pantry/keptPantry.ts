/** The pantry's unsent changes, as they're kept in this browser. */
import type { NostrEvent } from '@nostr-dev-kit/ndk';
import type { ListVersion } from '$lib/grocery/deleteStopped';
import type { SentSave } from './combine';
import { PANTRY_SCHEMA_VERSION, validatePantryPayload, type Pantry } from './schema';

/** There's one pantry, so its copies all have this name. */
export const PANTRY = 'pantry';

/** A save that was sent, with its date (seconds). */
export type SentPantry = SentSave & { at: number };

/** What's needed to carry on saving the pantry as if the page had never closed. */
export interface KeptPantry {
  /** The cook's version. */
  pantry: Pantry;
  /** The version it was changed from, if there was one, and that version's date and id. */
  base: Pantry | null;
  have: ListVersion;
  /** Saves that were sent, but that no relay confirmed. */
  sent: readonly SentPantry[];
  /** `pantry`, already signed, and when (ms). */
  signed: { event: NostrEvent; at: number } | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isVersion = (value: unknown): value is ListVersion =>
  isRecord(value) && Number.isFinite(value.at) && typeof value.id === 'string';

function pantryFrom(raw: unknown): Pantry | null {
  if (!isRecord(raw) || !Array.isArray(raw.items)) return null;
  return validatePantryPayload(raw)?.pantry ?? null;
}

/** Null when it isn't one, so it counts as a copy that couldn't be opened. */
export function parseKeptPantry(name: string, value: unknown): KeptPantry | null {
  if (name !== PANTRY || !isRecord(value) || !isVersion(value.have) || !Array.isArray(value.sent)) {
    return null;
  }
  const pantry = pantryFrom(value.pantry);
  const base = value.base === null ? null : pantryFrom(value.base);
  // One from a newer app can't be edited here, so it can't have changes from here either.
  if (!pantry || pantry.schemaVersion > PANTRY_SCHEMA_VERSION) return null;
  if (value.base !== null && !base) return null;
  const sent: SentPantry[] = [];
  for (const save of value.sent) {
    if (!isRecord(save) || !isVersion(save) || !Array.isArray(save.added)) return null;
    const held = pantryFrom(save.pantry);
    if (!held) return null;
    const added = save.added.filter((id: unknown) => typeof id === 'string');
    sent.push({ at: save.at, id: save.id, pantry: held, added });
  }
  const { signed } = value;
  const isSigned = isRecord(signed) && isRecord(signed.event) && Number.isFinite(signed.at);
  return {
    pantry,
    base,
    have: value.have,
    sent,
    signed: isSigned ? (signed as unknown as KeptPantry['signed']) : null
  };
}
