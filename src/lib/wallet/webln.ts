/**
 * The browser wallet: whatever a Lightning extension puts in window.webln.
 *
 * Sidecar and Coaster are used without being asked for. Their `enable()` answers
 * without a popup, and says no when the account has no wallet. Any other extension
 * (Alby and so on) may prompt, so it has to be connected by hand once, and isn't
 * touched on load: only when it's needed.
 *
 * Which wallet pays, when there are several, is decided in ./payer.
 */

import { browser } from '$app/environment';
import { writable, get } from 'svelte/store';
import { userPublickey } from '$lib/nostr';
import { invoiceFor } from '$lib/invoiceAmount';

const WEBLN_CONNECTED_KEY = 'zapcooking_webln_connected';
const WEBLN_WALLET_NAME_KEY = 'zapcooking_webln_wallet_name';
/** They said no to sharing the balance: not asked again until they press for it. */
const BALANCE_DECLINED_KEY = 'zapcooking_webln_balance_declined';
/** Shared in this tab already, so reading it again asks nothing. */
const BALANCE_SHARED_KEY = 'zapcooking_webln_balance_shared';

/** Longer than the three minutes Sidecar and Coaster allow themselves to answer. */
export const WEBLN_PAYMENT_MS = 200_000;
/** Time to approve the connection. Nothing has been paid by then. */
const ENABLE_MS = 120_000;

interface WebLNProvider {
  enable(): Promise<{ enabled?: boolean } | void>;
  /** `lud16` isn't in WebLN: the wallet's Lightning address, where the extension shares it. */
  getInfo(): Promise<{ node?: { alias?: string; pubkey?: string }; lud16?: string }>;
  sendPayment(paymentRequest: string): Promise<{ preimage: string }>;
  makeInvoice?(args: { amount: number; defaultMemo?: string }): Promise<{ paymentRequest: string }>;
  getBalance?(): Promise<{ balance?: number; currency?: string } | void>;
  isSidecar?: boolean;
  isCoaster?: boolean;
}

declare global {
  interface Window {
    webln?: WebLNProvider;
  }
}

// --- Stores ---

/** A browser wallet can be paid with: found by itself, or connected by hand. */
export const weblnConnected = writable<boolean>(false);
export const weblnWalletName = writable<string>('');
/** In sats. Null when it isn't known, or wasn't shared. */
export const weblnBalance = writable<number | null>(null);
/** Its Lightning address. Null when the extension doesn't share one. */
export const weblnAddress = writable<string | null>(null);
export const weblnBalanceLoading = writable<boolean>(false);
/** Not known yet if there is one. */
export const weblnChecking = writable<boolean>(true);

/** The provider that said yes to `enable()`. */
let enabled: WebLNProvider | null = null;

function stored(area: 'localStorage' | 'sessionStorage', key: string): string | null {
  try {
    return browser ? window[area].getItem(key) : null;
  } catch {
    return null;
  }
}
function store(area: 'localStorage' | 'sessionStorage', key: string, value: string | null): void {
  try {
    if (!browser) return;
    if (value === null) window[area].removeItem(key);
    else window[area].setItem(key, value);
  } catch {
    // Storage blocked: only remembered for this page.
  }
}

const provider = (): WebLNProvider | undefined => (browser ? window.webln : undefined);

/** Sidecar or Coaster, when that's the browser wallet. */
export function knownExtension(): 'Sidecar' | 'Coaster' | null {
  const webln = provider();
  return webln?.isSidecar ? 'Sidecar' : webln?.isCoaster ? 'Coaster' : null;
}

export function isWeblnAvailable(): boolean {
  return !!provider();
}

const connectedByHand = () => stored('localStorage', WEBLN_CONNECTED_KEY) === 'true';

/** It may pay for this person: it's here, and either known or connected by hand. */
export function canUseWebln(): boolean {
  return isWeblnAvailable() && (connectedByHand() || (!!knownExtension() && !!get(userPublickey)));
}

function show(name: string | null): void {
  weblnWalletName.set(name ?? '');
  weblnConnected.set(name !== null);
  if (name === null) {
    weblnBalance.set(null);
    weblnAddress.set(null);
  }
}

/** Connected and able to pay without asking again. */
export function isWeblnConnected(): boolean {
  return enabled !== null && enabled === provider();
}

/** Connect to it. Throws when there is none, or it says no. */
export async function connectWebln(): Promise<void> {
  const webln = provider();
  if (!webln) throw new Error('No browser wallet found.');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const answer = await Promise.race([
    webln.enable(),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Your browser wallet didn't answer.")), ENABLE_MS);
    })
  ]).finally(() => clearTimeout(timer));
  if (answer && answer.enabled === false) {
    throw new Error(`${knownExtension() ?? 'Your browser wallet'} has no wallet to pay with.`);
  }
  enabled = webln;
}

export function disconnectWebln(): void {
  enabled = null;
}

let checks = 0;
/** See what's there. Asks only Sidecar and Coaster, which answer without a popup. */
export async function checkWebln(): Promise<void> {
  const check = ++checks;
  const pubkey = get(userPublickey);
  const known = knownExtension();
  if (!canUseWebln()) {
    enabled = null;
    show(null);
    weblnChecking.set(false);
    return;
  }
  if (!known) {
    show(stored('localStorage', WEBLN_WALLET_NAME_KEY) || 'Browser wallet');
    weblnChecking.set(false);
    return;
  }
  let name: string | null = null;
  try {
    await connectWebln();
    name = known;
  } catch {
    // No wallet in it, or this site is blocked there.
  }
  if (check !== checks || get(userPublickey) !== pubkey) return;
  if (name === null) enabled = null;
  show(name);
  weblnChecking.set(false);
}

let started = false;
/** Keep up with the extension: it may arrive late, or get a wallet while this is open. */
export function startWebln(): void {
  if (started || !browser) return;
  started = true;
  const check = () => void checkWebln();
  window.addEventListener('webln:ready', check);
  window.addEventListener('focus', check);
  let account = get(userPublickey);
  userPublickey.subscribe((pubkey) => {
    if (pubkey === account) return;
    account = pubkey;
    // Never the previous account's.
    enabled = null;
    asked = false;
    failed = false;
    reading = null;
    weblnBalanceLoading.set(false);
    weblnChecking.set(true);
    store('sessionStorage', BALANCE_SHARED_KEY, null);
    show(null);
    check();
  });
  check();
}

// --- Balance ---

/** Long enough to read and answer the extension's question. */
const BALANCE_MS = 120_000;
let asked = false;
/** The last read got no answer. */
let failed = false;
let reading: Promise<number | null> | null = null;

/**
 * Sidecar and Coaster ask before sharing the balance, and ask again, with a PIN, once they
 * have locked. The page can't tell that they have, so it's never read by itself:
 * - `open`: the wallet was opened. Asks once, and not after a no
 * - `press`: they pressed for it
 * - `watch`: an invoice is waiting to be paid. Sidecar and Coaster take a yes to the
 *   invoice as a yes to this too, so it asks nothing until they lock: the caller stops
 *   before that. Never after a no, or a read that failed
 *
 * Returns what was read just now, or null.
 */
export async function readWeblnBalance(
  why: 'open' | 'press' | 'watch'
): Promise<number | null> {
  const webln = provider();
  if (!webln?.getBalance || !get(weblnConnected)) return null;
  const shared = stored('sessionStorage', BALANCE_SHARED_KEY) === '1';
  if (!shared) {
    const declined = stored('localStorage', BALANCE_DECLINED_KEY) === '1';
    if (why === 'open' && (asked || declined)) return null;
    if (why === 'watch' && (!knownExtension() || declined)) return null;
  }
  if (why === 'watch' && failed) return null;
  if (reading) return reading;
  asked = true;
  failed = true; // until it's answered
  const pubkey = get(userPublickey);
  if (why !== 'watch') weblnBalanceLoading.set(true);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const mine = (async () => {
    try {
      if (!isWeblnConnected()) await connectWebln();
      const answer = await Promise.race([
        webln.getBalance!(),
        new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), BALANCE_MS)))
      ]);
      const sats = answer?.balance;
      if (get(userPublickey) !== pubkey || typeof sats !== 'number' || !Number.isFinite(sats)) return null;
      failed = false;
      weblnBalance.set(sats);
      store('sessionStorage', BALANCE_SHARED_KEY, '1');
      store('localStorage', BALANCE_DECLINED_KEY, null);
      if (why !== 'watch') void readAddress(webln, pubkey);
      return sats;
    } catch (e) {
      // Anything but a no (locked, slow) may work next time.
      const said = e instanceof Error ? e.message : String(e);
      if (get(userPublickey) === pubkey && /reject|denied|declin/i.test(said)) {
        store('localStorage', BALANCE_DECLINED_KEY, '1');
        store('sessionStorage', BALANCE_SHARED_KEY, null);
      }
      return null;
    } finally {
      clearTimeout(timer);
    }
  })();
  reading = mine;
  void mine.finally(() => {
    if (reading !== mine) return;
    reading = null;
    weblnBalanceLoading.set(false);
  });
  return mine;
}

/** It paid, so what was read is no longer right. Shown again when they ask for it. */
export function forgetWeblnBalance(): void {
  weblnBalance.set(null);
}

/** Only after the balance was shared: Sidecar and Coaster take that yes for this too. */
async function readAddress(webln: WebLNProvider, pubkey: string): Promise<void> {
  if (!knownExtension()) return;
  const lud16 = (await webln.getInfo().catch(() => null))?.lud16;
  if (get(userPublickey) !== pubkey || webln !== provider() || !get(weblnConnected)) return;
  weblnAddress.set(typeof lud16 === 'string' && /^[^\s@]+@[^\s@]+$/.test(lud16) ? lud16 : null);
}

// --- Receiving ---

/** An invoice for exactly this much, made by the browser wallet. */
export async function makeWeblnInvoice(sats: number, memo = ''): Promise<string> {
  if (!isWeblnConnected()) await connectWebln();
  const webln = provider();
  if (!webln?.makeInvoice) throw new Error("This browser wallet can't make invoices.");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const made = await Promise.race([
    webln.makeInvoice({ amount: sats, defaultMemo: memo }),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Your browser wallet didn't answer.")), ENABLE_MS);
    })
  ]).finally(() => clearTimeout(timer));
  return invoiceFor(sats * 1000, made?.paymentRequest);
}

// --- Paying ---

/** After these the payment may still go through. Anything else means nothing was sent. */
const MAY_HAVE_PAID =
  /timed? ?out|respond in time|lost the connection|could not read wallet response|connection was closed|(port|channel) closed|status unknown|may (still )?have gone|whether it went|can't reach your wallet's relay|failed to fetch|load failed|network ?error|internal error|was updated|could not be delivered/i;

/** Throws an error that says "timeout" when the payment may still go through. */
export async function payWeblnInvoice(invoice: string): Promise<{ preimage: string }> {
  const webln = enabled;
  if (!webln || webln !== provider()) throw new Error('Browser wallet not connected');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      webln.sendPayment(invoice),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Payment timeout')), WEBLN_PAYMENT_MS);
      })
    ]);
    return { preimage: result?.preimage };
  } catch (e) {
    const said = e instanceof Error ? e.message : String(e);
    if (MAY_HAVE_PAID.test(said)) throw new Error('Payment timeout');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// --- Connecting by hand ---

export async function enableWebln(): Promise<{
  success: boolean;
  walletName: string;
  error?: string;
}> {
  try {
    await connectWebln();
    let walletName = knownExtension() ?? '';
    if (!walletName) {
      const info = await provider()?.getInfo().catch(() => null);
      walletName = info?.node?.alias || 'Browser wallet';
    }
    store('localStorage', WEBLN_CONNECTED_KEY, 'true');
    store('localStorage', WEBLN_WALLET_NAME_KEY, walletName);
    show(walletName);
    return { success: true, walletName };
  } catch (e) {
    const error = e instanceof Error ? e.message : "Couldn't connect your browser wallet";
    return { success: false, walletName: '', error };
  }
}

/** Forget one connected by hand. Sidecar and Coaster are managed in the extension. */
export function disableWebln(): void {
  store('localStorage', WEBLN_CONNECTED_KEY, null);
  store('localStorage', WEBLN_WALLET_NAME_KEY, null);
  store('sessionStorage', BALANCE_SHARED_KEY, null);
  enabled = null;
  show(null);
  if (knownExtension()) void checkWebln();
}
