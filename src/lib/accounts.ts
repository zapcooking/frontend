import { browser } from '$app/environment';
import { nip19 } from 'nostr-tools';

export type SavedAccountMethod =
  | 'nip07'
  | 'privateKey'
  | 'nip46'
  | 'passkey'
  | 'readonly';

export interface SavedAccount {
  pubkey: string;
  npub: string;
  method: SavedAccountMethod;
  label?: string;
  lastUsedAt: number;
}

const ACCOUNTS_KEY = 'zc_saved_accounts_v1';
const HEX_PUBKEY_RE = /^[0-9a-f]{64}$/i;

/**
 * Normalize an `npub1...`, `nprofile1...`, or 64-char hex string into a lowercase hex pubkey.
 * Returns null if invalid.
 */
export function normalizeNpubToHex(input: string): string | null {
  const trimmed = (input || '').trim();
  if (!trimmed) return null;

  if (HEX_PUBKEY_RE.test(trimmed)) {
    return trimmed.toLowerCase();
  }

  if (trimmed.startsWith('npub1') || trimmed.startsWith('nprofile1')) {
    try {
      const decoded = nip19.decode(trimmed);
      if (decoded.type === 'npub' && typeof decoded.data === 'string') {
        return decoded.data.toLowerCase();
      }
      if (decoded.type === 'nprofile' && typeof decoded.data?.pubkey === 'string') {
        return decoded.data.pubkey.toLowerCase();
      }
    } catch {
      return null;
    }
  }

  return null;
}

export function getSavedAccounts(): SavedAccount[] {
  if (!browser) return [];
  try {
    const raw = localStorage.getItem(ACCOUNTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (a): a is SavedAccount =>
          a && typeof a.pubkey === 'string' && HEX_PUBKEY_RE.test(a.pubkey)
      )
      .sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0));
  } catch {
    return [];
  }
}

export function upsertSavedAccount(
  pubkey: string,
  method: SavedAccountMethod,
  label?: string
): SavedAccount[] {
  const hex = normalizeNpubToHex(pubkey);
  if (!hex) return getSavedAccounts();

  const existing = getSavedAccounts().filter((a) => a.pubkey !== hex);
  const entry: SavedAccount = {
    pubkey: hex,
    npub: nip19.npubEncode(hex),
    method,
    label: label?.trim() || undefined,
    lastUsedAt: Date.now()
  };

  const next = [entry, ...existing].slice(0, 10);
  if (browser) {
    try {
      localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(next));
    } catch {
      // ignore storage errors
    }
  }
  return next;
}

export function removeSavedAccount(pubkey: string): SavedAccount[] {
  const hex = normalizeNpubToHex(pubkey);
  const next = getSavedAccounts().filter((a) => a.pubkey !== hex);
  if (browser) {
    try {
      localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(next));
    } catch {
      // ignore
    }
  }
  return next;
}
