/** Requests to our server that a cook's own account signs, for My page. */
import { get } from 'svelte/store';
import { getAuthManager } from '$lib/authManager';
import { signNip98AuthHeader } from '$lib/nip98';
import { ndk } from '$lib/nostr';

const SIGN_MS = 60_000;

/** The Authorization header, or null when it wasn't signed. */
export async function signRequest(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  bodyString?: string
): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await getAuthManager()?.ensureNip46SignerReady();
    return await Promise.race([
      signNip98AuthHeader(get(ndk), {
        method,
        url: new URL(path, window.location.origin).toString(),
        bodyString
      }),
      new Promise<null>((done) => (timer = setTimeout(() => done(null), SIGN_MS)))
    ]);
  } catch (error) {
    console.warn('[my page] The request was not signed:', error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
