import type NDK from '@nostr-dev-kit/ndk';
import { signNip98AuthHeader } from '$lib/nip98';

/** A signer on another device may wait for the member to approve. */
const SIGN_TIMEOUT_MS = 60_000;

/** An Authorization header signed by the member, or null if they can't or won't sign. */
export async function signAsMember(ndk: NDK, path: string, body: string): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      signNip98AuthHeader(ndk, {
        method: 'POST',
        url: new URL(path, window.location.origin).toString(),
        bodyString: body
      }),
      new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), SIGN_TIMEOUT_MS)))
    ]);
  } catch (error) {
    console.warn('[Membership] Could not sign the request:', error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
