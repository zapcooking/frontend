import { describe, it, expect, vi } from 'vitest';

vi.mock('$lib/relayListCache', () => ({ getOutboxRelays: async () => [] }));

import { isComplete, type RelayRead } from './ownRecords';

const [NOS, PRIMAL] = ['wss://nos.lol/', 'wss://relay.primal.net/'];
const [PURPLE, WINE] = ['wss://purplepag.es/', 'wss://nostr.wine/'];
const [A, B, C, D] = ['a', 'b', 'c', 'd'].map((h) => `wss://${h}.example/`);

const has = (url: string): RelayRead => ({ url, done: true, found: true });
const none = (url: string): RelayRead => ({ url, done: true, found: false });
const silent = (url: string): RelayRead => ({ url, done: false, found: false });
/** Sent some records, then stopped answering. */
const partial = (url: string): RelayRead => ({ url, done: false, found: true });

const cases: [string, RelayRead[], boolean][] = [
  // Default relays. purplepag.es and nostr.wine refuse these records.
  ['both storing relays silent', [silent(NOS), silent(PRIMAL), none(PURPLE), none(WINE)], false],
  ['only refusing relays answer', [silent(NOS), none(PURPLE), none(WINE)], false],
  ['new cook', [none(NOS), none(PRIMAL), none(PURPLE), none(WINE)], true],
  ['new cook, nos.lol down', [silent(NOS), none(PRIMAL), none(PURPLE), none(WINE)], true],
  ['new cook, primal down', [none(NOS), silent(PRIMAL), none(PURPLE), none(WINE)], true],
  ['one storing relay answers', [has(NOS), silent(PRIMAL), none(PURPLE), none(WINE)], true],
  ['it stops partway', [partial(NOS), silent(PRIMAL), none(PURPLE), none(WINE)], false],
  [
    'only the refusing relays are silent',
    [has(NOS), has(PRIMAL), silent(PURPLE), silent(WINE)],
    true
  ],
  ['a paying nostr.wine member', [silent(NOS), has(WINE)], true],
  ['a nostr.wine-only cook with no lists', [none(WINE)], true],
  // The cook's own relays: nothing is known about which ones refuse.
  ['own relays, half empty and half silent', [silent(A), silent(B), none(C), none(D)], false],
  ['own relays, one of two empty', [none(A), silent(B)], false],
  ['own relays, most empty', [silent(A), none(B), none(C), none(D)], true],
  ['own relays, empty ones stop counting', [has(A), silent(B), silent(C), none(D)], false],
  ['own relays, half of those left were read', [has(A), silent(B), none(C), none(D)], true],
  ['nothing answered', [silent(A), silent(B)], false]
];

describe('isComplete', () => {
  for (const [name, reads, expected] of cases) {
    it(`${name}: ${expected ? 'trusted' : 'not trusted'}`, () => {
      expect(isComplete(reads)).toBe(expected);
    });
  }
});
