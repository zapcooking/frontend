/**
 * The Spark recovery phrase saved in this browser, as signing out sees it: is there
 * one that would be lost for good?
 */
import { hasStoredMnemonic } from '$lib/spark/storage';

/** How long the relays get, and then the signer. */
export const LOOK_MS = 5000;

export const hasSavedPhrase = hasStoredMnemonic;

/** Rejects when it takes too long: no answer isn't a yes. */
function inTime<T>(work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('No answer in time')), LOOK_MS);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/**
 * Is a backup of exactly this phrase's wallet on a relay? Anything unclear is a no.
 *
 * The phrase itself is opened to compare: the wallet list can name another wallet than
 * the one saved, and the "written down" mark belongs to the account, not to a wallet.
 * The relays are asked first, so a signer is only asked when it can make a difference.
 */
export async function isPhraseBackedUp(pubkey: string): Promise<boolean> {
  try {
    const { findSparkBackups, getSparkWalletId, loadMnemonic } = await import('$lib/spark');
    const { backups } = await inTime(findSparkBackups(pubkey));
    const saved = new Set(backups.flatMap((backup) => backup.walletId ?? []));
    if (!saved.size) return false;
    const phrase = await inTime(loadMnemonic(pubkey));
    return !!phrase && saved.has(getSparkWalletId(phrase));
  } catch (error) {
    console.warn('[SignOut] Could not check the wallet backup:', error);
    return false;
  }
}
