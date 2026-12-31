/**
 * What this device remembers about syncing, per account: `SyncState` and the
 * last record it opened, so the signer isn't asked to unlock it twice (rule 8).
 * Never the nutrition goal, and never another account's.
 */
import type { SyncState } from './device';

const PREFIX = 'zc.cookingSync.v1:';
const PUBKEY = /^[0-9a-f]{64}$/;

export interface LastOpened {
  id: string;
  createdAt: number;
  /** Null: it couldn't be opened. It isn't tried again until the cook asks. */
  text: string | null;
  /**
   * Only the lists and the automatic memory setting are kept in `text`. Never turn sync
   * on from this: the record's favorites and preferences would seem to be gone.
   */
  listsOnly?: true;
  /** With no text: the signer said no. What's in it isn't known to be broken. */
  locked?: true;
}
export interface StoredSync {
  state: SyncState;
  last: LastOpened | null;
}
export type SyncStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export const cookingSyncStorageKey = (pubkey: string): string | null =>
  PUBKEY.test(pubkey) ? PREFIX + pubkey : null;

/** `never`: sync was never on here. `failed`: there's something, and it can't be read. */
export function readSync(
  storage: SyncStorage | null,
  pubkey: string
): { status: 'ok'; stored: StoredSync } | { status: 'never' | 'failed' } {
  const key = cookingSyncStorageKey(pubkey);
  if (!storage || !key) return { status: 'failed' };
  try {
    const raw = storage.getItem(key);
    if (raw === null) return { status: 'never' };
    const { state, last } = JSON.parse(raw) as StoredSync;
    const ok =
      state?.v === 1 &&
      ['on', 'off', 'stopped'].includes(state.mode) &&
      [state.forgets, state.stops, state.unsentIds, state.held].every(Array.isArray) &&
      [state.seen, state.merged, state.markersSince].every(Number.isSafeInteger) &&
      [state.fields, state.favorites, state.other, state.otherFields, state.unsent].every(
        (part) => part && typeof part === 'object'
      );
    return ok ? { status: 'ok', stored: { state, last: last ?? null } } : { status: 'failed' };
  } catch {
    return { status: 'failed' };
  }
}

export function writeSync(
  storage: SyncStorage | null,
  pubkey: string,
  stored: StoredSync
): boolean {
  const key = cookingSyncStorageKey(pubkey);
  if (!storage || !key) return false;
  try {
    storage.setItem(key, JSON.stringify(stored));
    return true;
  } catch {
    return false;
  }
}
