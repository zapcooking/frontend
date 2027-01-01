import { get } from 'svelte/store';
import { userPublickey } from '$lib/nostr';
import { isOutOfDate } from '$lib/otherTabAccount';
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
  forgetOnceSaved(pubkey, 0);
}

const LOOK_AGAIN_MS = 500;
let lookAgain: ReturnType<typeof setTimeout>;

/**
 * What's kept goes only once the saved list has the wallet. Saving can wait on the signer,
 * and another tab can empty the list. If this page closes first, it's offered again.
 */
function forgetOnceSaved(pubkey: string, wait = LOOK_AGAIN_MS): void {
  clearTimeout(lookAgain);
  // Someone else is here now, or in another tab, and the saved list is theirs.
  if (get(userPublickey) !== pubkey || isOutOfDate()) return;
  // Not on the page any more: its owner removed it, and doesn't want it back.
  if (listedSparkWallet() || !hasWalletKind(4)) keepWallet(pubkey, null);
  else lookAgain = setTimeout(() => forgetOnceSaved(pubkey), wait);
}
