import { getAuthManager } from '$lib/authManager';

/** Is this account's signer connected, so that a failed unlock isn't just a missing signer? */
export function isSignerConnected(pubkey: string): boolean {
  const state = getAuthManager()?.getState();
  return !!state?.isAuthenticated && state.publicKey === pubkey;
}
