import { writable, derived, get } from 'svelte/store';
import { browser } from '$app/environment';
import { ndk, userPublickey } from '$lib/nostr';
import { fingerprintWalletData } from './fingerprint';
import { onAccountDataReset } from '$lib/sessionCleanup';
import { isUnapproved } from '$lib/askAgain';
import { isOutOfDate } from '$lib/otherTabAccount';
import {
  canCreateNostrBackup,
  getNostrBackupBlocker,
  encrypt,
  decryptWithSource,
  noteLegacyMigration,
  type EncryptionMethod
} from '$lib/encryptionService';

// Wallet types using kind system (matching sparkihonne)
export type WalletKind = 1 | 3 | 4; // 1=WebLN, 3=NWC, 4=Spark

export interface Wallet {
  id: number;
  kind: WalletKind;
  name: string;
  active: boolean;
  data: string; // NWC connection string, 'webln', or 'spark'
}

/**
 * At-rest protection for NWC connection strings.
 *
 * A `nostr+walletconnect://…secret=…` string is a live payment
 * authorization: anyone who reads it from localStorage can spend from
 * the wallet from anywhere. Kind-3 `data` is therefore persisted as a
 * NIP-44 encrypt-to-self envelope (same scheme as the Spark mnemonic
 * in $lib/spark/storage.ts) — the encryption key never sits at rest
 * for NIP-07 and vault sessions. In memory, `data` stays the plaintext
 * string so every consumer (connect, display, export) is unchanged.
 *
 * Legacy plaintext entries are used as-is and transparently re-saved
 * encrypted (silent migration, same as Spark V1→V2).
 */
interface EncryptedData {
  enc: string;
  method: EncryptionMethod;
}

interface StoredWallet extends Omit<Wallet, 'data'> {
  data: string | EncryptedData;
}

// Entries held back for deferred decryption — data is always an envelope
// (that's the only way they get here).
type PendingEncryptedWallet = Omit<StoredWallet, 'data'> & { data: EncryptedData };

const STORAGE_KEY = 'zapcooking_wallets';

function isNwcConnectionString(data: string): boolean {
  return (
    data.startsWith('nostr+walletconnect://') || data.startsWith('nostrwalletconnect://')
  );
}

function isEncryptedData(value: unknown): value is EncryptedData {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as EncryptedData).enc === 'string' &&
    typeof (value as EncryptedData).method === 'string'
  );
}

export { fingerprintWalletData };

// Last envelope seen per wallet id — lets a save whose re-encrypt fails
// (signer denied) keep the prior envelope instead of dropping to
// plaintext or losing the wallet.
const lastEnvelopeById = new Map<number, EncryptedData>();

// The string each of those envelopes holds, once known. While it's the same,
// a save reuses the envelope instead of asking the signer to make another.
const sealedDataById = new Map<number, string>();

// Strings the cook wouldn't have encrypted. Not asked about again until the
// next page load.
const declinedDataById = new Map<number, string>();

// Envelope entries not yet decrypted (e.g. vault still locked, NIP-07
// not ready on page load). They must survive every storage write so the
// wallets aren't lost while undecrypted.
let pendingEncrypted: PendingEncryptedWallet[] = [];

let plaintextFallbackWarned = false;

// Bumped on every account wipe (logout, NIP-46 disconnect, user change).
// Async work started under an older generation — an envelope decrypt in
// flight, a queued persist of the previous account's list — must not
// land in or rewrite the wiped state: a decrypted NWC string belonging
// to the PREVIOUS account arriving after the reset would put someone
// else's wallet back on screen.
let accountGeneration = 0;

// Set when a save kept an NWC string in plaintext because the session
// couldn't encrypt yet (auth still restoring on page load). The startup
// save runs before AuthManager knows the auth method, so without a retry
// a legacy plaintext entry would stay plaintext until the next edit.
let plaintextMigrationPending = false;

async function encryptForStorage(
  pubkey: string,
  id: number,
  data: string
): Promise<string | EncryptedData> {
  if (!isNwcConnectionString(data)) return data;
  const prior = lastEnvelopeById.get(id);
  if (prior && sealedDataById.get(id) === data) return prior;
  if (!canCreateNostrBackup()) {
    plaintextMigrationPending = true;
    return data;
  }
  if (declinedDataById.get(id) === data) return prior ?? data;
  const generation = accountGeneration;
  try {
    const { ciphertext, method } = await encrypt(pubkey, data);
    const envelope: EncryptedData = { enc: ciphertext, method };
    if (generation === accountGeneration) sealedDataById.set(id, data);
    return envelope;
  } catch (e) {
    console.warn('[WalletStore] NWC encryption failed:', e);
    if (generation === accountGeneration && isUnapproved(e)) declinedDataById.set(id, data);
    // Prefer the prior envelope over plaintext — an undecryptable copy
    // is better than a plaintext secret.
    if (prior) return prior;
    if (!plaintextFallbackWarned) {
      plaintextFallbackWarned = true;
      console.warn(
        '[WalletStore] NWC connection string could not be encrypted (signer denied?). It will be stored in plaintext.'
      );
    }
  }
  return data;
}

// Serialize + persist. Async (encryption round-trips through the
// signer); serialized through a promise chain so the last write wins.
async function persistWallets(list: Wallet[]): Promise<void> {
  if (!browser) return;
  const pubkey = get(userPublickey);
  const generation = accountGeneration;
  // The list is `pubkey`'s and the storage key is shared by every account. If
  // someone else signs in, here or in another tab, it's no longer ours to write.
  const accountChanged = () =>
    isOutOfDate() ||
    generation !== accountGeneration ||
    (!!pubkey && get(userPublickey) !== pubkey);
  if (accountChanged()) return;
  const stored: StoredWallet[] = [];
  plaintextMigrationPending = false;
  for (const w of list) {
    const data = await encryptForStorage(pubkey, w.id, w.data);
    if (accountChanged()) return;
    if (isEncryptedData(data)) lastEnvelopeById.set(w.id, data);
    stored.push({ ...w, data });
  }
  // Keep still-encrypted entries that haven't made it into the store.
  const inStore = new Set(list.map((w) => w.id));
  for (const pending of pendingEncrypted) {
    if (!inStore.has(pending.id)) stored.push({ ...pending });
  }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
  } catch (e) {
    console.error('[WalletStore] Failed to save wallets:', e);
  }
  if (plaintextMigrationPending) scheduleAtRestMigration();
}

let migrationTimer: ReturnType<typeof setInterval> | null = null;

// Re-save once the session can encrypt, so plaintext NWC strings get
// wrapped without waiting for a wallet edit. Only waits while someone is
// signed in (or restoring: userPublickey is seeded from localStorage on
// load); with no pubkey it stops, and the userPublickey subscription below
// restarts it on sign-in. NIP-46 sessions never wrap (see
// canCreateNostrBackup), so stop waiting once that's known. A failed
// encrypt (signer denied) is not retried here — no popup loops.
function scheduleAtRestMigration(): void {
  if (!browser || migrationTimer) return;
  migrationTimer = setInterval(() => {
    const stop = () => {
      if (migrationTimer) clearInterval(migrationTimer);
      migrationTimer = null;
    };
    if (!plaintextMigrationPending || !get(userPublickey)) return stop();
    if (getNostrBackupBlocker() === 'nip46') return stop();
    if (!canCreateNostrBackup()) return;
    stop();
    schedulePersist(get(wallets));
  }, 5000);
}

userPublickey.subscribe((pubkey) => {
  if (pubkey && plaintextMigrationPending) scheduleAtRestMigration();
});

let persistChain: Promise<void> = Promise.resolve();
let latestPendingSave: Wallet[] | null = null;

function schedulePersist(list: Wallet[]): void {
  if (!browser) return;
  latestPendingSave = list;
  persistChain = persistChain.then(async () => {
    const snapshot = latestPendingSave;
    latestPendingSave = null;
    if (snapshot) await persistWallets(snapshot);
  });
}

// Load wallets from localStorage. Entries whose kind-3 data is an
// encrypted envelope are held back (they need the signer); everything
// else is returned immediately.
function loadWallets(): Wallet[] {
  if (!browser) return [];
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored) {
      const parsed = JSON.parse(stored) as StoredWallet[];
      const ready: Wallet[] = [];
      const envelopes: PendingEncryptedWallet[] = [];
      for (const w of parsed) {
        // The browser wallet used to be listed here. It has a place of its own: ./webln.
        if (w.kind === 1) continue;
        if (isEncryptedData(w.data)) {
          lastEnvelopeById.set(w.id, w.data);
          envelopes.push({ ...w, data: w.data });
        } else {
          ready.push({ ...w, data: w.data as string });
        }
      }
      setPending(envelopes);
      return ready;
    }
  } catch (e) {
    console.error('[WalletStore] Failed to load wallets:', e);
  }
  setPending([]);
  return [];
}

// Whether any wallets (including still-encrypted envelopes) exist in
// persistent storage. Distinguishes "device was logged out and wiped"
// from "session reload with wallets still pending decryption" — callers
// deciding whether to auto-restore must not race the decrypt path.
export function hasPersistedWallets(): boolean {
  if (!browser) return false;
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (!stored) return false;
    // Not the browser wallet an older version listed (see loadWallets).
    return (JSON.parse(stored) as StoredWallet[]).some((w) => w.kind !== 1);
  } catch {
    return false;
  }
}

// ── Deferred envelope decryption ────────────────────────────────────
//
// The signer may not exist yet when the page loads (passkey vault
// locked, NIP-07 extension still registering, bunker still pairing).
// Poll lightly and decrypt as soon as it's available; the
// encryptionService decrypt cache + denial circuit-breaker prevent
// signer-popup floods while we wait.

let decryptTimer: ReturnType<typeof setInterval> | null = null;

function scheduleEnvelopeDecrypt(): void {
  if (!browser || decryptTimer) return;
  decryptTimer = setInterval(() => {
    if (pendingEncrypted.length === 0) {
      if (decryptTimer) clearInterval(decryptTimer);
      decryptTimer = null;
      return;
    }
    const pubkey = get(userPublickey);
    const signer = get(ndk).signer;
    if (!pubkey || !signer) return;
    void decryptPendingEnvelopes(pubkey);
  }, 5000);
}

async function decryptPendingEnvelopes(pubkey: string): Promise<void> {
  const generation = accountGeneration;
  const opened = new Set<number>();
  let merged = false;
  for (const pending of pendingEncrypted) {
    if (generation !== accountGeneration) return;
    try {
      const { plaintext, source } = await decryptWithSource(
        pubkey,
        pending.data.enc,
        pending.data.method,
        { legacy: 'prompt' }
      );
      if (generation !== accountGeneration) return;
      if (source !== 'session') {
        // Legacy-encrypted envelope (#897). Merging re-saves it through
        // persistWallets, which encrypts under the session key (or keeps
        // plaintext where the session can't wrap) — but only if it really
        // is an NWC string, never a garbage decrypt.
        if (!isNwcConnectionString(plaintext)) throw new Error('Unexpected legacy payload');
        noteLegacyMigration('saved NWC wallet', source);
      } else {
        // This session can open it, so it needn't be encrypted again.
        sealedDataById.set(pending.id, plaintext);
      }
      // A slow signer is asked again meanwhile: an earlier answer opened it already, or it
      // was removed.
      const waiting = pendingEncrypted.find((w) => w.id === pending.id);
      if (!waiting) continue;
      // Another may have been picked to pay while the signer was asked.
      mergeDecryptedWallet({ ...pending, active: waiting.active, data: plaintext });
      opened.add(pending.id);
      merged = true;
    } catch (e) {
      // Signer denied or not ready — keep the envelope for a later retry.
      console.warn(
        '[WalletStore] Wallet decryption unavailable, will retry:',
        e instanceof Error ? e.message : e
      );
    }
  }
  if (generation !== accountGeneration) return;
  setPending(pendingEncrypted.filter((w) => !opened.has(w.id)));
  if (merged) walletsDecrypted.update((n) => n + 1);
}

/** A saved wallet is still encrypted, waiting for the signer. */
export const hasUnopenedWallets = writable(false);
function setPending(list: PendingEncryptedWallet[]): void {
  pendingEncrypted = list;
  hasUnopenedWallets.set(list.length > 0);
}

function mergeDecryptedWallet(wallet: Wallet): void {
  wallets.update((current) => {
    const idx = current.findIndex((w) => w.id === wallet.id);
    // Only one is active: a choice made while this one was locked stands.
    if (current.some((w) => w.active && w.id !== wallet.id)) wallet = { ...wallet, active: false };
    if (idx === -1) return [...current, wallet];
    const next = [...current];
    next[idx] = wallet;
    return next;
  });
}

/**
 * Fires (counter) whenever encrypted wallets finish decrypting, so the
 * wallet manager can restore connectivity for an NWC wallet that
 * wasn't connectable at init time.
 */
export const walletsDecrypted = writable<number>(0);

// --- Stores ---

// All connected wallets - initialize empty to match SSR, load on client
export const wallets = writable<Wallet[]>([]);

// Track if we've loaded from storage (to avoid clearing on initial SSR)
let hasLoadedFromStorage = false;

// Load wallets from localStorage on client (after hydration)
if (browser) {
  // Use setTimeout to defer loading until after hydration
  setTimeout(() => {
    const saved = loadWallets();
    hasLoadedFromStorage = true;
    if (saved.length > 0) {
      wallets.set(saved);
      // Plaintext wallets are usable as-is: the setup question is
      // answered, so the sidebar card needn't shimmer for the ones that
      // loaded ready. (Encrypted envelopes keep it pending until
      // decryption materializes them.)
      if (pendingEncrypted.length === 0) walletSetupCheckPending.set(false);
    }
    if (pendingEncrypted.length > 0) {
      scheduleEnvelopeDecrypt();
    }
  }, 0);
}

// Subscribe to persist changes
wallets.subscribe((value) => {
  if (browser && hasLoadedFromStorage) {
    schedulePersist(value);
  }
});

// Currently active wallet
export const activeWallet = derived(wallets, ($wallets) => $wallets.find((w) => w.active) || null);

// Cached balance storage key
const CACHED_BALANCE_KEY = 'zapcooking_cached_balance';

/** The balance last seen in it, if any. */
export function getCachedBalance(walletId: number): number | null {
  if (!browser) return null;
  try {
    const stored = localStorage.getItem(`${CACHED_BALANCE_KEY}_${walletId}`);
    if (stored) {
      return parseInt(stored, 10);
    }
  } catch {
    // Ignore storage errors
  }
  return null;
}

function setCachedBalance(walletId: number, balance: number): void {
  if (!browser) return;
  try {
    localStorage.setItem(`${CACHED_BALANCE_KEY}_${walletId}`, String(balance));
  } catch {
    // Ignore storage errors
  }
}

function clearCachedBalance(walletId: number): void {
  if (!browser) return;
  try {
    localStorage.removeItem(`${CACHED_BALANCE_KEY}_${walletId}`);
  } catch {
    // Ignore storage errors
  }
}

// Wallet balance in sats (updated by wallet manager)
export const walletBalance = writable<number | null>(null);

// Load cached balance for active wallet on startup
if (browser) {
  setTimeout(() => {
    const active = get(wallets).find((w) => w.active);
    if (active) {
      const cached = getCachedBalance(active.id);
      // A saved 0 may only mean the wallet hadn't synced: wait for its answer.
      if (cached) {
        walletBalance.set(cached);
      }
    }
  }, 0);
}

// Cache balance when it changes.
//
// Hiding the balance is a privacy setting — someone with the screen or the
// device shouldn't see the amount. Writing it to localStorage anyway would
// undercut that, so the cache is only written while the balance is visible.
walletBalance.subscribe((balance) => {
  if (browser && balance !== null && loadBalanceVisibility()) {
    const active = get(wallets).find((w) => w.active);
    if (active) {
      setCachedBalance(active.id, balance);
    }
  }
});

// Whether any wallet is connected and ready
export const walletConnected = derived(activeWallet, ($active) => $active !== null);

// Loading state for balance fetching
export const walletLoading = writable<boolean>(false);

// Last sync timestamp
export const walletLastSync = writable<number | null>(null);

// Balance visibility (privacy feature)
const BALANCE_VISIBLE_KEY = 'zapcooking_balance_visible';
const NAV_BALANCE_VISIBLE_KEY = 'zapcooking_nav_balance_visible';

function loadBalanceVisibility(): boolean {
  if (!browser) return true;
  try {
    const stored = localStorage.getItem(BALANCE_VISIBLE_KEY);
    return stored !== 'false'; // Default to visible
  } catch {
    return true;
  }
}

function loadNavBalanceVisibility(): boolean {
  if (!browser) return true;
  try {
    const stored = localStorage.getItem(NAV_BALANCE_VISIBLE_KEY);
    return stored !== 'false'; // Default to visible
  } catch {
    return true;
  }
}

export const balanceVisible = writable<boolean>(true);
export const navBalanceVisible = writable<boolean>(true);

// Initialize on client
if (browser) {
  setTimeout(() => {
    balanceVisible.set(loadBalanceVisibility());
    navBalanceVisible.set(loadNavBalanceVisibility());
  }, 0);
}

// Persist changes
balanceVisible.subscribe((visible) => {
  if (browser) {
    try {
      localStorage.setItem(BALANCE_VISIBLE_KEY, String(visible));
    } catch {
      // Ignore storage errors
    }
  }
});

navBalanceVisible.subscribe((visible) => {
  if (browser) {
    try {
      localStorage.setItem(NAV_BALANCE_VISIBLE_KEY, String(visible));
    } catch {
      // Ignore storage errors
    }
  }
});

/**
 * Toggle balance visibility.
 *
 * Hiding also drops the already-cached amount for the active wallet —
 * otherwise the last visible balance would sit in localStorage for
 * anyone inspecting the device, which is the thing hiding it is meant
 * to prevent.
 */
export function toggleBalanceVisibility(): void {
  balanceVisible.update((v) => {
    const next = !v;
    if (!next && browser) {
      const active = get(wallets).find((w) => w.active);
      if (active) clearCachedBalance(active.id);
    }
    return next;
  });
}

export function setNavBalanceVisible(visible: boolean): void {
  navBalanceVisible.set(visible);
}

// --- Wallet Operations ---

/**
 * Add a new wallet
 */
export function addWallet(kind: WalletKind, name: string, data: string): Wallet {
  const newWallet: Wallet = {
    id: Date.now(),
    kind,
    name,
    active: false,
    data
  };

  wallets.update((current) => {
    if (current.length === 0) newWallet.active = true;
    return [...current, newWallet];
  });
  return newWallet;
}

/**
 * Remove a wallet by ID
 */
export function removeWallet(id: number): void {
  wallets.update((current) => {
    const wasActive = current.some((w) => w.id === id && w.active);
    const filtered = current.filter((w) => w.id !== id);
    // Not when none was active: a wallet outside the app is paying (see ./payer).
    if (wasActive && filtered.length > 0) filtered[0] = { ...filtered[0], active: true };
    return filtered;
  });
  walletBalance.set(null);
  walletLastSync.set(null);
}

/**
 * Set the active wallet
 */
export function setActiveWallet(id: number | null): void {
  // The ones still encrypted are saved with their own flag.
  pendingEncrypted = pendingEncrypted.map((w) => ({ ...w, active: w.id === id }));
  wallets.update((current) => current.map((w) => ({ ...w, active: w.id === id })));
  walletBalance.set(null);
  walletLastSync.set(null);
}

/** None of the wallets here pays: one outside the app does. */
export const clearActiveWallet = (): void => setActiveWallet(null);

/**
 * Update wallet name
 */
export function updateWalletName(id: number, name: string): void {
  wallets.update((current) => current.map((w) => (w.id === id ? { ...w, name } : w)));
}

/**
 * Get wallet by kind (useful for checking if a wallet type is already connected)
 */
export function getWalletByKind(kind: WalletKind): Wallet | undefined {
  return get(wallets).find((w) => w.kind === kind);
}

/**
 * Check if a specific wallet type is connected
 */
export function hasWalletKind(kind: WalletKind): boolean {
  return get(wallets).some((w) => w.kind === kind);
}

/**
 * Get the currently active wallet
 */
export function getActiveWallet(): Wallet | null {
  return get(activeWallet);
}

/**
 * Clear all wallets
 */
export function clearAllWallets(): void {
  // Also drop still-encrypted entries so the storage write that follows
  // doesn't resurrect them (and so logout actually removes wallet data).
  pendingEncrypted = [];
  wallets.set([]);
  walletBalance.set(null);
  walletLastSync.set(null);
}

/**
 * Get wallet kind display name
 */
export function getWalletKindName(kind: WalletKind): string {
  switch (kind) {
    case 1:
      return 'WebLN';
    case 3:
      return 'NWC';
    case 4:
      return 'Self-custodial';
    default:
      return 'Unknown';
  }
}

/**
 * True while a login auto-restore is in flight. The header mini-wallet
 * renders its restoring pill from this instead of implying the user has
 * no wallet during the fetch/decrypt round-trip.
 */
export const walletRestoring = writable(false);

/**
 * Storage key of the per-pubkey "last used wallet" record written by
 * autoRestore (lives here so the initial setup-check read below and
 * autoRestore can never drift apart).
 */
export function lastWalletRecordKey(pubkey: string): string {
  return `zapcooking_last_wallet_${pubkey}`;
}

/**
 * True from login until the "does this account have a wallet?" question
 * has been answered one way or the other. The answer can still come
 * back "restored" while the deferred auto-restore check and the envelope
 * decryption are in flight, so the UI must not claim "Set up a Wallet"
 * yet. Distinct from walletRestoring, which is only true once an actual
 * restore attempt is running.
 *
 * The INITIAL value is computed from storage because on a page reload
 * the logged-in sidebar mounts long before the auth callback fires:
 * a session marker plus persisted wallets or a last-used record means
 * the question is open, anything else can answer "no wallet" at once.
 */
function initialSetupCheckPending(): boolean {
  if (!browser) return false;
  try {
    const pubkey = localStorage.getItem('nostrcooking_loggedInPublicKey');
    if (!pubkey) return false;
    if (hasPersistedWallets()) return true;
    return !!localStorage.getItem(lastWalletRecordKey(pubkey));
  } catch {
    return false;
  }
}
export const walletSetupCheckPending = writable(initialSetupCheckPending());

/**
 * Drop every trace of the previous account's wallet state.
 *
 * The wallet list lives in ONE global storage key, so a different Nostr
 * account authenticating on this browser would otherwise keep rendering
 * the previous account's wallets — with a lightning address and cached
 * balance that can never sync, since the Spark mnemonic and NWC
 * envelopes are encrypted per pubkey. Registered with sessionCleanup so
 * every account wipe (logout, NIP-46 disconnect, user change) resets
 * storage and memory together.
 */
function resetWalletsForUserChange(): void {
  accountGeneration++;
  if (decryptTimer) {
    clearInterval(decryptTimer);
    decryptTimer = null;
  }
  if (migrationTimer) {
    clearInterval(migrationTimer);
    migrationTimer = null;
  }
  plaintextMigrationPending = false;
  // Drop a queued save of the previous account's list before
  // wallets.set([]) schedules the empty one — the chain would otherwise
  // write the old list (plus its still-encrypted envelopes, see
  // persistWallets) back under the wiped key.
  latestPendingSave = null;
  // One still waiting on the signer writes nothing now, and mustn't hold up
  // the new account's saves.
  persistChain = Promise.resolve();
  setPending([]);
  lastEnvelopeById.clear();
  sealedDataById.clear();
  declinedDataById.clear();
  wallets.set([]);
  walletBalance.set(null);
  walletLastSync.set(null);
  walletRestoring.set(false);
  walletSetupCheckPending.set(false);
}

onAccountDataReset(resetWalletsForUserChange);
