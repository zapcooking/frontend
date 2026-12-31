/**
 * How long to wait for the signing app to answer. As long as uploads and
 * signAs wait: a remote signer (Amber, Primal) needs someone to approve.
 */
export const SIGNER_WAIT_MS = 60_000;

export class SignerSilentError extends Error {
  constructor() {
    super("Your signing app didn't answer, so nothing was sent. Your text is still here. Check the app and your connection, then try again.");
    this.name = 'SignerSilentError';
  }
}

/**
 * What the signer answers, or SignerSilentError when it doesn't. Only for the
 * asking itself: an answer that comes later is dropped, so whatever sends has
 * to come after this and never inside `asked`.
 */
export async function signerAnswer<T>(asked: Promise<T>, ms = SIGNER_WAIT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      asked,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SignerSilentError()), ms);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}
