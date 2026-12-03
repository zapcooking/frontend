import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('$lib/logger', () => ({
  logger: {
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  }
}));

import { logger } from '$lib/logger';
import { validateMnemonic } from './validateMnemonic';

/**
 * Regression coverage for the audit follow-up: validateMnemonic used to
 * log the literal failing WORD — a fragment of the user's seed phrase —
 * into persisted logs. The fix logs the word's INDEX instead, so every
 * assertion here checks that no word from the supplied phrase ever
 * appears in the warning payload.
 */
describe('validateMnemonic log hygiene', () => {
  const warn = vi.mocked(logger.warn);

  beforeEach(() => {
    warn.mockClear();
  });

  it('accepts a valid 12-word lowercase mnemonic without warning', () => {
    const phrase = ['aa', 'bb', 'cc', 'dd', 'ee', 'ff', 'gg', 'hh', 'ii', 'jj', 'kk', 'll'];

    expect(validateMnemonic(phrase.join(' '))).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('rejects an invalid word and logs only its INDEX, never the word', () => {
    const words = ['alpha', 'bravo', 'Charlie', 'delta', 'echo9', 'foxtrot'];
    // Pad to a valid 12-word count so the failure is the word, not the count.
    const phrase = [...words, 'golf', 'hotel', 'india', 'juliet', 'kilo', 'lima'];

    expect(validateMnemonic(phrase.join(' '))).toBe(false);

    expect(warn).toHaveBeenCalledTimes(1);
    const [message, context, data] = warn.mock.calls[0];
    expect(message).toContain('index');
    expect(context).toBe('spark');
    expect(data).toBe(words.indexOf('Charlie')); // first bad word is at index 2

    // No fragment of the phrase — in any casing — reaches the payload.
    const logged = JSON.stringify(warn.mock.calls);
    for (const word of phrase) {
      expect(logged.toLowerCase()).not.toContain(word.toLowerCase());
    }
  });

  it('rejects a bad word count and never logs phrase content', () => {
    const phrase = 'one two three';

    expect(validateMnemonic(phrase)).toBe(false);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('word count');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('one');
  });
});
