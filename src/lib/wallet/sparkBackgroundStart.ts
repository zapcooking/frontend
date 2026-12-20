import { derived } from 'svelte/store';
import { userPublickey } from '$lib/nostr';
import { signedIn } from '$lib/auth/requireAuth';
import { pageLoaded } from '$lib/pageLoaded';
import { activeWallet } from './walletStore';
import { startSparkQuietly } from './walletManager';

/** How long after the page has loaded, or a Spark wallet has appeared. */
export const SPARK_START_DELAY_MS = 4000;

/**
 * Start the Spark wallet in the background, so its balance is right without
 * opening it. Only for a signed-in member whose active wallet is a Spark one:
 * nobody else downloads its 5 MB.
 *
 * Covers a wallet that appears later (sign-in, restore), and drops a start
 * that hasn't begun when the account or wallet changes. One that has begun is
 * cancelled by the Spark disconnect every logout and account switch runs.
 *
 * One try per wallet. Opening the wallet or paying tries again.
 */
export function watchForSparkBackgroundStart(): () => void {
  // `signedIn`, not just the pubkey: that is known before there is a signer to
  // read the recovery phrase with.
  const target = derived([signedIn, userPublickey, activeWallet], ([$in, $pubkey, $wallet]) =>
    $in && $pubkey && $wallet?.kind === 4 ? `${$pubkey}:${$wallet.id}` : ''
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe = () => {};
  let stopped = false;

  void pageLoaded().then(() => {
    if (stopped) return;
    unsubscribe = target.subscribe((wallet) => {
      clearTimeout(timer);
      if (wallet) timer = setTimeout(() => void startSparkQuietly(), SPARK_START_DELAY_MS);
    });
  });

  return () => {
    stopped = true;
    clearTimeout(timer);
    unsubscribe();
  };
}
