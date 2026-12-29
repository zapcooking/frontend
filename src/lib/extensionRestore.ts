/**
 * A session signed in with a browser extension has its public key from the
 * first moment of a page load, but the extension itself can arrive seconds
 * later. Unlocking saved records before then fails, and can make a cook's
 * plan or grocery lists look missing.
 */
import { browser } from '$app/environment';
import { getVaultRecord } from '$lib/passkeyVault';

/** This browser is signed in with an extension, whether or not it has arrived. */
function hasSavedExtensionSignIn(): boolean {
  return (
    browser &&
    typeof localStorage !== 'undefined' &&
    !!localStorage.getItem('nostrcooking_loggedInPublicKey') &&
    !localStorage.getItem('nostrcooking_privateKey') &&
    localStorage.getItem('nostrcooking_authMethod') !== 'nip46' &&
    !getVaultRecord()
  );
}

/**
 * The extension never arrived, so the app is signed out until the page loads
 * again. The cook didn't choose that: their saved records aren't gone.
 */
export const isExtensionMissing = (pubkey: string): boolean => !pubkey && hasSavedExtensionSignIn();

/**
 * Waits for a saved extension sign-in to finish, whether it worked or not.
 * The auth manager gives the extension up to 5 seconds. Every other way of
 * signing in carries straight on.
 */
export async function whenExtensionRestored(): Promise<void> {
  if (!hasSavedExtensionSignIn()) return;
  const { whenAuthManagerCreated } = await import('$lib/authManager');
  await (await whenAuthManagerCreated()).whenRestored();
}

/**
 * Waits for the saved sign-in to finish, whichever kind it is. A remote signer reconnects
 * after every reload too. A login that's locked with a passkey has no signer afterwards.
 */
export async function whenSignInRestored(): Promise<void> {
  if (!browser || !localStorage.getItem('nostrcooking_loggedInPublicKey')) return;
  const { whenAuthManagerCreated } = await import('$lib/authManager');
  await (await whenAuthManagerCreated()).whenRestored();
}
