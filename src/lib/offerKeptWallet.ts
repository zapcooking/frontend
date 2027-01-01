import { get } from 'svelte/store';
import { userPublickey } from '$lib/nostr';
import { getKeptWallet, keepWallet, listedSparkWallet } from '$lib/sessionCleanup';
import { addWallet, hasWalletKind } from '$lib/wallet/walletStore';

/**
 * Someone else signed in on this browser, and this account is back: put its Spark wallet
 * in the list again. Its recovery phrase never left (see sessionCleanup).
 *
 * If another wallet was the one in use, that one is restored from its backup first, which
 * only happens with an empty list. `restored`: that's over, however it ended.
 */
export function offerKeptWallet(pubkey: string, { restored = false } = {}): void {
  if (!pubkey || get(userPublickey) !== pubkey) return;
  const kept = getKeptWallet(pubkey);
  if (!kept || !(kept.active || restored)) return;
  if (!hasWalletKind(4)) addWallet(4, kept.name, kept.data);
  // Listed on this page, but another tab has emptied the saved list since.
  else if (!listedSparkWallet()) return;
  keepWallet(pubkey, null);
}
