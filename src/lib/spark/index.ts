/**
 * Spark Wallet Module
 *
 * Self-custodial Lightning wallet integration using Breez SDK Spark.
 * Rewritten following jumble-spark patterns for reliable event handling.
 */

import type {
  BreezSdk,
  GetInfoResponse,
  Payment,
  PrepareSendPaymentResponse,
  TokenBalance
} from '@breeztech/breez-sdk-spark/web';
import {
  bitcoinAddressReceiveRequest,
  bolt11ReceiveRequest,
  buildSendPaymentRequest,
  claimDepositRequest,
  lnurlPrepareProblem,
  onchainSendRequest,
  payRequestOf,
  prepareLnurlRequest,
  prepareSendRequest,
  refundDepositRequest,
  sparkAddressReceiveRequest
} from './sdkRequests';
export { buildSendPaymentRequest } from './sdkRequests';
import { waitForSparkPayment, type SparkPaymentLike } from './paymentWait';
import { SYNC_LOG_FILTER, syncLogger, watchSync } from './syncLog';
import { NotSentError, type OnchainWallet } from '$lib/wallet/onchainSend';
import { BREEZ_COMPLETION_TIMEOUT_SECS, errorAfterSend } from '$lib/wallet/paymentOutcome';
import { assertStillSignedInAs } from '$lib/otherTabAccount';
import { browser } from '$app/environment';
import { writable, get } from 'svelte/store';
import type { NDKEvent } from '@nostr-dev-kit/ndk';
import {
  prepareMnemonic,
  loadMnemonic,
  readMnemonic,
  hasMnemonic,
  deleteMnemonic,
  clearAllSparkWallets,
  hasLegacyMnemonic,
  migrateLegacyMnemonic
} from './storage';
import { logger } from '$lib/logger';
import { validateMnemonic } from './validateMnemonic';
import {
  hasEncryptionSupport as _hasEncryptionSupport,
  getBestEncryptionMethod as _getBestEncryptionMethod,
  encrypt,
  decrypt,
  detectEncryptionMethod,
  canCreateNostrBackup,
  getNostrBackupBlocker,
  describeNostrBackupBlocker,
  type EncryptionMethod
} from '$lib/encryptionService';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import {
  SPARK_BACKUP_D_TAG,
  SPARK_BACKUP_D_TAG_PREFIX,
  isSparkBackupTag,
  newestBackups,
  searchWalletBackups,
  type BackupEvent
} from '$lib/wallet/walletBackupSearch';
import { deleteBackup, saveBackup, type BackupDeletion } from '$lib/wallet/walletBackupPublish';
import { decryptBackup } from '$lib/wallet/backupDecrypt';
import { settleLegacySparkBackup } from '$lib/wallet/legacyBackupNotice';
import { onAccountDataReset } from '$lib/sessionCleanup';

/**
 * Dynamically import bip39 with Buffer polyfill
 * Required because bip39 uses Buffer which isn't available in browser by default
 */
async function getBip39(): Promise<{ generateMnemonic: (strength?: number) => string }> {
  // Polyfill Buffer for browser (required by bip39)
  if (browser && typeof globalThis !== 'undefined' && !(globalThis as any).Buffer) {
    const { Buffer } = await import('buffer');
    (globalThis as any).Buffer = Buffer;
  }
  const bip39 = await import('bip39');
  return bip39;
}

// --- Writable Stores for Reactivity ---
export const breezSdk = writable<any | null>(null);

// Lightning address with localStorage persistence
const LIGHTNING_ADDRESS_KEY = 'spark_lightning_address';
function createPersistentLightningAddress() {
  // Load initial value from localStorage
  let initial: string | null = null;
  if (browser) {
    try {
      const stored = localStorage.getItem(LIGHTNING_ADDRESS_KEY);
      if (stored) initial = stored;
    } catch (e) {
      // Ignore localStorage errors
    }
  }

  const store = writable<string | null>(initial);

  // Subscribe to persist changes
  store.subscribe((value) => {
    if (browser) {
      try {
        if (value) {
          localStorage.setItem(LIGHTNING_ADDRESS_KEY, value);
        } else {
          localStorage.removeItem(LIGHTNING_ADDRESS_KEY);
        }
      } catch (e) {
        // Ignore localStorage errors
      }
    }
  });

  return store;
}
export const lightningAddress = createPersistentLightningAddress();

export const walletBalance = writable<bigint | null>(null);
export const USDB_TOKEN_IDENTIFIER = 'btkn1xgrvjwey5ngcagvap2dzzvsy4uk8ua9x69k82dwvt5e7ef9drm9qztux87';
export interface StableBalanceState {
  active: boolean;
  label: string;
  balance: bigint;
  decimals: number;
  /** Nothing in it so far, but it hasn't synced yet: not a balance to show. */
  unsure?: boolean;
}
export const stableBalance = writable<StableBalanceState>({
  active: false,
  label: 'USDB',
  balance: 0n,
  decimals: 6
});
export const walletInitialized = writable<boolean>(false);
export const sparkLoading = writable<boolean>(false);
export const sparkSyncing = writable<boolean>(false); // True while explicit sync is in progress

// Store for recently completed payments extracted from SDK events
// This provides immediate updates before listPayments() returns fresh data
export const recentSparkPayments = writable<any[]>([]);

// --- Internal State (simplified from jumble-spark) ---

/** The connected wallet has synced. Until then it can report 0 with money in it. */
let _synced = false;
let _sdkInstance: BreezSdk | null = null;
let _wasmInitialized = false;
// The wallet that finished connecting. The phrase is kept only as a hash.
let _connected: { pubkey: string; phraseHash: string } | null = null;
let _eventListenerId: string | null = null;

// Every connection uses the same storage, so only one may run at a time.
interface ConnectAttempt {
  pubkey: string;
  mnemonic: string;
  /** Logged out, disconnected or replaced by another wallet while connecting. */
  cancelled: boolean;
  done: Promise<boolean>;
}
let _attempt: ConnectAttempt | null = null;
// Goes up on every disconnect, so work started before it can tell.
let _session = 0;
let _stored: { pubkey: string; session: number; done: Promise<boolean> } | null = null;
let _closing: Promise<void> = Promise.resolve();

/**
 * The connection was interrupted, not refused. Thrown rather than returned as
 * false: after a false, the create and restore paths delete the saved recovery
 * phrase, which is still good here.
 */
export class SparkConnectCancelledError extends Error {
  constructor() {
    super('Wallet connection was interrupted');
    this.name = 'SparkConnectCancelledError';
  }
}

/** The account already has another Spark wallet connected. That one is kept. */
export class SparkWalletInUseError extends Error {
  constructor() {
    super(
      'A different Spark wallet is already connected, so nothing was changed. ' +
        'To use another one, back up and remove the connected wallet first.'
    );
    this.name = 'SparkWalletInUseError';
  }
}

const hashPhrase = (mnemonic: string) =>
  bytesToHex(sha256(new TextEncoder().encode(normalizeMnemonic(mnemonic))));

/**
 * Is this phrase's wallet the one connected for this account?
 * @throws SparkWalletInUseError if the account has a different one connected.
 */
function isConnected(pubkey: string, mnemonic: string): boolean {
  if (_connected?.pubkey !== pubkey) return false;
  if (_connected.phraseHash !== hashPhrase(mnemonic)) throw new SparkWalletInUseError();
  return true;
}

// --- Event Callback System ---
type SparkEventCallback = (event: any) => void;
const _eventCallbacks: SparkEventCallback[] = [];

/**
 * Register a callback for SDK events (like jumble-spark pattern)
 * @returns Unsubscribe function
 */
export function onSparkEvent(callback: SparkEventCallback): () => void {
  _eventCallbacks.push(callback);
  return () => {
    const index = _eventCallbacks.indexOf(callback);
    if (index > -1) {
      _eventCallbacks.splice(index, 1);
    }
  };
}

/**
 * Initialize the WASM module (must be called before any SDK operations)
 */
async function initWasm(): Promise<void> {
  if (_wasmInitialized) return;

  if (!browser) {
    throw new Error('Spark SDK can only be initialized in browser');
  }

  try {
    const sdk = await import('@breeztech/breez-sdk-spark/web');
    await sdk.default();
    try {
      await sdk.initLogging(syncLogger, SYNC_LOG_FILTER);
    } catch {
      // The wallet works without it. Only the on-chain checks that read it won't count.
    }
    _wasmInitialized = true;
    logger.info('[Spark] WASM module initialized');
  } catch (error) {
    logger.error('[Spark] Failed to initialize WASM', 'spark', error);
    throw error;
  }
}

/**
 * Set up SDK event listener (following jumble-spark pattern exactly)
 * Must be called immediately after SDK connect
 */
async function setupEventListener(): Promise<void> {
  const sdk = _sdkInstance;
  if (!sdk) return;

  const listener = {
    onEvent: (event: any) => {
      if (_sdkInstance !== sdk) return;
      if (event.type === 'paymentSucceeded' && event.payment) {
        recentSparkPayments.update((payments) => {
          if (!payments.find((p) => p.id === event.payment.id)) {
            return [event.payment, ...payments].slice(0, 20);
          }
          return payments;
        });
        refreshBalanceInternal();
      }

      if (event.type === 'synced') {
        _synced = true;
        sparkSyncing.set(false);
        refreshBalanceInternal();
      }

      if (event.type === 'lightningAddressChanged') {
        const addr = event.lightningAddress;
        if (addr) {
          const address = typeof addr === 'string' ? addr : addr.address || null;
          if (address) {
            lightningAddress.set(address);
            logger.info('[Spark] Lightning address changed:', address);
          }
        } else {
          lightningAddress.set(null);
          logger.info('[Spark] Lightning address removed');
        }
      }

      _eventCallbacks.forEach((callback) => {
        try {
          callback(event);
        } catch {}
      });
    }
  };

  const id = await sdk.addEventListener(listener);
  if (_sdkInstance === sdk) _eventListenerId = id;
}

function usdbOf({ tokenBalances }: Pick<GetInfoResponse, 'tokenBalances'>) {
  const balances: TokenBalance[] =
    tokenBalances instanceof Map
      ? Array.from(tokenBalances.values())
      : Array.isArray(tokenBalances)
        ? tokenBalances
        : (Object.values(tokenBalances || {}) as TokenBalance[]);
  return balances.find((entry) => entry?.tokenMetadata?.identifier === USDB_TOKEN_IDENTIFIER);
}

async function refreshBalanceInternal(): Promise<void> {
  const sdk = _sdkInstance;
  if (!sdk) return;
  try {
    const info = await sdk.getInfo({ ensureSynced: false });
    // Closed or replaced while waiting: this balance is another session's.
    if (_sdkInstance !== sdk) return;
    const synced = _synced;
    const balanceValue = info.balanceSats ?? 0;
    if (balanceValue || synced) walletBalance.set(BigInt(balanceValue));
    const usdb = usdbOf(info);
    let active = false;
    try {
      const settings = await sdk.getUserSettings();
      active = settings?.stableBalanceActiveLabel === 'USDB';
    } catch {}
    if (_sdkInstance !== sdk) return;
    stableBalance.set({
      active,
      label: usdb?.tokenMetadata?.ticker || 'USDB',
      balance: BigInt(usdb?.balance ?? 0),
      decimals: Number(usdb?.tokenMetadata?.decimals ?? 6),
      unsure: !synced && !Number(usdb?.balance ?? 0)
    });
  } catch {}
}

export async function setStableBalanceEnabled(enabled: boolean): Promise<void> {
  if (!_sdkInstance) throw new Error('Spark SDK is not initialized');
  await _sdkInstance.updateUserSettings({
    stableBalanceActiveLabel: enabled ? { type: 'set', label: 'USDB' } : { type: 'unset' }
  });
  await _sdkInstance.syncWallet({});
  await refreshBalanceInternal();
}

/**
 * Extract lightning address string from SDK response.
 * The SDK may return a string or an object with various property names.
 */
function extractLightningAddressString(addr: unknown): string | null {
  if (!addr) return null;

  // If it's already a string, return it
  if (typeof addr === 'string') {
    return addr;
  }

  // If it's an object, try various property names
  if (typeof addr === 'object' && addr !== null) {
    const obj = addr as Record<string, unknown>;

    // Log the object structure for debugging
    logger.debug('[Spark] Lightning address response structure:', JSON.stringify(obj, null, 2));

    // Try common property names
    const possibleKeys = [
      'lightningAddress',
      'lightning_address',
      'address',
      'lnAddress',
      'ln_address'
    ];
    for (const key of possibleKeys) {
      if (typeof obj[key] === 'string') {
        return obj[key] as string;
      }
      // Handle nested object
      if (typeof obj[key] === 'object' && obj[key] !== null) {
        const nested = obj[key] as Record<string, unknown>;
        for (const nestedKey of possibleKeys) {
          if (typeof nested[nestedKey] === 'string') {
            return nested[nestedKey] as string;
          }
        }
      }
    }

    // If there's only one string property, use it
    const stringValues = Object.values(obj).filter((v): v is string => typeof v === 'string');
    if (stringValues.length === 1) {
      return stringValues[0];
    }

    // Look for any string that looks like a lightning address (contains @)
    for (const value of Object.values(obj)) {
      if (typeof value === 'string' && value.includes('@')) {
        return value;
      }
    }
  }

  logger.warn('[Spark] Could not extract lightning address from:', JSON.stringify(addr));
  return null;
}

/**
 * Helper to add a timeout to a promise
 */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number, operation: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(
        () => reject(new Error(`${operation} timed out after ${timeoutMs / 1000}s`)),
        timeoutMs
      )
    )
  ]);
}

/**
 * Fetch lightning address from the SDK (internal helper)
 */
async function fetchLightningAddress(): Promise<void> {
  const sdk = _sdkInstance;
  if (!sdk) return;

  try {
    const addr = await sdk.getLightningAddress();
    if (_sdkInstance !== sdk) return;
    const address = extractLightningAddressString(addr);
    if (address) {
      lightningAddress.set(address);
      logger.info('[Spark] Lightning address:', address);
    }
  } catch (error) {
    // Lightning address might not be available for all configurations
    logger.debug('[Spark] No lightning address available:', String(error));
  }
}

/**
 * Initializes the Breez SDK and connects the wallet.
 * Simplified following jumble-spark pattern.
 * Overlapping calls for the same wallet share one connection. A call for
 * another wallet replaces the one in progress, once that has closed.
 * @param pubkey The user's Nostr public key (hex string).
 * @param mnemonic The BIP39 mnemonic phrase.
 * @param apiKey The Breez API key.
 * @returns True if initialization was successful, false if it failed.
 * @throws SparkConnectCancelledError if it was interrupted.
 * @throws SparkWalletInUseError if the account has a different wallet connected.
 */
export async function initializeSdk(
  pubkey: string,
  mnemonic: string,
  apiKey: string
): Promise<boolean> {
  if (!browser) return false;

  const cleanMnemonic = mnemonic.trim().toLowerCase().replace(/\s+/g, ' ');

  const previous = _attempt;
  if (previous) {
    if (
      !previous.cancelled &&
      previous.pubkey === pubkey &&
      previous.mnemonic === cleanMnemonic
    ) {
      return previous.done;
    }
    previous.cancelled = true;
  } else if (isConnected(pubkey, cleanMnemonic)) {
    logger.info('[Spark] SDK already initialized for this pubkey');
    return true;
  }

  const attempt: ConnectAttempt = {
    pubkey,
    mnemonic: cleanMnemonic,
    cancelled: false,
    done: Promise.resolve(false)
  };
  _attempt = attempt;
  sparkLoading.set(true);
  attempt.done = (async () => {
    try {
      // Bounded: connecting gives up after 20 seconds.
      await previous?.done.catch(() => {});
      return await connectSdk(attempt, apiKey);
    } finally {
      if (_attempt === attempt) _attempt = null;
      if (!_attempt && !attempt.cancelled) sparkLoading.set(false);
    }
  })();
  return attempt.done;
}

function stopIfCancelled(attempt: ConnectAttempt): void {
  if (attempt.cancelled) throw new SparkConnectCancelledError();
}

async function connectSdk(attempt: ConnectAttempt, apiKey: string): Promise<boolean> {
  let sdk: BreezSdk | null = null;
  let inUse = false;
  try {
    stopIfCancelled(attempt);

    // Disconnect any existing connection
    await closeSdk();

    // Initialize WASM
    await initWasm();

    // Import SDK functions
    const { defaultConfig, connect } = await import('@breeztech/breez-sdk-spark/web');

    const config = defaultConfig('mainnet');
    config.apiKey = apiKey;
    config.privateEnabledDefault = true;
    config.stableBalanceConfig = {
      tokens: [{ label: 'USDB', tokenIdentifier: USDB_TOKEN_IDENTIFIER }]
    };

    // Use sats.zap.cooking (subdomain) in production, breez.tips for local development
    // Strategy A: Subdomain approach - uses CNAME sats -> breez.tips in Cloudflare
    // (Local dev can't proxy external SDK requests to breez.tips)
    let lnurlDomain = 'breez.tips'; // default

    // Allow override via localStorage for testing
    if (browser) {
      const override = localStorage.getItem('lnurlDomain');
      if (
        override &&
        (override === 'sats.zap.cooking' || override === 'zap.cooking' || override === 'breez.tips')
      ) {
        lnurlDomain = override;
        logger.info(`[Spark] Using lnurlDomain override from localStorage: ${lnurlDomain}`);
      } else {
        const hostname = window.location.hostname;
        // Use subdomain approach: sats.zap.cooking
        if (hostname === 'zap.cooking' || hostname.endsWith('.zap.cooking')) {
          lnurlDomain = 'sats.zap.cooking'; // Subdomain strategy
        } else if (
          hostname !== 'localhost' &&
          !hostname.startsWith('127.') &&
          !hostname.startsWith('192.168.')
        ) {
          // For any other production domain, use subdomain
          lnurlDomain = 'sats.zap.cooking';
        }
      }
    }

    config.lnurlDomain = lnurlDomain;
    logger.info(
      `[Spark] Using lnurlDomain: ${config.lnurlDomain} (hostname: ${browser ? window.location.hostname : 'server'})`
    );
    console.log(`[Spark] Config lnurlDomain set to: ${config.lnurlDomain}`);
    // Log the full config to verify it's being set correctly
    console.log(
      `[Spark] Full config object:`,
      JSON.stringify(
        {
          lnurlDomain: config.lnurlDomain,
          apiKey: config.apiKey ? '[SET]' : '[NOT SET]',
          privateEnabledDefault: config.privateEnabledDefault,
          network: 'mainnet'
        },
        null,
        2
      )
    );

    stopIfCancelled(attempt);

    const connecting = connect({
      config,
      seed: { type: 'mnemonic', mnemonic: attempt.mnemonic },
      storageDir: 'zapcooking-spark'
    });
    try {
      sdk = await withTimeout(connecting, 20000, 'SDK connect');
    } catch (error) {
      // After a timeout it can still finish; don't leave that one running.
      connecting.then((late) => closeQuietly(late)).catch(() => {});
      throw error;
    }
    stopIfCancelled(attempt);

    _sdkInstance = sdk;
    inUse = true;
    breezSdk.set(sdk);

    await setupEventListener();
    stopIfCancelled(attempt);

    // Get cached balance immediately (without waiting for sync)
    await refreshBalanceInternal();
    stopIfCancelled(attempt);

    // From here on it's the connected wallet, not an attempt that a later
    // create or restore may replace.
    _connected = { pubkey: attempt.pubkey, phraseHash: hashPhrase(attempt.mnemonic) };
    if (_attempt === attempt) _attempt = null;

    // Mark as initialized - UI can show now!
    walletInitialized.set(true);
    logger.info('[Spark] SDK initialized, starting background sync...');

    // Background sync - don't await, let it run async
    // After sync completes, refresh balance and notify listeners
    sparkSyncing.set(true);

    const connected = sdk;

    // Timeout to clear syncing state if SDK hangs (max 20 seconds)
    const syncTimeout = setTimeout(() => {
      logger.warn('[Spark] Sync timeout - clearing syncing state');
      if (_sdkInstance === connected) sparkSyncing.set(false);
    }, 20000);

    connected
      .syncWallet({})
      .then(() => {
        if (_sdkInstance !== connected) return;
        _synced = true;
        logger.info('[Spark] Background sync completed');
        refreshBalanceInternal();
        // Notify listeners that sync completed (triggers transaction refresh)
        _eventCallbacks.forEach((callback) => {
          try {
            callback({ type: 'synced' });
          } catch {}
        });
      })
      .catch(() => {
        logger.warn('[Spark] Background sync failed, will retry on next action');
      })
      .finally(() => {
        clearTimeout(syncTimeout);
        if (_sdkInstance === connected) sparkSyncing.set(false);
      });

    // Fetch lightning address in background - don't await
    fetchLightningAddress().catch(() => {});

    return true;
  } catch (error) {
    // Connected but never put in use, so closeSdk doesn't know about it.
    if (sdk && !inUse) await closeQuietly(sdk);
    await closeSdk();
    if (attempt.cancelled) throw new SparkConnectCancelledError();
    logger.error('[Spark] Failed to initialize SDK:', String(error));
    return false;
  }
}

/**
 * Save a new or restored phrase, then connect it. If it can't connect, the
 * phrase saved before it is put back.
 * @param session `_session` from when the member asked for this. Reading and
 * encrypting a phrase can wait on a signer, and a logout meanwhile must not be
 * followed by the phrase being saved or its wallet connecting.
 * @throws SparkConnectCancelledError if that happened.
 * @throws SparkWalletInUseError, with nothing saved, if the account has a
 * different wallet connected: its phrase may be the only copy.
 */
async function saveAndConnect(
  pubkey: string,
  mnemonic: string,
  apiKey: string,
  session: number
): Promise<boolean> {
  isConnected(pubkey, mnemonic); // Refuse before asking the signer.
  const save = await prepareMnemonic(pubkey, mnemonic);
  if (session !== _session) throw new SparkConnectCancelledError();
  // Again: another restore can connect while this one waits on the signer.
  // Nothing may be awaited between this check, saving and initializeSdk, or
  // one could connect in between.
  isConnected(pubkey, mnemonic);
  const finish = save();
  let failed = false;
  try {
    const connected = await initializeSdk(pubkey, mnemonic, apiKey);
    failed = !connected;
    return connected;
  } finally {
    // Interrupted is not failed: the phrase is still good.
    finish(!failed);
  }
}

/**
 * Creates a new BIP39 mnemonic, saves it securely, and connects the wallet.
 * @param pubkey The user's Nostr public key (hex string).
 * @param apiKey The Breez API key.
 * @returns The newly generated mnemonic phrase.
 * @throws Error if wallet creation or connection fails.
 */
export async function createAndConnectWallet(pubkey: string, apiKey: string): Promise<string> {
  const session = _session;
  const { generateMnemonic } = await getBip39();
  const newMnemonic = generateMnemonic(128); // 12 words, 128-bit entropy

  const connected = await saveAndConnect(pubkey, newMnemonic, apiKey, session);
  if (!connected) throw new Error('Failed to connect new wallet after creation.');

  return newMnemonic;
}

/**
 * Loads a securely stored mnemonic and connects the wallet.
 * @param pubkey The user's Nostr public key (hex string).
 * @param apiKey The Breez API key.
 * @returns True if the wallet was successfully connected, false otherwise.
 */
export async function connectWallet(pubkey: string, apiKey: string): Promise<boolean> {
  // Reading the phrase can ask the signer, so overlapping calls share that too.
  if (_stored?.pubkey === pubkey && _stored.session === _session) return _stored.done;

  const stored = { pubkey, session: _session, done: connectStoredWallet(pubkey, apiKey) };
  _stored = stored;
  try {
    return await stored.done;
  } finally {
    if (_stored === stored) _stored = null;
  }
}

async function connectStoredWallet(pubkey: string, apiKey: string): Promise<boolean> {
  const session = _session;
  const saved = await readMnemonic(pubkey);
  // Logged out while the phrase was being read: don't connect that account.
  if (session !== _session) throw new SparkConnectCancelledError();
  // A wallet was created or restored, and connected, while this was read.
  if (_connected?.pubkey === pubkey) return true;
  if (!saved?.mnemonic) {
    logger.warn('[Spark] No mnemonic found in local storage for this pubkey');
    return false;
  }

  const valid = validateMnemonic(saved.mnemonic);
  if (!valid) {
    logger.error('[Spark] Loaded mnemonic is invalid');
    // Only the one that was read: a good one may have been saved since.
    deleteMnemonic(pubkey, saved.record);
  }

  // Another phrase started connecting while this one was being read: it was
  // just created or restored, so it replaces this one, not the reverse.
  if (_attempt && !_attempt.cancelled && _attempt.pubkey === pubkey) return _attempt.done;

  return valid && initializeSdk(pubkey, saved.mnemonic, apiKey);
}

/** Close the wallet, including one that is still connecting. */
export async function disconnectWallet(): Promise<void> {
  _session++;
  if (_attempt) {
    _attempt.cancelled = true;
    sparkLoading.set(false);
  }
  await closeSdk();
}

/** Never throws, and gives up on an SDK that won't close, so the next wallet can connect. */
async function closeQuietly(sdk: BreezSdk, listenerId: string | null = null): Promise<void> {
  const close = async () => {
    if (listenerId) await sdk.removeEventListener(listenerId).catch(() => {});
    await sdk.disconnect();
  };
  await withTimeout(close(), 10000, 'SDK disconnect').catch(() => {});
}

/**
 * Close the current SDK. State is cleared before waiting, so a slow close
 * can't wipe the wallet that connects after it.
 */
async function closeSdk(): Promise<void> {
  const sdk = _sdkInstance;
  const listenerId = _eventListenerId;
  _sdkInstance = null;
  _synced = false;
  _connected = null;
  _eventListenerId = null;
  breezSdk.set(null);
  lightningAddress.set(null);
  walletBalance.set(null);
  stableBalance.set({ active: false, label: 'USDB', balance: 0n, decimals: 6 });
  walletInitialized.set(false);
  sparkSyncing.set(false);

  if (sdk) {
    const before = _closing;
    _closing = (async () => {
      await before;
      await closeQuietly(sdk, listenerId);
    })();
  }
  await _closing;
}

// The Spark SDK session, balances and lightning address belong to one
// account. Registered so any account wipe (logout, NIP-46 disconnect, a
// different pubkey authenticating) tears the SDK down — otherwise a
// switched Nostr account inherits the previous one's lightning address
// and a balance that can never sync, since the mnemonic is encrypted
// per pubkey. disconnectWallet's store resets also remove the
// spark_lightning_address localStorage key via the store subscription.
onAccountDataReset(() => {
  void disconnectWallet();
});

/**
 * Sends a payment via the Spark wallet.
 * @param destination The BOLT11 invoice, LNURL, or Lightning address.
 * @param amountSats Optional amount in sats (for amountless invoices or LNURL).
 * @param comment Optional comment for LNURL payments.
 * @returns The payment result.
 */
export async function sendPayment(
  destination: string,
  amountSats?: number,
  comment?: string
): Promise<any> {
  if (!_sdkInstance) throw new Error('Spark SDK is not initialized');

  // Once true, an error may come after the money left (see errorAfterSend).
  let sending = false;
  try {
    sparkLoading.set(true);
    const parsedInput = await _sdkInstance.parse(destination);

    // Lightning address / LNURL: pay through the LNURL flow. The recipient
    // gets exactly `amountSats`; the fee is on top (see prepareLnurlRequest).
    const payRequest = payRequestOf(parsedInput);
    if (payRequest) {
      if (!amountSats) throw new Error('Amount is required for Lightning address payments');
      const prepareResponse = await _sdkInstance.prepareLnurlPay(
        prepareLnurlRequest(payRequest, amountSats, comment)
      );
      logger.info('[Spark] LNURL pay prepared', 'spark', {
        requestedSats: amountSats,
        invoiceMsat: prepareResponse.invoiceDetails?.amountMsat,
        feeSats: prepareResponse.feeSats,
        feePolicy: prepareResponse.feePolicy
      });
      // Never send a payment that would short-change the recipient.
      const problem = lnurlPrepareProblem(prepareResponse, amountSats);
      if (problem) throw new Error(problem);

      sending = true;
      const response = await _sdkInstance.lnurlPay({ prepareResponse });
      // lnurlPay returns while the payment is still in flight; wait for the
      // outcome as bolt11 sends do, so a settled payment isn't left pending.
      const payment = await waitForSettled(response.payment as unknown as SparkPaymentLike);
      await refreshBalanceInternal();
      return { ...response, payment };
    }

    // Invoices and addresses: the SDK takes a tagged PaymentRequest, not the
    // bare string (see sdkRequests.ts).
    const prepareResponse = await _sdkInstance.prepareSendPayment(
      prepareSendRequest(destination, amountSats)
    );
    // Those go through `onchainWallet`, which can tell what happened to them.
    if (prepareResponse.paymentMethod.type === 'bitcoinAddress')
      throw new Error('To pay on-chain, enter only the Bitcoin address.');
    sending = true;
    const payment = await _sdkInstance.sendPayment(
      buildSendPaymentRequest(parsedInput.type, prepareResponse)
    );
    await refreshBalanceInternal();
    return payment;
  } catch (error) {
    logger.error('[Spark] Payment failed:', String(error));
    throw sending ? errorAfterSend(error) : error;
  } finally {
    sparkLoading.set(false);
  }
}

/** Wait for an in-flight payment's outcome through the SDK's own events. */
function waitForSettled(payment: SparkPaymentLike): Promise<SparkPaymentLike> {
  const sdk = _sdkInstance;
  return waitForSparkPayment(
    payment,
    {
      onEvent: (callback) => onSparkEvent(callback),
      getPayment: async (paymentId) =>
        sdk
          ? ((await sdk.getPayment({ paymentId })).payment as unknown as SparkPaymentLike)
          : null
    },
    BREEZ_COMPLETION_TIMEOUT_SECS * 1000
  );
}

/**
 * Quote a Lightning-address / LNURL payment without sending it: what the
 * recipient gets, the fee on top, and the total that leaves the wallet.
 * Returns null for any other destination.
 */
export async function quoteLnurlPayment(
  destination: string,
  amountSats: number
): Promise<{ recipientSats: number; feeSats: number; totalSats: number } | null> {
  if (!_sdkInstance || !amountSats || amountSats <= 0) return null;
  const payRequest = payRequestOf(await _sdkInstance.parse(destination));
  if (!payRequest) return null;
  const prepared = await _sdkInstance.prepareLnurlPay(
    prepareLnurlRequest(payRequest, amountSats)
  );
  const problem = lnurlPrepareProblem(prepared, amountSats);
  if (problem) throw new Error(problem);
  const recipientSats = Math.floor(amountSats);
  const feeSats = Number(prepared.feeSats);
  return { recipientSats, feeSats, totalSats: recipientSats + feeSats };
}

/**
 * Sends a zap payment (alias for sendPayment with LNURL support).
 * @param recipientInput The LNURL or Lightning Address of the recipient.
 * @param amountSats The amount in satoshis to send.
 * @param comment An optional comment for the payment.
 * @returns The payment object if successful.
 */
export async function sendZap(
  recipientInput: string,
  amountSats: number,
  comment: string
): Promise<any> {
  return sendPayment(recipientInput, amountSats, comment);
}

/**
 * Create an invoice to receive payment.
 * @param amountSats Amount in sats.
 * @param description Optional description.
 * @returns The invoice details.
 */
export async function receivePayment(
  amountSats: number,
  description?: string
): Promise<{ invoice: string; paymentHash?: string }> {
  if (!_sdkInstance) {
    throw new Error('Spark SDK is not initialized');
  }

  try {
    sparkLoading.set(true);

    const response = await _sdkInstance.receivePayment(
      bolt11ReceiveRequest(amountSats, description || 'Payment via zap.cooking')
    );

    logger.info('[Spark] Invoice created:', undefined, response);

    const invoice = response?.paymentRequest;
    if (!invoice) {
      throw new Error('Spark SDK did not return an invoice');
    }

    // 0.23 doesn't return the payment hash separately (it's in the invoice).
    return { invoice, paymentHash: undefined };
  } catch (error) {
    logger.error('[Spark] Failed to create invoice:', String(error));
    throw error;
  } finally {
    sparkLoading.set(false);
  }
}

// =============================================================================
// ON-CHAIN BITCOIN FUNCTIONS
// =============================================================================

/**
 * On-chain fee quote for sending Bitcoin
 */
export interface OnchainFeeQuote {
  fast: { feeSats: number; feeRate: number };
  medium: { feeSats: number; feeRate: number };
  slow: { feeSats: number; feeRate: number };
}

/**
 * Claim error types from the SDK
 */
export type ClaimErrorType = 'maxDepositClaimFeeExceeded' | 'missingUtxo' | 'generic';

/**
 * Unclaimed on-chain deposit info
 */
export interface UnclaimedDeposit {
  txid: string;
  vout: number;
  amountSats: number;
  claimError?: {
    type: ClaimErrorType;
    message: string;
  };
}

/**
 * Result of a claim deposit operation
 */
export interface ClaimDepositResult {
  txid: string;
}

/**
 * Result of a refund deposit operation
 */
export interface RefundDepositResult {
  txid: string;
}

/**
 * Generate a Bitcoin address to receive on-chain payments.
 * Funds sent to this address will need to be claimed after confirmation.
 * @returns The Bitcoin address for receiving
 */
export async function receiveOnchain(): Promise<{ address: string }> {
  if (!_sdkInstance) {
    throw new Error('Spark SDK is not initialized');
  }

  try {
    sparkLoading.set(true);

    const response = await _sdkInstance.receivePayment(bitcoinAddressReceiveRequest());

    logger.info('[Spark] On-chain address generated:', undefined, response);

    // The SDK returns the Bitcoin address in the paymentRequest field
    // (same pattern as bolt11Invoice and sparkAddress)
    const address = response?.paymentRequest;
    if (!address) {
      throw new Error('Spark SDK did not return a Bitcoin address');
    }

    return { address };
  } catch (error) {
    logger.error('[Spark] Failed to generate on-chain address:', String(error));
    throw error;
  } finally {
    sparkLoading.set(false);
  }
}

/**
 * Prepare an on-chain Bitcoin payment and get fee quotes.
 * @param address The destination Bitcoin address
 * @param amountSats The amount to send in satoshis
 * @returns Fee quotes for different confirmation speeds and the prepare response
 */
export async function prepareOnchainSend(
  address: string,
  amountSats: number
): Promise<{ feeQuote: OnchainFeeQuote; prepareResponse: PrepareSendPaymentResponse }> {
  if (!_sdkInstance) {
    throw new Error('Spark SDK is not initialized');
  }

  try {
    // Note: Don't set sparkLoading here - this is just a prepare/quote step, not an actual payment
    // A tagged PaymentRequest with the address; amount omitted = send all.
    const response = await _sdkInstance.prepareSendPayment(prepareSendRequest(address, amountSats));

    logger.info('[Spark] On-chain send prepared:', undefined, response);
    // Log full structure for debugging
    console.log(
      '[Spark] Full prepareResponse:',
      JSON.stringify(
        response,
        (key, value) => (typeof value === 'bigint' ? value.toString() : value),
        2
      )
    );

    // Extract fee quotes from the response - try multiple possible paths
    const feeQuoteData =
      response.paymentMethod.type === 'bitcoinAddress' ? response.paymentMethod.feeQuote : undefined;
    console.log(
      '[Spark] feeQuoteData:',
      JSON.stringify(
        feeQuoteData,
        (key, value) => (typeof value === 'bigint' ? value.toString() : value),
        2
      )
    );

    if (!feeQuoteData) {
      throw new Error('No fee quote returned for on-chain payment');
    }

    // Helper to extract fee value (handles BigInt)
    const extractFee = (obj: any, ...keys: string[]): number => {
      for (const key of keys) {
        const val = obj?.[key];
        if (val !== undefined && val !== null) {
          return typeof val === 'bigint' ? Number(val) : Number(val);
        }
      }
      return 0;
    };

    const extractTotalFee = (obj: any): number => {
      const totalFee = extractFee(obj, 'totalFee', 'totalFeeSat', 'totalFeeSats');
      if (totalFee > 0) return totalFee;

      const userFee = extractFee(obj, 'userFeeSat', 'userFee', 'user_fee_sat');
      const broadcastFee = extractFee(obj, 'l1BroadcastFeeSat', 'l1BroadcastFee');
      if (userFee > 0 && broadcastFee > 0) return userFee + broadcastFee;
      return userFee || broadcastFee;
    };

    // SDK returns userFeeSat (user's fee) and l1BroadcastFeeSat (L1 broadcast fee).
    // Prefer total fee when provided, otherwise sum user + broadcast fee as a safe total.
    const feeQuote: OnchainFeeQuote = {
      fast: {
        feeSats: extractTotalFee(feeQuoteData.speedFast),
        feeRate: extractFee(feeQuoteData.speedFast, 'feeRate', 'l1BroadcastFeeSat')
      },
      medium: {
        feeSats: extractTotalFee(feeQuoteData.speedMedium),
        feeRate: extractFee(feeQuoteData.speedMedium, 'feeRate', 'l1BroadcastFeeSat')
      },
      slow: {
        feeSats: extractTotalFee(feeQuoteData.speedSlow),
        feeRate: extractFee(feeQuoteData.speedSlow, 'feeRate', 'l1BroadcastFeeSat')
      }
    };

    console.log('[Spark] Extracted feeQuote:', feeQuote);

    return { feeQuote, prepareResponse: response };
  } catch (error) {
    logger.error('[Spark] Failed to prepare on-chain send:', String(error));
    throw error;
  }
}

const SYNC_WAIT_MS = 60_000;
const PAYMENTS_PER_PAGE = 100;

/**
 * The connected wallet, as `$lib/wallet/onchainSend` uses it. It stays that
 * wallet: once another one is connected, it sends nothing.
 */
export async function onchainWallet(): Promise<OnchainWallet<PrepareSendPaymentResponse>> {
  const sdk = _sdkInstance;
  const stillConnected = () => {
    if (!sdk || _sdkInstance !== sdk) throw new NotSentError('The wallet is not connected');
    return sdk;
  };
  const identity = (await stillConnected().getInfo({ ensureSynced: false })).identityPubkey;
  if (!identity) throw new NotSentError('The wallet is not ready yet');

  return {
    identity,
    usdToken: USDB_TOKEN_IDENTIFIER,

    async balances() {
      const info = await stillConnected().getInfo({ ensureSynced: false });
      return { sats: BigInt(info.balanceSats), usd: BigInt(usdbOf(info)?.balance ?? 0) };
    },

    async paymentsSince(fromTimestamp) {
      const all: Payment[] = [];
      for (;;) {
        const { payments } = await stillConnected().listPayments({
          fromTimestamp,
          offset: all.length,
          limit: PAYMENTS_PER_PAGE,
          sortAscending: true
        });
        all.push(...payments);
        if (payments.length < PAYMENTS_PER_PAGE) return all;
      }
    },

    async find(paymentId) {
      try {
        return (await stillConnected().getPayment({ paymentId })).payment;
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        if (text.includes(`Payment with id '${paymentId}' not found`)) return null;
        throw error;
      }
    },

    async sync() {
      const from = Math.floor(Date.now() / 1000);
      const log = watchSync(identity);
      try {
        const { lastSyncError, lastSyncedAt } = await withTimeout(
          stillConnected().syncWallet({}),
          SYNC_WAIT_MS,
          'syncWallet'
        );
        return !lastSyncError && (lastSyncedAt ?? 0) >= from && log.seen();
      } finally {
        log.stop();
        void refreshBalanceInternal();
      }
    },

    async prepare(address, amountSats) {
      stillConnected();
      return prepareOnchainSend(address, amountSats);
    },

    async send(prepareResponse, key) {
      // Always 'fast': Spark cooperative exits currently have fixed fees.
      const request = onchainSendRequest(prepareResponse, 'fast', key);
      const connected = stillConnected();
      sparkLoading.set(true);
      try {
        const { payment } = await connected.sendPayment(request);
        void refreshBalanceInternal();
        return payment;
      } catch (error) {
        logger.error('[Spark] On-chain send returned an error:', String(error));
        throw error;
      } finally {
        sparkLoading.set(false);
      }
    }
  };
}

/**
 * List unclaimed on-chain deposits.
 * These are Bitcoin transactions sent to the wallet's deposit address
 * that have confirmed but not yet been claimed into the Spark balance.
 * @returns Array of unclaimed deposits
 */
export async function listUnclaimedDeposits(): Promise<UnclaimedDeposit[]> {
  if (!_sdkInstance) {
    throw new Error('Spark SDK is not initialized');
  }

  try {
    const response = await _sdkInstance.listUnclaimedDeposits({});

    logger.info('[Spark] Unclaimed deposits:', undefined, response);

    const deposits = response?.deposits || [];
    return deposits.map((d: any) => {
      let claimError: UnclaimedDeposit['claimError'] | undefined;

      if (d.claimError) {
        // Parse the error type from SDK response
        const errorType = d.claimError.type || 'generic';
        const errorMessage =
          d.claimError.message ||
          (errorType === 'maxDepositClaimFeeExceeded'
            ? 'Claim fee exceeds maximum configured limit'
            : errorType === 'missingUtxo'
              ? 'UTXO not found on chain'
              : 'Failed to claim deposit');

        claimError = {
          type: errorType as ClaimErrorType,
          message: errorMessage
        };
      }

      return {
        txid: d.txid,
        vout: d.vout,
        amountSats: d.amountSats,
        claimError
      };
    });
  } catch (error) {
    logger.error('[Spark] Failed to list unclaimed deposits:', String(error));
    throw error;
  }
}

/**
 * Claim an on-chain deposit into the Spark wallet balance with a fixed max fee.
 * @param txid The transaction ID of the deposit
 * @param vout The output index of the deposit
 * @param maxFeeSats Maximum fee in satoshis willing to pay for the claim
 * @returns The claim result
 */
export async function claimDeposit(
  txid: string,
  vout: number,
  maxFeeSats?: number
): Promise<ClaimDepositResult> {
  if (!_sdkInstance) {
    throw new Error('Spark SDK is not initialized');
  }

  try {
    sparkLoading.set(true);

    // A fixed max fee when given (0.23: { type: 'fixed', amount }).
    const request = claimDepositRequest(
      txid,
      vout,
      maxFeeSats !== undefined ? { fixedSats: maxFeeSats } : undefined
    );

    const response = await _sdkInstance.claimDeposit(request);

    logger.info('[Spark] Deposit claimed:', undefined, response);

    await refreshBalanceInternal();
    // ClaimDepositResponse carries the resulting payment, not a txid.
    return { txid };
  } catch (error) {
    logger.error('[Spark] Failed to claim deposit:', String(error));
    throw error;
  } finally {
    sparkLoading.set(false);
  }
}

/**
 * Claim an on-chain deposit using network-recommended fee rate.
 * @param txid The transaction ID of the deposit
 * @param vout The output index of the deposit
 * @param leewaySatPerVbyte Additional sat/vbyte above the network recommended rate (default: 1)
 * @returns The claim result
 */
export async function claimDepositWithNetworkFee(
  txid: string,
  vout: number,
  leewaySatPerVbyte: number = 1
): Promise<ClaimDepositResult> {
  if (!_sdkInstance) {
    throw new Error('Spark SDK is not initialized');
  }

  try {
    sparkLoading.set(true);

    const request = claimDepositRequest(txid, vout, { leewaySatPerVbyte });

    const response = await _sdkInstance.claimDeposit(request);

    logger.info('[Spark] Deposit claimed with network fee:', undefined, response);

    await refreshBalanceInternal();
    // ClaimDepositResponse carries the resulting payment, not a txid.
    return { txid };
  } catch (error) {
    logger.error('[Spark] Failed to claim deposit with network fee:', String(error));
    throw error;
  } finally {
    sparkLoading.set(false);
  }
}

/**
 * Refund an on-chain deposit to an external Bitcoin address.
 * Use this when claiming is not possible or desired.
 * @param txid The transaction ID of the deposit
 * @param vout The output index of the deposit
 * @param destinationAddress The Bitcoin address to refund to
 * @param feeSatPerVbyte The fee rate in sat/vbyte for the refund transaction
 * @returns The refund result including the refund transaction ID
 */
export async function refundDeposit(
  txid: string,
  vout: number,
  destinationAddress: string,
  feeSatPerVbyte: number
): Promise<RefundDepositResult> {
  if (!_sdkInstance) {
    throw new Error('Spark SDK is not initialized');
  }

  if (!isBitcoinAddress(destinationAddress)) {
    throw new Error('Invalid Bitcoin address for refund');
  }

  try {
    sparkLoading.set(true);

    const request = refundDepositRequest(txid, vout, destinationAddress, feeSatPerVbyte);

    const response = await _sdkInstance.refundDeposit(request);

    logger.info('[Spark] Deposit refunded:', undefined, response);

    return { txid: response?.txId };
  } catch (error) {
    logger.error('[Spark] Failed to refund deposit:', String(error));
    throw error;
  } finally {
    sparkLoading.set(false);
  }
}

/**
 * Check if a string is a valid Bitcoin address (mainnet).
 * Supports P2PKH (1...), P2SH (3...), and Bech32/Bech32m (bc1...) addresses.
 * @param address The string to check
 * @returns True if it's a valid Bitcoin address
 */
export function isBitcoinAddress(address: string): boolean {
  if (!address) return false;
  const trimmed = address.trim();

  // P2PKH addresses start with 1
  if (/^1[a-km-zA-HJ-NP-Z1-9]{25,34}$/.test(trimmed)) return true;

  // P2SH addresses start with 3
  if (/^3[a-km-zA-HJ-NP-Z1-9]{25,34}$/.test(trimmed)) return true;

  // Bech32 (SegWit v0) and Bech32m (SegWit v1/Taproot) addresses start with bc1
  if (/^bc1[a-z0-9]{39,87}$/i.test(trimmed)) return true;

  return false;
}

/**
 * Get payment history with cursor-based pagination.
 * Uses toTimestamp to load older payments (pagination cursor).
 * @param limit Maximum number of payments to return (default: 30)
 * @param toTimestamp Unix timestamp - fetch payments older than this (for pagination)
 */
export async function listPayments(
  limit = 30,
  toTimestamp?: number
): Promise<{ payments: any[]; hasMore: boolean }> {
  if (!_sdkInstance) {
    throw new Error('Spark SDK is not initialized');
  }

  try {
    const request: { limit: number; toTimestamp?: number; sortAscending: boolean } = {
      limit,
      sortAscending: false // Newest first
    };

    if (toTimestamp !== undefined) {
      request.toTimestamp = toTimestamp;
    }

    logger.info('[Spark] Fetching payments: limit=' + limit + ', toTimestamp=' + toTimestamp);
    const response = await withTimeout(
      _sdkInstance.listPayments(request) as Promise<any>,
      15000,
      'listPayments'
    );
    const payments = response.payments || response || [];
    logger.info('[Spark] Fetched', payments.length, 'payments');

    // hasMore is true if we got a full page (there might be more)
    const hasMore = payments.length >= limit;

    return { payments, hasMore };
  } catch (error) {
    logger.error('[Spark] Failed to list payments:', String(error));
    throw error;
  }
}

/**
 * Sync wallet state with the network.
 */
export async function syncWallet(): Promise<void> {
  if (!_sdkInstance) {
    throw new Error('Spark SDK is not initialized');
  }

  try {
    sparkLoading.set(true);
    sparkSyncing.set(true);
    await _sdkInstance.syncWallet({});
    await refreshBalanceInternal();
    logger.info('[Spark] Wallet synced');
  } catch (error) {
    logger.error('[Spark] Sync failed:', String(error));
    throw error;
  } finally {
    sparkLoading.set(false);
    sparkSyncing.set(false);
  }
}

/**
 * Record NIP-57 zap metadata for a received payment.
 * Associates a Nostr zap request (kind 9734) and zap receipt (kind 9735)
 * with a Spark payment via the SDK's setLnurlMetadata API.
 *
 * This allows the SDK to store zap data alongside the payment record,
 * so that payment history can show which payments were Nostr zaps.
 *
 * @param paymentHash The payment hash from the bolt11 invoice in the zap receipt
 * @param zapRequest The serialized kind 9734 zap request event JSON
 * @param zapReceipt The serialized kind 9735 zap receipt event JSON
 * @param preimage Optional payment preimage
 */
export async function recordNip57ZapData(
  paymentHash: string,
  zapRequest: string,
  zapReceipt: string,
  preimage?: string
): Promise<void> {
  if (!_sdkInstance) {
    logger.debug('[Spark] Cannot record zap data - SDK not initialized');
    return;
  }

  try {
    const metadataItem: {
      paymentHash: string;
      nostrZapRequest: string;
      nostrZapReceipt: string;
      preimage?: string;
    } = {
      paymentHash,
      nostrZapRequest: zapRequest,
      nostrZapReceipt: zapReceipt
    };

    if (preimage) {
      metadataItem.preimage = preimage;
    }

    // Breez SDK 0.23 removed setLnurlMetadata (there is no replacement):
    // incoming zap receipts are published by the Lightning address server
    // (sats.zap.cooking) on its own, so this only skips enriching the local
    // wallet-history row.
    logger.debug('[Spark] Zap metadata not recorded (unsupported by this SDK):', metadataItem.paymentHash.slice(0, 16));
  } catch (error) {
    // Non-fatal: zap data recording is best-effort
    logger.warn('[Spark] Failed to record NIP-57 zap data:', String(error));
  }
}

/**
 * Checks if a Spark wallet is already configured for the current user.
 * @param pubkey The user's Nostr public key.
 * @returns True if a wallet exists in local storage, false otherwise.
 */
export function isSparkWalletConfigured(pubkey: string): boolean {
  return hasMnemonic(pubkey);
}

/**
 * Get the current SDK instance (for advanced usage).
 */
export function getSdkInstance(): any {
  return _sdkInstance;
}

/**
 * Spark wallet info for display purposes.
 */
export interface SparkWalletInfo {
  walletId: string;
  sparkAddress: string | null;
  network: string;
  createdBy: string | null;
}

/**
 * Get Spark wallet info for display.
 * @param pubkey The user's Nostr public key.
 * @returns Wallet info including ID, Spark address, network, and creator.
 */
export async function getSparkWalletInfo(pubkey: string): Promise<SparkWalletInfo | null> {
  if (!_sdkInstance) return null;

  try {
    // Get wallet ID from mnemonic
    const mnemonic = await loadMnemonic(pubkey);
    if (!mnemonic) return null;

    const walletId = getSparkWalletId(mnemonic);

    // Get Spark address (static address for receiving from other Spark users)
    let sparkAddress: string | null = null;
    try {
      const response = await _sdkInstance.receivePayment(sparkAddressReceiveRequest());
      sparkAddress = response?.paymentRequest || null;
    } catch (e) {
      logger.debug('[Spark] Could not get Spark address:', String(e));
    }

    // Check backup for createdBy info
    let createdBy: string | null = null;
    try {
      const backups = await listSparkBackups(pubkey);
      if (backups.length > 0) {
        // Check the backup event for client tag
        const { ndk, ndkReady } = await import('$lib/nostr');
        const { get } = await import('svelte/store');
        await ndkReady;
        const ndkInstance = get(ndk);

        const events = await ndkInstance.fetchEvents({
          kinds: [30078],
          authors: [pubkey],
          '#d': [backups[0].dTag]
        });

        for (const event of events) {
          const clientTag = event.tags?.find((t: string[]) => t[0] === 'client');
          if (clientTag?.[1]) {
            createdBy = clientTag[1];
            break;
          }
        }
      }
    } catch (e) {
      logger.debug('[Spark] Could not get backup info:', String(e));
    }

    return {
      walletId,
      sparkAddress,
      network: 'mainnet',
      createdBy
    };
  } catch (error) {
    logger.error('[Spark] Failed to get wallet info:', String(error));
    return null;
  }
}

export async function refreshBalance(sync = false): Promise<bigint | null> {
  const sdk = _sdkInstance;
  if (sync && sdk) {
    try {
      await sdk.syncWallet({});
      if (_sdkInstance === sdk) _synced = true;
    } catch {}
  }
  await refreshBalanceInternal();
  return get(walletBalance);
}

/**
 * Get the current lightning address.
 */
export async function getLightningAddress(): Promise<string | null> {
  if (!_sdkInstance) return null;

  try {
    const addr = await _sdkInstance.getLightningAddress();
    const address = extractLightningAddressString(addr);
    if (address) {
      lightningAddress.set(address);
      return address;
    }
    return null;
  } catch (error) {
    logger.debug('[Spark] No lightning address available:', String(error));
    return null;
  }
}

/**
 * Check if a lightning address username is available.
 * @param username The username to check (without @zap.cooking suffix)
 */
export async function checkLightningAddressAvailable(username: string): Promise<boolean> {
  if (!_sdkInstance) throw new Error('SDK not connected');

  try {
    const isAvailable = await _sdkInstance.checkLightningAddressAvailable({ username });
    logger.debug('[Spark] Username availability check:', username, isAvailable);
    return isAvailable;
  } catch (error) {
    logger.error('[Spark] Failed to check username availability:', String(error));
    throw error;
  }
}

/**
 * Register a new lightning address.
 * @param username The desired username (without @zap.cooking suffix)
 * @param description Optional description for the address
 */
export async function registerLightningAddress(
  username: string,
  description?: string
): Promise<string> {
  if (!_sdkInstance) throw new Error('SDK not connected');

  try {
    // Check current domain setting (for debugging)
    const currentDomain = browser ? localStorage.getItem('lnurlDomain') || 'not set' : 'server';
    logger.info(
      `[Spark] Registering lightning address: ${username} (current domain override: ${currentDomain})`
    );

    // Try to get the configured domain from the SDK instance if possible
    // Note: The SDK might not expose this, but the backend determines the domain
    logger.info(`[Spark] About to call SDK registerLightningAddress with username: ${username}`);

    const response = await _sdkInstance.registerLightningAddress({
      username,
      description: description || 'zap.cooking user'
    });

    // Extract address string from response using shared helper
    // Fallback uses sats.zap.cooking to match our subdomain strategy
    const address = extractLightningAddressString(response) || `${username}@sats.zap.cooking`;

    logger.info(`[Spark] SDK returned address: ${address}`);
    logger.info(`[Spark] Full registration response:`, JSON.stringify(response, null, 2));

    lightningAddress.set(address);
    logger.info('[Spark] Lightning address registered:', address);
    return address;
  } catch (error) {
    logger.error('[Spark] Failed to register lightning address:', String(error));
    throw error;
  }
}

/**
 * Delete the current lightning address.
 */
export async function deleteLightningAddress(): Promise<void> {
  if (!_sdkInstance) throw new Error('SDK not connected');

  try {
    logger.info('[Spark] Deleting lightning address...');
    await _sdkInstance.deleteLightningAddress();
    lightningAddress.set(null);
    logger.info('[Spark] Lightning address deleted');
  } catch (error) {
    logger.error('[Spark] Failed to delete lightning address:', String(error));
    throw error;
  }
}

/**
 * Restore wallet from a mnemonic phrase.
 * @param pubkey The user's Nostr public key (hex string).
 * @param mnemonic The BIP39 mnemonic phrase.
 * @param apiKey The Breez API key.
 * @returns True if restoration was successful.
 */
export async function restoreFromMnemonic(
  pubkey: string,
  rawMnemonic: string,
  apiKey: string
): Promise<boolean> {
  if (!browser) return false;
  const session = _session;

  try {
    sparkLoading.set(true);

    // Clean up the mnemonic - trim whitespace and normalize spaces
    const mnemonic = rawMnemonic.trim().replace(/\s+/g, ' ');
    logger.debug('[Spark] Restore mnemonic word count:', String(mnemonic.split(' ').length));

    // Validate mnemonic format
    if (!validateMnemonic(mnemonic)) {
      // Never log any part of the mnemonic — a single word narrows a
      // BIP-39 search meaningfully, and logs travel further than the key
      // ever should. Word count is enough to debug a malformed phrase.
      logger.error('[Spark] Mnemonic validation failed', 'spark', {
        wordCount: mnemonic.trim().split(/\s+/).length
      });
      throw new Error('Invalid mnemonic phrase');
    }

    const success = await saveAndConnect(pubkey, mnemonic, apiKey, session);
    if (!success) throw new Error('Failed to initialize SDK with mnemonic');

    // Explicitly fetch the lightning address for this wallet
    try {
      const addr = await getLightningAddress();
      logger.info('[Spark] Wallet lightning address:', addr || 'none');
    } catch (e) {
      logger.warn('[Spark] Could not fetch lightning address after restore:', String(e));
    }

    // The caller lists the wallet next: not after a logout.
    if (session !== _session) throw new SparkConnectCancelledError();

    logger.info('[Spark] Wallet restored from mnemonic');
    return true;
  } catch (error) {
    logger.error('[Spark] Failed to restore from mnemonic:', String(error));
    throw error;
  } finally {
    sparkLoading.set(false);
  }
}

/**
 * Spark wallet backup file format (compatible with Primal/Jumble/Yakihonne)
 * Version 1: NIP-04 encryption, no explicit encryption field
 * Version 2: NIP-44 or NIP-04 with explicit encryption field
 */
export interface SparkWalletBackup {
  version: number;
  type: string;
  encryption?: 'nip44' | 'nip04'; // Optional for v1 backups
  pubkey: string;
  encryptedMnemonic: string;
  walletId?: string;
  createdAt: number;
  createdBy?: string;
}

/**
 * Restore wallet from a backup file.
 * @param pubkey The user's Nostr public key (hex string).
 * @param backup The backup file contents.
 * @param apiKey The Breez API key.
 * @param decryptFn Function to decrypt the mnemonic using NIP-44.
 * @returns The phrase, so the caller can list the wallet without reading it back
 * through the signer: a logout during that read would list it anyway.
 */
export async function restoreFromBackup(
  pubkey: string,
  backup: SparkWalletBackup,
  apiKey: string,
  decryptFn: (ciphertext: string, senderPubkey: string) => Promise<string>
): Promise<string | null> {
  if (!browser) return null;
  const session = _session;

  try {
    sparkLoading.set(true);

    // Validate backup format
    if (backup.type !== 'spark-wallet-backup') {
      throw new Error('Invalid backup file format');
    }

    // Support both version 1 (NIP-04) and version 2 (NIP-44 or NIP-04)
    if (backup.version !== 1 && backup.version !== 2) {
      throw new Error(`Unsupported backup version: ${backup.version}`);
    }

    // Check if the backup belongs to the current user
    if (backup.pubkey && backup.pubkey !== pubkey) {
      throw new Error(
        'This backup belongs to a different Nostr account. ' +
          'Please log in with the correct account or use a backup file created with your current account.'
      );
    }

    // Decrypt the mnemonic
    const rawMnemonic = await decryptFn(backup.encryptedMnemonic, backup.pubkey);
    if (!rawMnemonic) {
      throw new Error('Failed to decrypt mnemonic from backup');
    }

    // Clean up the mnemonic - trim whitespace and normalize spaces
    const mnemonic = rawMnemonic.trim().replace(/\s+/g, ' ');
    logger.debug('[Spark] Decrypted mnemonic word count:', String(mnemonic.split(' ').length));

    // Validate mnemonic format
    if (!validateMnemonic(mnemonic)) {
      // Never log any part of the mnemonic — a single word narrows a
      // BIP-39 search meaningfully, and logs travel further than the key
      // ever should. Word count is enough to debug a malformed phrase.
      logger.error('[Spark] Mnemonic validation failed', 'spark', {
        wordCount: mnemonic.trim().split(/\s+/).length
      });
      throw new Error('Decrypted mnemonic is invalid');
    }

    const success = await saveAndConnect(pubkey, mnemonic, apiKey, session);
    if (!success) throw new Error('Failed to initialize SDK with mnemonic');

    // Explicitly fetch the lightning address for this wallet
    try {
      const addr = await getLightningAddress();
      logger.info('[Spark] Wallet lightning address:', addr || 'none');
    } catch (e) {
      logger.warn('[Spark] Could not fetch lightning address after restore:', String(e));
    }

    // The caller lists the wallet next: not after a logout.
    if (session !== _session) throw new SparkConnectCancelledError();

    logger.info('[Spark] Wallet restored from backup');
    return mnemonic;
  } catch (error) {
    logger.error('[Spark] Failed to restore from backup:', String(error));
    throw error;
  } finally {
    sparkLoading.set(false);
  }
}

/**
 * Create a backup of the wallet (for download).
 * @param pubkey The user's Nostr public key (hex string).
 * @param encryptFn Function to encrypt the mnemonic.
 * @param encryption The encryption method used ('nip44' or 'nip04').
 * @returns The backup object.
 */
export async function createBackup(
  pubkey: string,
  encryptFn: (plaintext: string, recipientPubkey: string) => Promise<string>,
  encryption: 'nip44' | 'nip04' = 'nip44'
): Promise<SparkWalletBackup> {
  const mnemonic = await loadMnemonic(pubkey);
  if (!mnemonic) {
    throw new Error('No wallet found to backup');
  }

  const walletId = getSparkWalletId(mnemonic);
  const encryptedMnemonic = await encryptFn(mnemonic, pubkey);

  return {
    version: 2,
    type: 'spark-wallet-backup',
    encryption,
    pubkey,
    encryptedMnemonic,
    walletId,
    createdAt: Date.now(),
    createdBy: 'zap.cooking'
  };
}

// Nostr backup constants
const BACKUP_EVENT_KIND = 30078; // NIP-78 application-specific data
const BACKUP_D_TAG = SPARK_BACKUP_D_TAG;
const BACKUP_D_TAG_PREFIX = SPARK_BACKUP_D_TAG_PREFIX;

export interface SparkBackupEntry {
  id: string;
  dTag: string;
  content: string;
  createdAt: number;
  encryptionMethod: EncryptionMethod;
  isLegacy: boolean;
  walletId?: string;
}

function normalizeMnemonic(mnemonic: string): string {
  return mnemonic.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function getSparkWalletId(mnemonic: string): string {
  const normalized = normalizeMnemonic(mnemonic);
  const hash = sha256(new TextEncoder().encode(normalized));
  return bytesToHex(hash).slice(0, 16);
}

function getBackupTag(walletId: string | null): string {
  return walletId ? `${BACKUP_D_TAG_PREFIX}${walletId}` : BACKUP_D_TAG;
}

function parseBackupTag(dTag: string): { isLegacy: boolean; walletId?: string } | null {
  if (dTag === BACKUP_D_TAG) {
    return { isLegacy: true };
  }

  if (dTag.startsWith(BACKUP_D_TAG_PREFIX)) {
    return { isLegacy: false, walletId: dTag.slice(BACKUP_D_TAG_PREFIX.length) };
  }

  return null;
}

function isDeletedBackupEvent(event: any): boolean {
  return !!event?.tags?.some((tag: string[]) => tag[0] === 'deleted' && tag[1] === 'true');
}

// Re-export encryption functions for backwards compatibility
export const hasEncryptionSupport = _hasEncryptionSupport;
export const getBestEncryptionMethod = _getBestEncryptionMethod;

/**
 * @deprecated Use hasEncryptionSupport() from encryptionService instead
 */
export function hasNip44Support(): boolean {
  return _getBestEncryptionMethod() === 'nip44';
}

/**
 * @deprecated Use hasEncryptionSupport() from encryptionService instead
 */
export function hasNip04Support(): boolean {
  const method = _getBestEncryptionMethod();
  return method === 'nip04' || method === 'nip44';
}

/**
 * Backup wallet mnemonic to Nostr relays.
 * Uses NIP-78 (kind 30078) replaceable events with NIP-44 encryption (falls back to NIP-04).
 * @param pubkey The user's Nostr public key.
 */
export async function backupWalletToNostr(pubkey: string): Promise<any> {
  if (!browser) throw new Error('Backup can only be performed in browser');

  // Block sessions that can't encrypt to the user's real key, with a
  // session-specific reason (this also covers a missing local key or an
  // extension without encryption). Checked before loading the mnemonic,
  // which may itself need to decrypt, so the reason isn't masked by
  // "No wallet found". Some NIP-46 remote signers may encrypt under their
  // session/auth key rather than the user's real identity key, producing
  // ciphertext that no future session can decrypt — even on the same
  // account. Since we can't reliably detect which remote signers behave
  // this way, the conservative default is to allow new backups only from
  // nsec / passkey / NIP-07 users.
  const backupBlocker = getNostrBackupBlocker();
  if (backupBlocker) {
    throw new Error(
      describeNostrBackupBlocker(backupBlocker, 'Please save your recovery phrase manually')
    );
  }

  const mnemonic = await loadMnemonic(pubkey);
  if (!mnemonic) {
    throw new Error('No wallet found to backup');
  }

  // Create the backup event (kind 30078 - NIP-78 application-specific data)
  const { ndk, ndkReady } = await import('$lib/nostr');
  const { NDKEvent } = await import('@nostr-dev-kit/ndk');
  const { get } = await import('svelte/store');

  await ndkReady;
  const ndkInstance = get(ndk);

  // Encrypt using the unified encryption service
  assertStillSignedInAs(pubkey);
  logger.info('[Spark] Encrypting mnemonic...');
  const { ciphertext: encryptedMnemonic, method: encryptionMethod } = await encrypt(
    pubkey,
    mnemonic
  );
  logger.info(`[Spark] Encrypted with ${encryptionMethod ?? 'nip44'}`);
  assertStillSignedInAs(pubkey);

  const walletId = getSparkWalletId(mnemonic);

  // Create and sign using NDK (works with any signer type)
  const ndkEvent = new NDKEvent(ndkInstance);
  ndkEvent.kind = BACKUP_EVENT_KIND;
  ndkEvent.content = encryptedMnemonic;
  ndkEvent.tags = [
    ['d', getBackupTag(walletId)],
    ['client', 'zap.cooking'],
    ['encryption', encryptionMethod || 'nip44']
  ];

  logger.info('[Spark] Signing backup event...');
  await ndkEvent.sign();

  logger.info('[Spark] Publishing backup to Nostr relays...');
  await saveBackup(ndkEvent, pubkey, ndkInstance);

  logger.info('[Spark] Wallet backed up to Nostr successfully');
  return ndkEvent.rawEvent();
}

/**
 * Check whether a specific Spark wallet (by wallet id) has a backup on
 * Nostr relays. The per-wallet d-tag makes this an exact, indexed query —
 * no decryption needed. EOSE settles a fast, definite false; the deadline
 * returns null ("couldn't check"), so callers can distinguish "definitely
 * not backed up" (false) from "unknown" (null).
 */
export async function hasSparkWalletBackupOnNostr(
  pubkey: string,
  walletId: string
): Promise<boolean | null> {
  if (!browser) return false;

  try {
    const { ndk, ndkReady } = await import('$lib/nostr');
    const { get } = await import('svelte/store');

    await ndkReady;
    const ndkInstance = get(ndk);

    const filter = {
      kinds: [BACKUP_EVENT_KIND],
      authors: [pubkey],
      '#d': [getBackupTag(walletId)]
    };

    // Live subscription: resolve true on the first matching event, false
    // on EOSE (every relay that got the REQ answered — a fast, definite
    // "no backup" instead of burning the deadline), and null on the
    // deadline (relays unreachable — "unknown", never a false "missing").
    return await new Promise<boolean | null>((resolve) => {
      const sub = ndkInstance.subscribe(filter, { closeOnEose: false });
      let settled = false;
      const done = (value: boolean | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sub.stop();
        resolve(value);
      };
      const timer = setTimeout(() => done(null), 10000);

      sub.on('event', (event: NDKEvent) => {
        // Ignore delete markers (empty replacements published to
        // overwrite a backup).
        if (!event.content || isDeletedBackupEvent(event)) return;
        done(true);
      });

      sub.on('eose', () => done(false));
    });
  } catch (error) {
    console.warn('[Spark] Failed to check wallet backup status:', error);
    return null;
  }
}

const pickSparkBackups = (events: BackupEvent[], pubkey: string) =>
  newestBackups(events, pubkey, isSparkBackupTag);

/**
 * Once a Spark backup is found, how long the other relays get: they may have more
 * wallets, or know that this one was deleted.
 */
const SPARK_BACKUP_GRACE_MS = 2000;

/** This account's Spark backups, newest first. `complete`: every relay answered, so there are no others. */
export async function findSparkBackups(
  pubkey: string
): Promise<{ backups: SparkBackupEntry[]; complete: boolean }> {
  if (!browser) return { backups: [], complete: false };

  const { events, complete } = await searchWalletBackups(pubkey).soon(
    (found) => pickSparkBackups(found, pubkey).map((b) => b.event),
    SPARK_BACKUP_GRACE_MS
  );
  const backups = pickSparkBackups(events, pubkey).map(({ dTag, event }): SparkBackupEntry => {
    const tagged = event.tags.find((t) => t[0] === 'encryption')?.[1];
    const { isLegacy, walletId } = parseBackupTag(dTag)!;
    return {
      id: event.id || `${dTag}:${event.created_at}`,
      dTag,
      content: event.content,
      createdAt: event.created_at,
      encryptionMethod:
        tagged === 'nip04' || tagged === 'nip44' ? tagged : detectEncryptionMethod(event.content),
      isLegacy,
      walletId
    };
  });
  return { backups: backups.sort((a, b) => b.createdAt - a.createdAt), complete };
}

export async function listSparkBackups(pubkey: string): Promise<SparkBackupEntry[]> {
  try {
    return (await findSparkBackups(pubkey)).backups;
  } catch (error) {
    logger.warn('[Spark] Failed to list backups from Nostr:', String(error));
    return [];
  }
}

export async function restoreSparkBackup(
  pubkey: string,
  apiKey: string,
  backup: SparkBackupEntry
): Promise<string | null> {
  if (!browser) return null;
  const session = _session;

  // Check that we have decryption support
  if (!hasEncryptionSupport()) {
    throw new Error(
      'No decryption method available. Please ensure you are logged in with a signer.'
    );
  }

  if (!backup.content) {
    return null;
  }

  logger.info('[Spark] Restoring wallet from backup:', backup.dTag);

  const encryptionMethod = backup.encryptionMethod || detectEncryptionMethod(backup.content);
  const { plaintext: mnemonic, source } = await decryptBackup(
    pubkey,
    backup.content,
    encryptionMethod,
    { legacy: 'prompt' }
  );

  if (!mnemonic) {
    throw new Error('Failed to decrypt backup. Make sure you are using the same Nostr key.');
  }

  const normalizedMnemonic = normalizeMnemonic(mnemonic);
  if (!validateMnemonic(normalizedMnemonic)) {
    // The most common cause is a backup that was created by a NIP-46 remote
    // signer before the guard was added. Those signers encrypted with an
    // ephemeral session key, so decrypting with the user's identity key
    // produces garbage that passes decrypt() but fails BIP-39 validation.
    throw new Error(
      'Backup decrypted but the recovery phrase is unreadable. ' +
      'This usually means the backup was created while signed in with a remote signer (Amber, Primal) ' +
      'that used a temporary session key. Sign in with the same signer app you used when the ' +
      'backup was created, then try again. If that is not possible, restore from a written recovery phrase instead.'
    );
  }

  logger.info('[Spark] Initializing wallet from Nostr backup...');
  const success = await saveAndConnect(pubkey, normalizedMnemonic, apiKey, session);
  if (!success) throw new Error('Failed to initialize wallet from backup');

  try {
    const addr = await getLightningAddress();
    logger.info('[Spark] Wallet lightning address:', addr || 'none');
  } catch (e) {
    logger.warn('[Spark] Could not fetch lightning address after restore:', String(e));
  }

  // Encrypted under a legacy key (#897): republish under the session key
  // through the normal guarded path (which reads back the mnemonic just
  // saved), or for NIP-46 — which can't create backups — queue the
  // one-time "save your recovery phrase" notice.
  await settleLegacySparkBackup(getSparkWalletId(normalizedMnemonic), source, () =>
    backupWalletToNostr(pubkey)
  );

  // The caller lists the wallet next: not after a logout.
  if (session !== _session) throw new SparkConnectCancelledError();

  logger.info('[Spark] Wallet restored from Nostr backup successfully');
  return normalizedMnemonic;
}

/**
 * Restore wallet from Nostr backup.
 * Fetches NIP-78 event and decrypts with NIP-44 or NIP-04 (based on encryption tag).
 * @param pubkey The user's Nostr public key.
 * @param apiKey The Breez API key.
 * @returns The decrypted mnemonic if found, null otherwise.
 */
export async function restoreWalletFromNostr(
  pubkey: string,
  apiKey: string
): Promise<string | null> {
  if (!browser) return null;

  logger.info('[Spark] Searching for Nostr backups...');
  const backups = await listSparkBackups(pubkey);

  if (!backups.length) {
    logger.info('[Spark] No backup found on Nostr relays');
    return null;
  }

  return restoreSparkBackup(pubkey, apiKey, backups[0]);
}

/**
 * Is there a Spark backup to restore? Null when none was found but some relays
 * couldn't be asked. Reads only what's public, so the signer isn't asked.
 */
export async function hasSparkBackupInNostr(pubkey: string): Promise<boolean | null> {
  if (!browser) return false;

  try {
    const pick = (found: BackupEvent[]) => pickSparkBackups(found, pubkey).map((b) => b.event);
    const { events, complete } = await searchWalletBackups(pubkey).soon(pick, 1000);
    return pick(events).length > 0 || (complete ? false : null);
  } catch (error) {
    logger.warn('[Spark] Failed to check backup status:', String(error));
    return null;
  }
}

/**
 * Relay backup status result
 */
export interface RelayBackupStatus {
  relay: string;
  hasBackup: boolean;
  timestamp?: number;
  error?: string;
}

/**
 * Check which relays have a backup of the wallet.
 * Queries each relay individually to determine backup status.
 * @param pubkey The user's Nostr public key.
 * @returns Array of relay backup statuses.
 */
export async function checkRelayBackups(pubkey: string): Promise<RelayBackupStatus[]> {
  if (!browser) return [];

  const { ndk, ndkReady, relays } = await import('$lib/nostr');
  const { standardRelays } = await import('$lib/consts');
  const { get } = await import('svelte/store');
  const { NDKRelaySet } = await import('@nostr-dev-kit/ndk');

  await ndkReady;
  const ndkInstance = get(ndk);

  // Use the user's explicitly configured relays (from localStorage or defaults)
  // This avoids showing random outbox/gossip relays
  const relaysToCheck: string[] = Array.isArray(relays)
    ? relays.filter((r: unknown): r is string => typeof r === 'string')
    : standardRelays;

  if (relaysToCheck.length === 0) {
    logger.warn('[Spark] No relays configured');
    return [];
  }

  logger.info(`[Spark] Checking backup status on ${relaysToCheck.length} relays...`);

  const results: RelayBackupStatus[] = [];

  // Query each relay individually in parallel
  const checkPromises = relaysToCheck.map(async (relayUrl): Promise<RelayBackupStatus> => {
    try {
      // Create a filter for Spark backup events (legacy + multi-backup tags)
      const filter = {
        kinds: [BACKUP_EVENT_KIND],
        authors: [pubkey]
      };

      // Create a relay set for this specific relay
      const relaySet = NDKRelaySet.fromRelayUrls([relayUrl], ndkInstance, true);

      // Fetch from this specific relay with timeout
      const events = await Promise.race([
        ndkInstance.fetchEvents(filter, { closeOnEose: true }, relaySet),
        new Promise<Set<any>>((resolve) => setTimeout(() => resolve(new Set()), 8000))
      ]);

      if (events && events.size > 0) {
        let latestEvent: any = null;
        for (const event of events) {
          const dTag = event.tags?.find((tag: string[]) => tag[0] === 'd')?.[1];
          if (!dTag || !parseBackupTag(dTag) || isDeletedBackupEvent(event) || !event.content) {
            continue;
          }
          if (!latestEvent || event.created_at! > latestEvent.created_at!) {
            latestEvent = event;
          }
        }

        if (latestEvent) {
          return {
            relay: relayUrl,
            hasBackup: true,
            timestamp: latestEvent?.created_at ? latestEvent.created_at * 1000 : undefined
          };
        }
      }

      return {
        relay: relayUrl,
        hasBackup: false
      };
    } catch (error) {
      logger.warn(`[Spark] Failed to check backup on ${relayUrl}: ${String(error)}`);
      return {
        relay: relayUrl,
        hasBackup: false,
        error: 'Connection failed'
      };
    }
  });

  const resultsArray = await Promise.all(checkPromises);
  results.push(...resultsArray);

  const backupCount = results.filter((r) => r.hasBackup).length;
  logger.info(`[Spark] Backup check complete: ${backupCount}/${results.length} relays have backup`);

  return results;
}

/**
 * Delete Spark wallet backup from Nostr relays.
 * Publishes an empty replaceable event to overwrite the backup (more reliable than NIP-09).
 * @param pubkey The user's Nostr public key (hex string).
 */
export async function deleteBackupFromNostr(
  pubkey: string,
  walletId?: string
): Promise<BackupDeletion> {
  if (!browser) throw new Error('Backup deletion can only be performed in browser');

  const { ndk, ndkReady } = await import('$lib/nostr');
  const { NDKEvent } = await import('@nostr-dev-kit/ndk');
  const { get } = await import('svelte/store');

  await ndkReady;
  const ndkInstance = get(ndk);

  const mnemonic = walletId ? null : await loadMnemonic(pubkey);
  const resolvedWalletId = walletId || (mnemonic ? getSparkWalletId(mnemonic) : null);
  const backupTag = getBackupTag(resolvedWalletId);

  logger.info('[Spark] Deleting backup by publishing empty replacement...');

  // Create an empty replaceable event with the same d-tag to overwrite the backup
  // This is more reliable than NIP-09 deletion since relays must replace the old event
  const ndkEvent = new NDKEvent(ndkInstance);
  ndkEvent.kind = BACKUP_EVENT_KIND;
  ndkEvent.content = ''; // Empty content - no backup data
  ndkEvent.tags = [
    ['d', backupTag],
    ['deleted', 'true']
  ];

  // Sign using NDK (works with any signer type)
  logger.info('[Spark] Signing empty backup event...');
  await ndkEvent.sign();

  logger.info('[Spark] Publishing empty backup to overwrite existing...');
  return deleteBackup(ndkEvent, pubkey, ndkInstance, backupTag);
}

/**
 * Check if a lud16 address matches the Spark wallet's lightning address.
 * Useful for determining if the user's profile lud16 is their Spark wallet.
 * @param lud16 The lightning address to check (e.g., from user's Nostr profile)
 * @returns True if the lud16 matches the Spark wallet's address
 */
export function isSparkLightningAddress(lud16: string | null | undefined): boolean {
  if (!lud16) return false;

  const sparkAddr = get(lightningAddress);
  if (!sparkAddr) return false;

  // Normalize both addresses for comparison (lowercase, trim)
  const normalizedLud16 = lud16.toLowerCase().trim();
  const normalizedSparkAddr = sparkAddr.toLowerCase().trim();

  return normalizedLud16 === normalizedSparkAddr;
}

/**
 * Get the current Spark lightning address value (non-reactive).
 */
export function getSparkLightningAddress(): string | null {
  return get(lightningAddress);
}

// Pubkeys already swept this session — the sweep is idempotent, but
// there's no reason to re-check on every auth-state emission.
const legacyMnemonicSwept = new Set<string>();

/**
 * Proactively upgrade a legacy V1 mnemonic to V2 at login.
 *
 * V1 derives its key from the (public) pubkey, so a V1 record is readable
 * by anyone who can read localStorage. The existing migration only runs
 * inside loadMnemonic — i.e. when the user opens the Spark wallet — which
 * leaves the record exposed indefinitely for users who never open it.
 *
 * Skipped for NIP-46 sessions (canCreateNostrBackup is false: a bunker
 * round-trip per encrypt isn't viable here), so those keep V1 until the
 * wallet is opened, exactly as before. Never throws — a failed migration
 * leaves V1 in place and retries on the next login.
 *
 * @param pubkey The user's Nostr public key (hex string).
 */
export async function sweepLegacyMnemonic(pubkey: string): Promise<void> {
  if (!browser || !pubkey) return;
  if (legacyMnemonicSwept.has(pubkey)) return;
  if (!hasLegacyMnemonic(pubkey)) return;
  if (!canCreateNostrBackup()) return;

  legacyMnemonicSwept.add(pubkey);
  try {
    const migrated = await migrateLegacyMnemonic(pubkey);
    if (migrated) {
      logger.info('Migrated legacy V1 mnemonic to V2 at login', 'spark');
    }
  } catch (e) {
    // Signer denied or unavailable — V1 record is untouched. Allow a
    // retry on the next login rather than marking this pubkey done.
    legacyMnemonicSwept.delete(pubkey);
    logger.warn('Legacy mnemonic migration deferred', 'spark', e);
  }
}

// Export storage utilities
export { clearAllSparkWallets, deleteMnemonic, loadMnemonic, hasLegacyMnemonic };
