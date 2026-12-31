import { decryptWithSource, type DecryptOptions, type DecryptSource, type EncryptionMethod } from '$lib/encryptionService';

/** The signer didn't answer in time. */
export class DecryptTimeout extends Error {}

const ANSWER_MS = 15_000;
/** Signers take one request at a time, so ours may wait for another to be answered. */
const TURN_MS = 60_000;

/** Open a wallet backup, with a limit that starts when the signer is asked, not while others are ahead. */
export function decryptBackup(
  pubkey: string,
  content: string,
  method: EncryptionMethod,
  options: DecryptOptions = {}
): Promise<{ plaintext: string; source: DecryptSource }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    new Promise<never>((_, reject) => {
      const limit = (ms: number, message: string) => {
        clearTimeout(timer);
        timer = setTimeout(() => reject(new DecryptTimeout(message)), ms);
      };
      limit(
        TURN_MS,
        'Your signer is still waiting on an earlier request. Answer it there, then try again.'
      );
      options = {
        ...options,
        onAsk: () =>
          limit(
            ANSWER_MS,
            'Decryption timed out. Please approve the request in your signer app.'
          )
      };
    }),
    decryptWithSource(pubkey, content, method, options)
  ]).finally(() => clearTimeout(timer));
}
