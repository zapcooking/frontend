import { describe, it, expect, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: false }));
vi.mock('$lib/relayListCache', () => ({
  relayListCache: { invalidate: vi.fn() }
}));

import {
  normalizeWssRelayUrl,
  parseNip65Tags,
  buildNip65Tags
} from './nip65Editor';

describe('nip65Editor', () => {
  it('normalizes valid wss:// relay URLs and rejects insecure/invalid URLs', () => {
    expect(normalizeWssRelayUrl('wss://Relay.Damus.io/')).toBe('wss://relay.damus.io');
    expect(normalizeWssRelayUrl('  wss://nos.lol/inbox/  ')).toBe('wss://nos.lol/inbox');
    expect(normalizeWssRelayUrl('ws://insecure.relay')).toBeNull();
    expect(normalizeWssRelayUrl('https://not-a-relay.com')).toBeNull();
    expect(normalizeWssRelayUrl('')).toBeNull();
  });

  it('parses NIP-65 r tags with read/write markers and merges duplicates', () => {
    const entries = parseNip65Tags([
      ['r', 'wss://relay.damus.io'],
      ['r', 'wss://nos.lol/', 'read'],
      ['r', 'wss://nos.lol', 'write'],
      ['r', 'wss://write.only', 'write'],
      ['r', 'wss://read.only', 'read'],
      ['r', 'ws://ignored.relay'],
      ['p', 'ignored']
    ]);

    expect(entries).toEqual([
      { url: 'wss://relay.damus.io', read: true, write: true },
      { url: 'wss://nos.lol', read: true, write: true },
      { url: 'wss://write.only', read: false, write: true },
      { url: 'wss://read.only', read: true, write: false }
    ]);
  });

  it('builds canonical NIP-65 tags and omits disabled or invalid relays', () => {
    const tags = buildNip65Tags([
      { url: 'wss://relay.damus.io/', read: true, write: true },
      { url: 'wss://inbox.example', read: true, write: false },
      { url: 'wss://outbox.example', read: false, write: true },
      { url: 'wss://disabled.example', read: false, write: false },
      { url: 'ws://insecure.example', read: true, write: true },
      { url: 'wss://relay.damus.io', read: true, write: false } // duplicate
    ]);

    expect(tags).toEqual([
      ['r', 'wss://relay.damus.io'],
      ['r', 'wss://inbox.example', 'read'],
      ['r', 'wss://outbox.example', 'write']
    ]);
  });
});
