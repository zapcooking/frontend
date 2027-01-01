/**
 * Wallet Manager
 *
 * Unified interface for managing multiple wallet types.
 * Routes operations to the appropriate wallet implementation.
 */

import { get, writable } from 'svelte/store';
import { fetchLightningAddressInvoice } from '$lib/lightningAddressInvoice';
import {
  failed,
  fromBreez,
  fromError,
  fromPreimage,
  unavailable,
  type PaymentResult
} from './paymentOutcome';
import { signedWords, type SignedWords } from './messageParts';
import { hasStoredMnemonic } from '$lib/spark/storage';
import { ndkReady } from '$lib/nostr';
import { onAccountDataReset } from '$lib/sessionCleanup';
import { recordNudgeMoment } from '$lib/accountNudge';
import {
  type Wallet,
  type WalletKind,
  wallets,
  activeWallet,
  walletBalance,
  walletLoading,
  walletLastSync,
  addWallet,
  removeWallet,
  setActiveWallet,
  getActiveWallet,
  walletsDecrypted,
  walletRestoring
} from './walletStore';
import {
  connectNwc,
  disconnectNwc,
  getNwcBalance,
  payNwcInvoice,
  payNwcLightningAddress,
  isLightningAddress,
  createNwcInvoice,
  lookupNwcInvoice,
  isNwcConnected,
  isNwcConnectedTo,
  getNwcDisplayName,
  getNwcInfo,
  listNwcTransactions,
  type NwcTransaction
} from './nwc';
import {
  canUseWebln,
  connectWebln,
  payWeblnInvoice,
  makeWeblnInvoice,
  isWeblnConnected,
  forgetWeblnBalance
} from './webln';
import { keepPick, payer, payWithWallet, settlePayer, startPayer, payerFellBack } from './payer';

// Import Spark functions
import {
  walletBalance as sparkBalance,
  walletInitialized as sparkInitialized,
  sparkSyncing,
  onSparkEvent,
  lightningAddress as sparkLightningAddress,
  connectWallet as connectSparkWallet,
  disconnectWallet as disconnectSparkWallet,
  listPayments as listSparkPayments,
  refreshBalance as refreshSparkBalance,
  receivePayment as receiveSparkPayment,
  recentSparkPayments
} from '$lib/spark';
import { userPublickey } from '$lib/nostr';
import {
  conversionDestinedForBitcoin,
  extractSparkConversion,
  extractSparkPaymentAsset,
  extractSparkPaymentSats,
  isTokenPayment,
  type SparkConversion
} from './sparkPayment';

/**
 * Connect a new wallet
 */
export async function connectWallet(
  kind: WalletKind,
  data?: string,
  /**
   * 'setup': the user connected or created it (the account nudge's natural
   * moment). 'restore': the login-time auto-restore, which doesn't count.
   */
  origin: 'setup' | 'restore' = 'setup'
): Promise<{ success: boolean; wallet?: Wallet; error?: string }> {
  const account = get(userPublickey);
  try {
    walletLoading.set(true);

    let name: string;

    switch (kind) {
      case 3: // NWC
        if (!data) {
          throw new Error('NWC connection URL required');
        }
        await connectNwc(data);
        // Probe the wallet before declaring success. A relay connection
        // alone proves nothing: with a revoked string or a dead wallet
        // node the relay connects fine but the wallet never answers, and
        // every later balance/payment call then times out silently.
        // Fail the connect with a clear message instead. A wallet that
        // answers "not implemented" for get_info is alive though — accept
        // it and fall back to the pubkey-based name.
        try {
          const info = await getNwcInfo();
          name = info.alias || getNwcDisplayName(data);
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          if (/not.?implemented|not.?supported/i.test(message)) {
            name = getNwcDisplayName(data);
          } else {
            try {
              await disconnectNwc();
            } catch {
              // connection state is already cleaned up
            }
            throw new Error(
              /timeout/i.test(message)
                ? 'Wallet did not respond — the wallet node may be down or the connection string revoked.'
                : `Wallet rejected the connection: ${message}`
            );
          }
        }
        break;

      case 4: // Spark
        // Spark connection is handled separately via the Spark module
        // This just registers it in the wallet list
        name = 'Breez Spark';
        break;

      default:
        throw new Error(`Unknown wallet kind: ${kind}`);
    }

    // The wallet took a while to answer, and someone else signed in meanwhile.
    if (get(userPublickey) !== account) {
      if (kind === 3) await disconnectNwc();
      throw new Error('The signed-in account changed');
    }

    // Add to wallet store
    const wallet = addWallet(kind, name, data || kind.toString());

    // Make it active
    if (origin === 'setup') payWithWallet(wallet.id);
    else {
      setActiveWallet(wallet.id);
      keepPick(wallet.id);
    }

    // Not waited for: the wallet is connected, and its balance can take half a minute.
    void refreshBalance().catch((e) => console.warn('[WalletManager] No balance yet:', e));
    if (origin === 'setup') {
      const pubkey = get(userPublickey);
      if (pubkey) recordNudgeMoment(pubkey, 'wallet');
    }
    return { success: true, wallet };
  } catch (e) {
    const error = e instanceof Error ? e.message : 'Connection failed';
    console.error('[WalletManager] Connection failed:', error);
    return { success: false, error };
  } finally {
    walletLoading.set(false);
  }
}

/**
 * Disconnect a wallet
 */
export async function disconnectWallet(walletId?: number): Promise<void> {
  const wallet = walletId ? get(wallets).find((w) => w.id === walletId) : getActiveWallet();

  if (!wallet) {
    console.warn('[WalletManager] No wallet to disconnect');
    return;
  }

  try {
    switch (wallet.kind) {
      case 3: // NWC
        await disconnectNwc();
        break;

      case 4: // Spark
        await disconnectSparkWallet();
        break;
    }

    removeWallet(wallet.id);
  } catch (e) {
    console.error('[WalletManager] Disconnect error:', e);
    // Still remove from store even if disconnect fails
    removeWallet(wallet.id);
  }
  settlePayer();
}

/**
 * Ensure the active wallet is connected (reconnect if needed)
 */
async function ensureWalletConnected(wallet: Wallet): Promise<boolean> {
  try {
    switch (wallet.kind) {
      case 3: // NWC
        // Check if already connected to the correct wallet to avoid reconnection attempts
        if (wallet.data) {
          if (isNwcConnectedTo(wallet.data)) {
            return true;
          }
          await connectNwc(wallet.data);
          return true;
        }
        return false;

      case 4: // Spark
        if (!get(sparkInitialized)) {
          const apiKey = import.meta.env.VITE_BREEZ_API_KEY;
          const pubkey = get(userPublickey);
          if (apiKey && pubkey) {
            try {
              const connected = await connectSparkWallet(pubkey, apiKey);
              return connected;
            } catch (sparkError) {
              // WASM errors can occur if SDK is in bad state
              console.warn('[WalletManager] Spark reconnect failed (WASM error?):', sparkError);
              return false;
            }
          }
          return false;
        }
        return true;

      default:
        return false;
    }
  } catch (e) {
    console.warn('[WalletManager] Failed to reconnect wallet:', e);
    return false;
  }
}

/**
 * Get balance from the active wallet
 * @param sync For Spark: if true, sync with network first (slower but gets fresh data). Default false.
 */
export interface RefreshBalanceOptions {
  /**
   * Fail fast on a dead NWC wallet: a single get_balance attempt instead
   * of the retry/backoff loop. Only for user-triggered refreshes —
   * background paths (post-payment, restore, periodic) want the retries
   * so a transient relay blip can't blank a balance we already had.
   */
  fastFailNwc?: boolean;
}

export async function refreshBalance(
  sync = false,
  opts: RefreshBalanceOptions = {}
): Promise<number | null> {
  const wallet = getActiveWallet();

  if (!wallet) {
    walletBalance.set(null);
    return null;
  }

  // The answer can take half a minute. By then another wallet, or account, may be in its place.
  const account = get(userPublickey);
  const show = (balance: number | null) => {
    if (getActiveWallet()?.id !== wallet.id || get(userPublickey) !== account) return false;
    walletBalance.set(balance);
    return true;
  };

  try {
    walletLoading.set(true);

    // Ensure the wallet is connected before trying to get balance
    const connected = await ensureWalletConnected(wallet);
    if (!connected) {
      // Silently return - wallet not connected is expected during initialization
      show(null);
      return null;
    }

    let balance: number | null = null;

    switch (wallet.kind) {
      case 3: // NWC
        try {
          // Interactive refreshes fail fast (one attempt) so a dead
          // wallet surfaces in a single timeout instead of holding the
          // loading state ~30s; background callers keep the retry loop.
          balance = await getNwcBalance(opts.fastFailNwc ? 1 : 3);
        } catch (e) {
          console.warn('[WalletManager] NWC balance fetch failed (will retry on next refresh):', e);
          // Don't throw - the wallet is still connected, just couldn't fetch balance
          balance = null;
        }
        break;

      case 4: // Spark
        // Trigger a refresh and get balance from Spark store
        // Pass sync flag - only sync when needed (payment detection)
        try {
          const sparkBal = await refreshSparkBalance(sync);
          // Not synced yet. The one on screen stays.
          if (sparkBal === null) return null;
          balance = Number(sparkBal);
        } catch (e) {
          console.warn('[WalletManager] Spark balance refresh failed:', e);
          // Fall back to current store value
          const currentBal = get(sparkBalance);
          balance = currentBal !== null ? Number(currentBal) : null;
        }
        break;
    }

    if (!show(balance)) return null;
    if (balance !== null) {
      walletLastSync.set(Date.now());
    }
    return balance;
  } catch (e) {
    console.error('[WalletManager] Failed to refresh balance:', e);
    show(null);
    return null;
  } finally {
    walletLoading.set(false);
  }
}

export type { PaymentResult, PaymentStatus } from './paymentOutcome';

/**
 * Can this site pay right now, without leaving the app?
 *   - 'ready': connected (WebLN, NWC, or an initialized Breez wallet)
 *   - 'connectable': set up on this site and able to connect (an NWC
 *     string, or a Breez wallet whose encrypted seed is stored here)
 *   - 'none': nothing usable on this site. Wallet setup is per-origin, so
 *     a preview domain starts here even when zap.cooking has a wallet.
 */
export function walletAvailability(): 'ready' | 'connectable' | 'none' {
  const wallet = getActiveWallet();
  if (!wallet) {
    if (get(payer) !== 'webln' || !canUseWebln()) return 'none';
    return isWeblnConnected() ? 'ready' : 'connectable';
  }
  switch (wallet.kind) {
    case 3:
      if (!wallet.data) return 'none';
      return isNwcConnectedTo(wallet.data) ? 'ready' : 'connectable';
    case 4: {
      if (get(sparkInitialized)) return 'ready';
      // Right after login the seed may still be on its way back from the
      // Nostr backup: connectable, not missing.
      if (get(walletRestoring)) return 'connectable';
      const pubkey = get(userPublickey);
      return pubkey && import.meta.env.VITE_BREEZ_API_KEY && hasStoredMnemonic(pubkey)
        ? 'connectable'
        : 'none';
    }
    default:
      return 'none';
  }
}

/** Connect the active wallet if needed; false when it can't pay on this site. */
export async function ensurePaymentWalletReady(): Promise<boolean> {
  const availability = walletAvailability();
  if (availability === 'ready') return true;
  if (availability === 'none') return false;
  const wallet = getActiveWallet();
  if (wallet) return ensureWalletConnected(wallet);
  return connectWebln().then(
    () => true,
    (e) => {
      console.warn('[WalletManager] The browser wallet is not ready:', e);
      return false;
    }
  );
}

/**
 * Send a payment via the active wallet, and report what actually happened
 * (see $lib/wallet/paymentOutcome): success only when the wallet confirms
 * the payment completed. 'pending' means it may still complete; callers
 * must not retry or fall back to another payment method.
 * @param invoice The bolt11 invoice to pay
 * @param metadata Optional metadata for pending transaction display
 */
export async function sendPayment(
  invoice: string,
  metadata?: { amount?: number; description?: string; comment?: string; pubkey?: string }
): Promise<PaymentResult> {
  const wallet = getActiveWallet();

  // The browser wallet pays (see ./payer). It keeps its own history.
  if (!wallet) {
    if (walletAvailability() === 'none') return unavailable();
    // Pressed by this account, for the browser wallet: not for whoever is here afterwards.
    const pubkey = get(userPublickey);
    const changed = () => get(userPublickey) !== pubkey || get(payer) !== 'webln';
    walletLoading.set(true);
    try {
      if (!isWeblnConnected()) {
        try {
          await connectWebln();
        } catch (e) {
          return unavailable(e instanceof Error ? e.message : undefined);
        }
      }
      let bolt11 = invoice;
      if (isLightningAddress(invoice)) {
        try {
          bolt11 = await fetchLightningAddressInvoice(
            invoice.trim().toLowerCase(),
            (metadata?.amount ?? 0) * 1000,
            metadata?.comment
          );
        } catch (e) {
          // The wallet wasn't asked yet, so nothing can have been paid.
          return failed(e instanceof Error ? e.message : "Couldn't get an invoice from this address");
        }
      }
      if (changed()) return failed('Your account or wallet changed, so nothing was sent.');
      const result = fromPreimage((await payWeblnInvoice(bolt11)).preimage);
      if (!changed()) forgetWeblnBalance();
      return result;
    } catch (e) {
      console.error('[WalletManager] Browser wallet payment failed:', e);
      const result = fromError(e);
      if (result.status === 'pending' && !changed()) forgetWeblnBalance();
      return result;
    } finally {
      walletLoading.set(false);
    }
  }

  // Nothing usable on this site (e.g. a preview domain): say so at once.
  if (walletAvailability() === 'none') return unavailable();

  // Generate a temporary ID for the pending transaction
  const pendingId = `pending-${Date.now()}-${Math.random().toString(36).substring(7)}`;

  // Add pending transaction if we have metadata. The `comment` field is the
  // user-typed zap message — distinct from `description`, which is a generic
  // display string. WalletPanel renders comment in italics on the row when
  // present, so callers should pass the message through here.
  if (metadata?.amount) {
    addPendingTransaction({
      id: pendingId,
      type: 'outgoing',
      amount: metadata.amount,
      description: metadata.description || 'Sending payment...',
      comment: metadata.comment,
      timestamp: Math.floor(Date.now() / 1000),
      pubkey: metadata.pubkey,
      walletId: wallet.id
    });
  }

  let result: PaymentResult;
  let sdkPaymentId: string | undefined;
  try {
    walletLoading.set(true);

    // Ensure the wallet is connected before trying to pay
    const connected = await ensureWalletConnected(wallet);
    if (!connected) {
      result = unavailable('Wallet not connected. Please try again.');
    } else {
      switch (wallet.kind) {
        case 3: // NWC
          // Check if it's a Lightning address
          if (isLightningAddress(invoice)) {
            if (!metadata?.amount) {
              throw new Error('Amount is required for Lightning address payments');
            }
            const lnAddrResult = await payNwcLightningAddress(
              invoice,
              metadata.amount,
              metadata?.comment,
              wallet.data
            );
            result = fromPreimage(lnAddrResult.preimage);
          } else {
            result = fromPreimage((await payNwcInvoice(invoice, wallet.data)).preimage);
          }
          break;

        case 4: {
          // Spark (Breez). Decided by the payment's status, not by the call
          // returning: a payment still in flight is pending, not sent.
          const { sendZap } = await import('$lib/spark');
          const payment = await sendZap(invoice, metadata?.amount || 0, metadata?.comment || '');
          result = fromBreez(payment);
          sdkPaymentId = sparkPaymentIdOf(payment);
          break;
        }

        default:
          throw new Error(`Unknown wallet kind: ${wallet.kind}`);
      }
    }
  } catch (e) {
    console.error('[WalletManager] Payment failed:', e);
    result = fromError(e);
  } finally {
    walletLoading.set(false);
  }

  // The wallet history row: completed stays (dedups with the real entry),
  // pending stays visible as pending, anything else is removed.
  if (metadata?.amount) {
    // Tie the row to its SDK payment, so it settles when that payment does
    // (settleSparkPendingRows) instead of sitting at "Sending…" until expiry.
    if (sdkPaymentId) updatePendingTransaction(pendingId, { sdkPaymentId });
    if (result.status === 'completed') updatePendingTransactionStatus(pendingId, 'completed');
    else if (result.status !== 'pending') removePendingTransaction(pendingId);
    else settleSparkPendingRows(succeededPayments(get(recentSparkPayments)));
  }
  if (result.status === 'completed' || result.status === 'pending') {
    // Never let a refresh error escape: the outcome above is what the zap
    // UI must show (an escaped rejection only reaches the ErrorBoundary log).
    try {
      await refreshBalance();
      signalTransactionsRefresh();
    } catch (e) {
      console.warn('[WalletManager] Balance refresh after payment failed:', e);
    }
  }
  return result;
}

/**
 * Check if any wallet is ready to use
 */
export function isWalletReady(): boolean {
  const wallet = getActiveWallet();
  if (!wallet) return walletAvailability() === 'ready';

  switch (wallet.kind) {
    case 3:
      return isNwcConnected();
    case 4:
      return get(sparkInitialized);
    default:
      return false;
  }
}

/**
 * Get Lightning address for receiving (if available)
 */
export async function getLightningAddress(): Promise<string | null> {
  const wallet = getActiveWallet();
  if (!wallet) return null;

  switch (wallet.kind) {
    case 4: // Spark has registered Lightning address
      return get(sparkLightningAddress);
    default:
      // NWC and WebLN don't typically provide Lightning addresses
      return null;
  }
}

/**
 * Create a Lightning invoice for receiving payments
 * @param amountSats Amount in satoshis
 * @param description Optional description for the invoice
 * @returns Invoice string and optional payment hash
 */
export async function createInvoice(
  amountSats: number,
  description?: string
): Promise<{ invoice: string; paymentHash?: string }> {
  const wallet = getActiveWallet();

  if (!wallet && get(payer) === 'webln' && amountSats > 0) {
    return { invoice: await makeWeblnInvoice(amountSats, description) };
  }
  if (!wallet) {
    throw new Error('No wallet connected');
  }

  if (amountSats <= 0) {
    throw new Error('Amount must be greater than 0');
  }

  try {
    walletLoading.set(true);

    // Ensure the wallet is connected before trying to create invoice
    const connected = await ensureWalletConnected(wallet);
    if (!connected) {
      throw new Error('Wallet not connected. Please try again.');
    }

    switch (wallet.kind) {
      case 3: // NWC
        const nwcResult = await createNwcInvoice(amountSats, description);
        return {
          invoice: nwcResult.invoice,
          paymentHash: nwcResult.paymentHash
        };

      case 4: // Spark
        // Ensure Spark is initialized before trying to create invoice
        if (!get(sparkInitialized)) {
          throw new Error('Spark wallet is not initialized. Please wait for it to connect.');
        }
        try {
          const sparkResult = await receiveSparkPayment(amountSats, description);
          return {
            invoice: sparkResult.invoice,
            paymentHash: sparkResult.paymentHash
          };
        } catch (sparkError) {
          console.error('[WalletManager] Spark receivePayment error:', sparkError);
          throw new Error(
            sparkError instanceof Error ? sparkError.message : 'Failed to create Spark invoice'
          );
        }

      default:
        throw new Error('This wallet type does not support invoice generation');
    }
  } catch (e) {
    const error = e instanceof Error ? e.message : 'Failed to create invoice';
    console.error('[WalletManager] Failed to create invoice:', e);
    throw new Error(error);
  } finally {
    walletLoading.set(false);
  }
}

/**
 * Lookup invoice status by payment hash
 * @param paymentHash The payment hash of the invoice to lookup
 * @returns Whether the invoice was paid
 */
export async function lookupInvoice(
  paymentHash: string
): Promise<{ paid: boolean; preimage?: string }> {
  const wallet = getActiveWallet();

  if (!wallet) {
    throw new Error('No wallet connected');
  }

  try {
    // Ensure the wallet is connected before trying to lookup
    const connected = await ensureWalletConnected(wallet);
    if (!connected) {
      return { paid: false };
    }

    switch (wallet.kind) {
      case 3: // NWC
        return await lookupNwcInvoice(paymentHash);

      case 4: // Spark
        // Spark doesn't have a direct lookup - we rely on events
        // For now, return not paid and let events handle it
        return { paid: false };

      default:
        throw new Error('This wallet type does not support invoice lookup');
    }
  } catch (e) {
    console.error('[WalletManager] Failed to lookup invoice:', e);
    // Don't throw - just return not paid
    return { paid: false };
  }
}

/**
 * Unified transaction type
 */
export interface Transaction {
  id: string;
  txid?: string; // On-chain transaction id when available
  isOnchain?: boolean; // True when payment is on-chain (even if txid is unavailable)
  type: 'incoming' | 'outgoing';
  amount: number; // in sats, unless asset is present
  asset?: {
    ticker: string;
    amount: string; // base units; preserve precision beyond JavaScript's safe integer range
    decimals: number;
  };
  /** Spark: it was converted on the way, or was only a conversion. */
  conversion?: SparkConversion;
  via?: 'lightning' | 'spark' | 'token'; // Spark: how it traveled
  paymentHash?: string; // Spark, whose `id` is its own
  description?: string;
  comment?: string; // Zap comment from kind 9734 content field
  timestamp: number; // unix timestamp
  fees?: number; // in sats
  status?: 'pending' | 'completed' | 'failed';
  pubkey?: string; // Nostr pubkey for zap sender/recipient. Not proven: see `signed`
  signed?: SignedWords; // What the sender's signature proves they wrote
  walletId?: number; // ID of wallet this transaction belongs to
  sdkPaymentId?: string; // Spark: the SDK payment this local pending row stands for
  zap?: { request: string; post?: string; anonymous?: boolean }; // Read from a public zap receipt: `id` is the receipt's
  unsettled?: boolean; // Nobody knows yet what happened to it: the row stays until that's clear
}

/**
 * Store for pending transactions (shown while payment is in progress)
 * Uses localStorage to sync across browser tabs and page navigations
 */
const PENDING_TX_KEY = 'zapcooking_pending_transactions';

// How long completed pending transactions live in localStorage before we
// drop them on initial load. They serve as the bridge that carries the
// recipient pubkey + zap comment onto the SDK history row (via the
// matching pass in WalletPanel.loadTransactionHistory). 5 minutes was
// too short — if the SDK history hadn't picked up the payment yet, or
// the user closed the wallet panel right after sending and came back
// later, the pending tx was dropped before its metadata was migrated
// onto the real SDK row. The row then renders as a generic "Sent" with
// no recipient. 30 minutes gives the migration plenty of time to run on
// the next wallet-panel open. Once migrated, metadata is persisted under
// the SDK txid (zapcooking_tx_metadata) and survives indefinitely.
const PENDING_TX_TTL_SECS = 30 * 60;

function loadPendingFromStorage(): Transaction[] {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return [];
  try {
    const stored = localStorage.getItem(PENDING_TX_KEY);
    if (stored) {
      const txs = JSON.parse(stored) as Transaction[];
      const cutoff = Math.floor(Date.now() / 1000) - PENDING_TX_TTL_SECS;
      return txs.filter((tx) => tx.unsettled || tx.timestamp > cutoff);
    }
  } catch (e) {
    console.error('[WalletManager] Failed to load pending transactions:', e);
  }
  return [];
}

function savePendingToStorage(txs: Transaction[]): void {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(PENDING_TX_KEY, JSON.stringify(txs));
  } catch (e) {
    console.error('[WalletManager] Failed to save pending transactions:', e);
  }
}

// Initialize empty, will load from storage on client
export const pendingTransactions = writable<Transaction[]>([]);

// Track if we've initialized from storage
let pendingTxInitialized = false;

// Initialize from localStorage on client side
function initPendingTransactions(): void {
  if (pendingTxInitialized) return;
  if (typeof window === 'undefined') return;

  pendingTxInitialized = true;
  const stored = loadPendingFromStorage();
  if (stored.length > 0) {
    pendingTransactions.set(stored);
  }
}

// Call init immediately if we're in browser
if (typeof window !== 'undefined') {
  initPendingTransactions();
}

// Sync to localStorage when pending transactions change
pendingTransactions.subscribe((txs) => {
  if (pendingTxInitialized) {
    savePendingToStorage(txs);
  }
});

// Listen for storage events from other tabs
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === PENDING_TX_KEY) {
      const newTxs = event.newValue ? JSON.parse(event.newValue) : [];
      pendingTransactions.set(newTxs);
    }
  });
}

// Export init function so components can ensure it's called
export function ensurePendingTransactionsLoaded(): void {
  initPendingTransactions();
}

/**
 * Store to signal that transaction history needs refresh
 * Wallet page can subscribe to this and refresh when it changes
 */
export const transactionsNeedRefresh = writable<number>(0);

/**
 * Signal that transactions should be refreshed (call after payment completes)
 */
export function signalTransactionsRefresh(): void {
  transactionsNeedRefresh.update((n) => n + 1);
  // Also trigger via localStorage for cross-tab sync
  if (typeof window !== 'undefined') {
    localStorage.setItem('zapcooking_tx_refresh', String(Date.now()));
  }
}

export function addPendingTransaction(tx: Omit<Transaction, 'status'>): string {
  const pendingTx: Transaction = { ...tx, status: 'pending' };
  pendingTransactions.update((txs) => [pendingTx, ...txs]);
  return tx.id;
}

export function removePendingTransaction(id: string): void {
  pendingTransactions.update((txs) => txs.filter((tx) => tx.id !== id));
}

export function updatePendingTransactionStatus(
  id: string,
  status: 'pending' | 'completed' | 'failed'
): void {
  pendingTransactions.update((txs) => txs.map((tx) => (tx.id === id ? { ...tx, status } : tx)));
}

export function updatePendingTransaction(
  id: string,
  updates: Partial<Omit<Transaction, 'id'>>
): void {
  pendingTransactions.update((txs) => txs.map((tx) => (tx.id === id ? { ...tx, ...updates } : tx)));
}

/** The SDK payment id inside a Breez send result (`{ payment }` or the payment). */
export function sparkPaymentIdOf(result: unknown): string | undefined {
  const r = result as { payment?: { id?: unknown }; id?: unknown } | null | undefined;
  const id = r && typeof r === 'object' ? (r.payment?.id ?? r.id) : undefined;
  return typeof id === 'string' && id ? id : undefined;
}

/**
 * Settle local pending rows whose SDK payment has finished: a completed
 * payment marks its row completed (the history pass then migrates its
 * description onto the SDK row), a failed one removes it.
 */
export function settleSparkPendingRows(payments: Array<{ id?: string; status?: string }>): void {
  const byId = new Map(payments.filter((p) => p?.id).map((p) => [p.id as string, p.status]));
  if (byId.size === 0) return;
  pendingTransactions.update((txs) => {
    let changed = false;
    const next = txs.flatMap((tx) => {
      if (tx.status !== 'pending' || !tx.sdkPaymentId || !byId.has(tx.sdkPaymentId)) return [tx];
      const status = byId.get(tx.sdkPaymentId);
      if (status === 'failed') {
        changed = true;
        return [];
      }
      if (status === 'completed') {
        changed = true;
        return [{ ...tx, status: 'completed' as const }];
      }
      return [tx];
    });
    return changed ? next : txs;
  });
}

// recentSparkPayments collects every paymentSucceeded the SDK reports, so a
// Lightning-address payment that settles after its send call returned still
// clears its row, even with the wallet panel closed.
function succeededPayments(payments: any[] | null | undefined) {
  return (payments || []).map((p: any) => ({ id: p?.id, status: p?.status ?? 'completed' }));
}
recentSparkPayments.subscribe((payments) => {
  settleSparkPendingRows(succeededPayments(payments));
});

/**
 * Match local pending rows against the wallet's real history.
 *
 * - Tied to an SDK payment (`sdkPaymentId`): matched by that id, whatever
 *   the row's status. A failed payment drops the row; otherwise the row's
 *   description moves onto the SDK row and the local row goes.
 * - Completed rows with no id: matched by amount within the window, as before.
 * - Anything left unmatched expires after `windowSecs`, unless it's unsettled.
 *
 * Pure: returns what to migrate and what to remove; the caller applies it.
 */
export function reconcilePendingWithHistory(
  pending: Transaction[],
  history: Transaction[],
  nowSecs: number,
  windowSecs: number
): { migrate: Array<{ pending: Transaction; realIndex: number }>; remove: string[] } {
  const migrate: Array<{ pending: Transaction; realIndex: number }> = [];
  const remove: string[] = [];
  for (const p of pending) {
    if (p.sdkPaymentId) {
      const realIndex = history.findIndex((tx) => tx.id === p.sdkPaymentId);
      if (realIndex >= 0) {
        if (history[realIndex].status !== 'failed') migrate.push({ pending: p, realIndex });
        remove.push(p.id);
        continue;
      }
    } else if (p.status === 'completed') {
      const realIndex = history.findIndex(
        (tx) =>
          tx.amount === p.amount &&
          tx.type === 'outgoing' &&
          Math.abs(tx.timestamp - p.timestamp) < windowSecs
      );
      if (realIndex >= 0) {
        migrate.push({ pending: p, realIndex });
        remove.push(p.id);
        continue;
      }
    }
    if (!p.unsettled && nowSecs - p.timestamp > windowSecs) remove.push(p.id);
  }
  return { migrate, remove };
}

/**
 * Clear all pending transactions
 */
export function clearPendingTransactions(): void {
  pendingTransactions.set([]);
}
// They belong to the account, so they go with its data, also from memory.
onAccountDataReset(clearPendingTransactions);

/**
 * Map a Spark payment object to our Transaction type
 */
export function mapSparkPayment(p: any): Transaction {
  const paymentType = p.paymentType || p.payment_type || p.type || '';
  const isIncoming =
    paymentType === 'received' ||
    paymentType === 'RECEIVED' ||
    paymentType === 'receive' ||
    paymentType === 'incoming';
  // A conversion destined for bitcoin is a sats row: "Converted from USDB"
  // shows the sats the conversion produced (off the bitcoin leg), not the
  // USDB that was spent. Denominating both legs in the token made a
  // USD-mode round-trip read as two identical "$12.61 USDB" credits.
  const toBitcoin = conversionDestinedForBitcoin(p);
  let asset = toBitcoin ? undefined : extractSparkPaymentAsset(p);
  const conversion = extractSparkConversion(p, isIncoming);
  const amountSat = extractSparkPaymentSats(p, !!asset || toBitcoin);
  let amount = Number(amountSat);
  // Until it's converted, or if it couldn't be, what they have is what went in.
  if (conversion?.from && conversion.status !== 'completed' && (isIncoming || conversion.own)) {
    const sats = conversion.from.ticker === 'BTC';
    asset = sats ? undefined : conversion.from;
    if (sats) amount = Number(conversion.from.amount);
  }
  let timestamp = p.createdAt || p.created_at || p.timestamp || p.time || 0;
  if (timestamp > 4102444800) timestamp = Math.floor(timestamp / 1000);
  const feesMsat = p.feesMsat || p.fees_msat || p.feesMSat || 0;
  const feesSat =
    p.feesSat ||
    p.fees_sat ||
    p.fees ||
    (feesMsat ? Math.floor(Number(feesMsat) / 1000) : undefined);
  const rawStatus = p.status || 'completed';
  let status: 'pending' | 'completed' | 'failed' =
    rawStatus === 'pending' ? 'pending' : rawStatus === 'failed' ? 'failed' : 'completed';

  const txid =
    p.txid ||
    p.txId ||
    p.tx_id ||
    p.txHash ||
    p.tx_hash ||
    p.transactionId ||
    p.transaction_id ||
    p.onchainTxid ||
    p.onchain_txid ||
    p.onchain?.txid ||
    p.onchain?.txId ||
    // Breez SDK: deposit/withdraw payment details carry txId here
    (p.details?.type === 'deposit' || p.details?.type === 'withdraw'
      ? p.details?.txId
      : undefined) ||
    p.paymentMethod?.txid ||
    p.paymentMethod?.txId ||
    p.paymentMethod?.transactionId ||
    p.paymentMethod?.transaction_id ||
    p.paymentMethod?.txHash ||
    p.paymentMethod?.tx_hash;

  const isOnchain =
    !!txid ||
    // Breez SDK PaymentMethod enum: "deposit" = on-chain receive, "withdraw" = on-chain send
    p.method === 'deposit' ||
    p.method === 'withdraw' ||
    p.details?.type === 'deposit' ||
    p.details?.type === 'withdraw' ||
    p.paymentMethod?.type === 'bitcoinAddress' ||
    p.payment_method?.type === 'bitcoinAddress' ||
    !!p.onchain ||
    !!p.onchainTxid ||
    !!p.onchain_txid ||
    String(paymentType).toLowerCase().includes('onchain');

  // Breez Spark unreliably reports on-chain SEND confirmation — outgoing
  // on-chain payments can stay "pending" indefinitely even after the tx
  // has confirmed on-chain. Disregard Spark's status for these and treat
  // them as completed (the send is already broadcast and irreversible;
  // the mempool link lets the user verify). This matches the mobile app's
  // decision to ignore Spark's on-chain confirmation state. Incoming
  // on-chain deposits still need claiming, so they're left as-is.
  if (status === 'pending' && isOnchain && !isIncoming) {
    status = 'completed';
  }

  if (!txid && isOnchain) {
    const paymentId = p.id || p.paymentHash || p.payment_hash || '';
    try {
      console.warn(
        '[WalletManager] Spark on-chain payment missing txid:',
        JSON.stringify(
          { id: paymentId, payment: p },
          (key, value) => (typeof value === 'bigint' ? value.toString() : value),
          2
        )
      );
    } catch (e) {
      console.warn('[WalletManager] Spark on-chain payment missing txid:', paymentId, p);
    }
  }

  // Extract NIP-57 zap data from LnurlReceiveMetadata or LnurlPayInfo
  let comment: string | undefined;
  let pubkey: string | undefined;
  let signed: SignedWords | undefined;
  const details = p.details;

  if (details) {
    // Incoming zaps: check lnurlReceiveMetadata for zap request data
    if (details.lnurlReceiveMetadata) {
      const meta = details.lnurlReceiveMetadata;
      if (meta.senderComment) {
        comment = meta.senderComment;
      }
      if (meta.nostrZapRequest) {
        try {
          const zapReq = JSON.parse(meta.nostrZapRequest);
          signed = signedWords(zapReq);
          if (signed) pubkey = signed.by;
          if (!comment && signed?.said) comment = signed.said;
        } catch {
          // Invalid zap request JSON
        }
      }
    }
    // Outgoing zaps: check lnurlPayInfo for comment
    if (details.lnurlPayInfo?.comment && !comment) {
      comment = details.lnurlPayInfo.comment;
    }
    // Get description from lightning invoice details
    if (details.description && !comment) {
      comment = details.description;
    }
  }

  return {
    id: p.id || p.paymentHash || p.payment_hash || txid || String(Math.random()),
    txid,
    isOnchain: isOnchain || undefined,
    type: isIncoming ? 'incoming' : ('outgoing' as 'incoming' | 'outgoing'),
    amount,
    asset,
    conversion,
    via: isTokenPayment(p) ? 'token' : p.method === 'spark' ? 'spark' : 'lightning',
    paymentHash: p.details?.htlcDetails?.paymentHash || p.paymentHash || p.payment_hash,
    description: p.description || p.memo || p.bolt11?.substring(0, 20),
    comment,
    timestamp: timestamp || Math.floor(Date.now() / 1000),
    fees: asset || conversion ? undefined : feesSat,
    status,
    pubkey,
    signed
  };
}

/**
 * Get the timestamp from a payment object
 */
function getPaymentTimestamp(p: any): number {
  let ts = p.createdAt || p.created_at || p.timestamp || p.time || 0;
  // Convert milliseconds to seconds if needed
  if (ts > 4102444800) ts = Math.floor(ts / 1000);
  return ts;
}

/**
 * Get payment history from the active wallet
 * @param options.limit Maximum number of transactions to return (default: 30)
 * @param options.offset Pagination offset (for NWC)
 * @param options.toTimestamp For Spark: fetch payments older than this timestamp (cursor-based pagination)
 * @param options.existingIds Set of existing transaction IDs for deduplication
 */
export async function getPaymentHistory(
  options: {
    limit?: number;
    offset?: number;
    toTimestamp?: number;
    existingIds?: Set<string>;
  } = {}
): Promise<{
  transactions: Transaction[];
  hasMore: boolean;
  oldestTimestamp?: number;
}> {
  const wallet = getActiveWallet();

  if (!wallet) {
    return { transactions: [], hasMore: false };
  }

  // Ensure the wallet is connected before trying to get history
  const connected = await ensureWalletConnected(wallet);
  if (!connected) {
    console.warn('[WalletManager] Wallet not connected, cannot get payment history');
    return { transactions: [], hasMore: false };
  }

  const limit = options.limit || 30;
  const offset = options.offset || 0;
  const existingIds = options.existingIds || new Set<string>();

  try {
    switch (wallet.kind) {
      case 3: // NWC - uses offset-based pagination
        const nwcResult = await listNwcTransactions({ limit, offset });
        const nwcTransactions = nwcResult.transactions.map((tx) => ({
          id: tx.payment_hash,
          type: tx.type,
          amount: Math.floor(tx.amount / 1000), // Convert msats to sats
          description: tx.description,
          timestamp: tx.settled_at || tx.created_at,
          fees: tx.fees_paid ? Math.floor(tx.fees_paid / 1000) : undefined
        }));
        // Find oldest timestamp for potential future cursor-based pagination
        const nwcOldest =
          nwcTransactions.length > 0
            ? Math.min(...nwcTransactions.map((tx) => tx.timestamp))
            : undefined;
        return {
          transactions: nwcTransactions,
          hasMore: nwcResult.hasMore,
          oldestTimestamp: nwcOldest
        };

      case 4: // Spark - uses cursor-based pagination with toTimestamp
        // Fetch from SDK with optional toTimestamp for pagination
        const sparkResult = await listSparkPayments(limit, options.toTimestamp);
        const recentFromEvents = get(recentSparkPayments);
        if (!sparkPaymentDebugLogged) {
          sparkPaymentDebugLogged = true;
          try {
            const sample = sparkResult.payments?.[0];
            console.warn(
              '[WalletManager] Spark listPayments sample:',
              JSON.stringify(
                {
                  count: sparkResult.payments?.length || 0,
                  hasRecentEvents: recentFromEvents.length,
                  sample
                },
                (key, value) => (typeof value === 'bigint' ? value.toString() : value),
                2
              )
            );
          } catch (e) {
            console.warn(
              '[WalletManager] Spark listPayments sample (raw):',
              sparkResult.payments?.[0]
            );
          }
        }

        // On initial load (no toTimestamp), merge with recent events
        // On pagination (has toTimestamp), only use SDK results
        let paymentsToProcess: any[];
        if (options.toTimestamp === undefined) {
          // Initial load: merge SDK results with recent event payments
          const seenIds = new Set<string>();
          paymentsToProcess = [];

          // Add recent event payments first (they're more up-to-date)
          for (const p of recentFromEvents) {
            const id = p.id || p.paymentHash || p.payment_hash;
            if (id && !seenIds.has(id)) {
              seenIds.add(id);
              paymentsToProcess.push(p);
            }
          }
          // Add SDK payments (deduplicated)
          for (const p of sparkResult.payments) {
            const id = p.id || p.paymentHash || p.payment_hash;
            if (id && !seenIds.has(id)) {
              seenIds.add(id);
              paymentsToProcess.push(p);
            }
          }

          // Sort by timestamp descending (newest first)
          paymentsToProcess.sort((a, b) => getPaymentTimestamp(b) - getPaymentTimestamp(a));

          // Limit to requested page size
          paymentsToProcess = paymentsToProcess.slice(0, limit);
        } else {
          // Pagination: only use SDK results, filter out any already-seen IDs
          paymentsToProcess = sparkResult.payments.filter((p) => {
            const id = p.id || p.paymentHash || p.payment_hash;
            return !existingIds.has(id);
          });
        }

        // Map to Transaction type
        const sparkTransactions = paymentsToProcess.map(mapSparkPayment);

        // Find oldest timestamp for next pagination cursor
        const oldestTimestamp =
          sparkTransactions.length > 0
            ? Math.min(...sparkTransactions.map((tx) => tx.timestamp))
            : undefined;

        return {
          transactions: sparkTransactions,
          hasMore: sparkResult.hasMore,
          oldestTimestamp
        };

      default:
        // WebLN doesn't support transaction history
        return { transactions: [], hasMore: false };
    }
  } catch (e) {
    console.error('[WalletManager] Failed to get payment history:', e);
    return { transactions: [], hasMore: false };
  }
}

let isInitialized = false;
let initializationPromise: Promise<void> | null = null;
let sparkPaymentDebugLogged = false;

export interface InitializeWalletOptions {
  /**
   * Skip eagerly downloading/initializing the Breez Spark WASM (~5 MB gz)
   * on passive page boot. Cached balance stays visible via localStorage;
   * Spark connects in the background once the page has loaded (see
   * sparkBackgroundStart), or on demand when the user opens the wallet modal,
   * refreshes balance, or initiates a zap/payment.
   */
  deferSpark?: boolean;
}

/**
 * Connect the active wallet and refresh its balance. Safe to re-run —
 * ensureWalletConnected-style checks inside each branch (or
 * sparkInitialized) prevent duplicate connections.
 */
async function restoreActiveWallet(options: InitializeWalletOptions = {}): Promise<void> {
  const active = get(wallets).find((w) => w.active);
  if (!active) return;

  try {
    switch (active.kind) {
      case 3:
        if (active.data && isNwcConnectedTo(active.data)) break;
        await connectNwc(active.data);
        break;
      case 4:
        if (options.deferSpark) return;
        if (get(sparkInitialized)) break;
        const apiKey = import.meta.env.VITE_BREEZ_API_KEY;
        const pubkey = get(userPublickey);
        if (apiKey && pubkey) await connectSparkWallet(pubkey, apiKey);
        break;
    }
    await refreshBalance();
  } catch (e) {
    console.warn('[WalletManager] Failed to restore wallet:', e);
  }
}

// Encrypted NWC wallets may decrypt after init (vault unlock, NIP-07
// extension ready late) — restore connectivity as soon as they appear.
if (typeof window !== 'undefined') {
  // Or one here starts to pay because the browser wallet is gone.
  for (const change of [walletsDecrypted, payerFellBack]) {
    change.subscribe(() => {
      if (isInitialized) {
        void restoreActiveWallet({ deferSpark: true });
      }
    });
  }
}

/** The active wallet is a Spark one that isn't connected: put off, or failed. */
function sparkNotConnected(): boolean {
  return getActiveWallet()?.kind === 4 && !get(sparkInitialized);
}

/** Show the connected Spark wallet's balance. Never blanks the one on screen. */
async function showSparkBalance(): Promise<void> {
  const wallet = getActiveWallet();
  if (wallet?.kind !== 4) return;
  const balance = await refreshSparkBalance();
  // Logged out or switched wallets while waiting.
  if (balance === null || getActiveWallet()?.id !== wallet.id) return;
  walletBalance.set(Number(balance));
  walletLastSync.set(Date.now());
}

let followingSparkBalance = false;

/** Keep the balance on screen right after a sync or a payment. */
function followSparkBalance(): void {
  if (followingSparkBalance) return;
  followingSparkBalance = true;
  onSparkEvent((event) => {
    if (event?.type === 'synced' || event?.type === 'paymentSucceeded') void showSparkBalance();
  });
}

/**
 * Connect the active Spark wallet without the user asking. Shares the
 * connection opening the wallet or paying uses. If it can't connect, nothing
 * on screen changes: no error, no loading state, and the saved balance stays.
 */
export async function startSparkQuietly(): Promise<void> {
  const apiKey = import.meta.env.VITE_BREEZ_API_KEY;
  const pubkey = get(userPublickey);
  if (getActiveWallet()?.kind !== 4 || !apiKey || !pubkey || !hasStoredMnemonic(pubkey)) return;

  followSparkBalance();
  try {
    if (!get(sparkInitialized) && !(await connectSparkWallet(pubkey, apiKey))) return;
    // Until the first sync the SDK's balance can be older than the saved one
    // (or 0, if the browser cleared its storage). The sync event shows it then.
    if (get(walletBalance) === null || !get(sparkSyncing)) await showSparkBalance();
  } catch (e) {
    console.debug('[WalletManager] Background Spark start stopped:', e);
  }
}

export async function initializeWalletManager(
  options: InitializeWalletOptions = {}
): Promise<void> {
  const deferSpark = options.deferSpark ?? false;
  startPayer();
  if (isInitialized) {
    // Spark was put off or couldn't connect, and the caller needs it now
    // (e.g. user opened WalletModal).
    if (!deferSpark && sparkNotConnected()) {
      await restoreActiveWallet({ deferSpark: false });
    }
    return;
  }
  if (initializationPromise) {
    await initializationPromise;
    // Startup put Spark off, but this caller needs it now.
    if (!deferSpark && sparkNotConnected()) {
      await restoreActiveWallet({ deferSpark: false });
    }
    return;
  }

  initializationPromise = (async () => {
    await ndkReady;
    await restoreActiveWallet({ deferSpark });
    isInitialized = true;
  })();

  try {
    await initializationPromise;
  } finally {
    initializationPromise = null;
  }
}

// Re-export stores for convenience
export {
  wallets,
  activeWallet,
  walletBalance,
  walletConnected,
  walletLoading,
  walletLastSync
} from './walletStore';
export { isWeblnAvailable } from './webln';
export { isValidNwcUrl } from './nwc';
