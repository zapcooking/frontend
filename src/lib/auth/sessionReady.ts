/**
 * "Is the signed-in session really this account, with its signer attached?"
 *
 * `$userPublickey` is seeded from localStorage at module load, so screens
 * render as signed in before the AuthManager has restored the session and
 * attached a signer (issue #1066: Cheffy's first message failed NIP-98
 * signing and vanished). Anything that signs, or writes per-account data
 * on the cook's behalf, waits here first. No timers: it settles when the
 * stored session's restore has finished.
 */
import { whenAuthManagerCreated } from '$lib/authManager';

export type SessionCheck =
  /** Signed in as this account; the signer is attached. */
  | 'ready'
  /** The restore settled on a different account. */
  | 'other-account'
  /** The restore settled signed out (failed restore, locked passkey, no extension). */
  | 'signed-out';

function norm(pk: string | null | undefined): string {
  return String(pk ?? '')
    .trim()
    .toLowerCase();
}

export async function sessionReadyFor(pubkey: string | null | undefined): Promise<SessionCheck> {
  const want = norm(pubkey);
  const manager = await whenAuthManagerCreated();
  await manager.whenRestored();
  const state = manager.getState();
  if (!state.isAuthenticated || !state.publicKey) return 'signed-out';
  return norm(state.publicKey) === want ? 'ready' : 'other-account';
}

/**
 * Resolves once this account can sign. While its passkey is locked, that's when it's
 * unlocked, however long that takes. Rejects if the session is signed out, or becomes
 * another account's.
 */
export async function whenUnlocked(pubkey: string): Promise<void> {
  if ((await sessionReadyFor(pubkey)) === 'ready') return;
  const manager = await whenAuthManagerCreated();
  if (!manager.getState().isAuthenticated && manager.getVaultStatus() === 'locked') {
    await new Promise<void>((resolve) => {
      const stop = manager.subscribe((state) => {
        if (!state.isAuthenticated) return;
        stop();
        resolve();
      });
    });
  }
  if ((await sessionReadyFor(pubkey)) !== 'ready') throw new Error('Not signed in');
}
