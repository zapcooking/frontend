/**
 * Which wallet pays.
 *
 * Several can be connected at once: a Spark and an NWC wallet kept here, a browser
 * wallet, and one behind Bitcoin Connect. The person's own wallet here pays unless
 * they pick another, and that choice is remembered for the account in this browser.
 *
 * When something outside pays, no wallet here is active: `activeWallet` is null, as it
 * is for someone who only has an outside wallet. Everything that pays already knows
 * that case.
 */
import { derived, get, writable } from 'svelte/store';
import { browser } from '$app/environment';
import { userPublickey } from '$lib/nostr';
import {
  activeWallet,
  clearActiveWallet,
  hasUnopenedWallets,
  setActiveWallet,
  walletRestoring,
  wallets,
  walletsDecrypted,
  walletSetupCheckPending
} from './walletStore';
import { canUseWebln, knownExtension, startWebln, weblnChecking, weblnConnected } from './webln';
import { bitcoinConnectEnabled } from './bitcoinConnect';

export type OutsideWallet = 'webln' | 'bitcoin-connect';
export type Payer = 'spark' | 'nwc' | OutsideWallet;

interface Pick {
  kind: OutsideWallet;
  /** The wallet here that paid before, to go back to. */
  before?: number;
}

const key = (pubkey: string) => `zapcooking_pays_with_${pubkey}`;

function load(pubkey: string): Pick | null {
  if (!browser || !pubkey) return null;
  try {
    const saved = JSON.parse(localStorage.getItem(key(pubkey)) ?? 'null') as Pick | null;
    return saved?.kind === 'webln' || saved?.kind === 'bitcoin-connect' ? saved : null;
  } catch {
    return null;
  }
}

const picked = writable<Pick | null>(null);
userPublickey.subscribe((pubkey) => picked.set(load(pubkey)));

function remember(pick: Pick | null): void {
  picked.set(pick);
  const pubkey = get(userPublickey);
  if (!browser || !pubkey) return;
  try {
    if (pick) localStorage.setItem(key(pubkey), JSON.stringify(pick));
    else localStorage.removeItem(key(pubkey));
  } catch {
    // Storage blocked: remembered until the page closes.
  }
}

/** Their own wallet is on its way: waiting for the signer, or being restored. */
const ownOnItsWay = derived(
  [hasUnopenedWallets, walletRestoring, walletSetupCheckPending],
  (waiting) => waiting.some(Boolean)
);

/** Null when nothing can pay by itself, or it isn't known yet: another wallet never steps in. */
export const payer = derived(
  [activeWallet, picked, weblnConnected, bitcoinConnectEnabled, weblnChecking, ownOnItsWay],
  ([$active, $picked, $webln, $bitcoinConnect, $checking, $own]): Payer | null => {
    if ($active) return $active.kind === 4 ? 'spark' : 'nwc';
    if ($picked?.kind === 'webln') {
      if ($webln) return 'webln';
      if ($checking) return null;
    }
    if ($picked?.kind === 'bitcoin-connect' && $bitcoinConnect) return 'bitcoin-connect';
    if ($own) return null;
    return $bitcoinConnect ? 'bitcoin-connect' : $webln ? 'webln' : null;
  }
);

/** Said before a payment that another wallet makes, because the one they picked isn't there. */
export function standInNotice(): string | null {
  const pick = get(picked);
  const pays = get(payer);
  if (!pick || !pays || pays === pick.kind) return null;
  const browserWallet = knownExtension() ?? 'your browser wallet';
  const name = (kind: Payer) =>
    kind === 'spark'
      ? 'your Spark wallet'
      : kind === 'nwc'
        ? (get(activeWallet)?.name ?? 'your NWC wallet')
        : kind === 'webln'
          ? browserWallet
          : 'Bitcoin Connect';
  const gone = name(pick.kind);
  return `${gone[0].toUpperCase()}${gone.slice(1)} isn't available, so ${name(pays)} is paying.`;
}

/** Pays from within the app, without the payment window. */
export const paysInApp = derived(payer, ($payer) => $payer !== null && $payer !== 'bitcoin-connect');

/** Pay with this wallet here from now on. */
export function payWithWallet(id: number): void {
  remember(null);
  setActiveWallet(id);
}

/** Pay with a wallet outside the app from now on. The ones here stay connected. */
export function payWithOutside(kind: OutsideWallet): void {
  remember({ kind, before: get(activeWallet)?.id ?? get(picked)?.before });
  clearActiveWallet();
}

const here = (kind: OutsideWallet) =>
  kind === 'webln'
    ? get(weblnConnected) || (get(weblnChecking) && canUseWebln())
    : get(bitcoinConnectEnabled);

/** A wallet was put back at sign-in: it doesn't take over from what they had picked. */
export function keepPick(restoredId: number): void {
  const pick = get(picked);
  if (!pick || !here(pick.kind)) return;
  remember({ ...pick, before: restoredId });
  clearActiveWallet();
}

/** Goes up when a wallet here took over by itself, so that it gets connected. */
export const payerFellBack = writable(0);

/**
 * The pick pays while it's there. When it isn't (the extension is gone, or has no wallet
 * now) a wallet here pays instead, until it's back.
 */
export function settlePayer(): void {
  if (!get(userPublickey)) return;
  const pick = get(picked);
  const active = get(activeWallet);
  if (pick && here(pick.kind)) {
    if (active) payWithOutside(pick.kind);
    return;
  }
  // One still encrypted may be the active one.
  if (active || get(hasUnopenedWallets)) return;
  const own = get(wallets);
  const next = own.find((w) => w.id === pick?.before) ?? own[0];
  if (next) {
    setActiveWallet(next.id);
    payerFellBack.update((n) => n + 1);
  }
}

/** Extensions are there within moments of the page loading. */
const SETTLE_MS = 3000;
let started = false;
export function startPayer(): void {
  if (started || !browser) return;
  started = true;
  startWebln();
  setTimeout(() => {
    // Each runs it once now, too.
    for (const change of [walletsDecrypted, weblnChecking, weblnConnected, userPublickey]) {
      change.subscribe(() => settlePayer());
    }
  }, SETTLE_MS);
}
