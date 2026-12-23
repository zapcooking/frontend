import { logger } from '$lib/logger';

/**
 * Validate mnemonic format (basic validation matching primal-web-spark).
 * Checks word count and format without full BIP39 checksum validation.
 *
 * Extracted from spark/index.ts so the no-secret-in-logs regression test
 * can import it without dragging in the whole Spark/NDK module graph.
 */
export function validateMnemonic(mnemonic: string): boolean {
  // Basic validation: check word count (should be 12, 15, 18, 21, or 24 words)
  const words = mnemonic.trim().split(/\s+/);
  const validWordCounts = [12, 15, 18, 21, 24];

  if (!validWordCounts.includes(words.length)) {
    logger.warn('[Spark] Invalid mnemonic word count', 'spark', words.length);
    return false;
  }

  // Check that all words are lowercase alphabetic. Log the INDEX only —
  // the word itself is a fragment of the user's seed phrase and must
  // never reach persisted logs (same class as the R11 hygiene fix).
  for (let i = 0; i < words.length; i++) {
    if (!/^[a-z]+$/.test(words[i])) {
      logger.warn('[Spark] Invalid mnemonic word at index', 'spark', i);
      return false;
    }
  }

  return true;
}
