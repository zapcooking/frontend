import { describe, it, expect, vi, beforeEach } from 'vitest';
import { generateSecretKey, getPublicKey, finalizeEvent, getEventHash } from 'nostr-tools';
import type { NDKEvent } from '@nostr-dev-kit/ndk';

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', () => ({
  ndk: { subscribe: () => () => {} },
  userPublickey: { subscribe: () => () => {} }
}));

const mockDecrypt = vi.fn();

vi.mock('$lib/encryptionService', () => ({
  encrypt: vi.fn(),
  decrypt: (...args: unknown[]) => mockDecrypt(...args),
  getBestEncryptionMethod: () => 'nip44'
}));

import { buildDMRelayTags, unwrapGiftWrap, clearUnwrapCache } from './nip17';

describe('nip17 security & DM relays', () => {
  beforeEach(() => {
    mockDecrypt.mockReset();
    clearUnwrapCache();
  });

  it('builds deduplicated kind:10050 relay tags', () => {
    expect(
      buildDMRelayTags([
        'wss://Nos.Lol/',
        'wss://nos.lol',
        'wss://relay.primal.net',
        'ws://insecure.relay'
      ])
    ).toEqual([
      ['relay', 'wss://nos.lol'],
      ['relay', 'wss://relay.primal.net']
    ]);
  });

  it('rejects a gift wrap whose inner kind:13 seal has an invalid/forged signature', async () => {
    const victimSk = generateSecretKey();
    const victimPk = getPublicKey(victimSk);
    const rumor = {
      kind: 14,
      pubkey: victimPk,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['p', 'b'.repeat(64)]],
      content: 'Spoofed message'
    };
    const forgedSeal = {
      id: 'a'.repeat(64),
      kind: 13,
      pubkey: victimPk,
      created_at: Math.floor(Date.now() / 1000),
      tags: [],
      content: 'encrypted-rumor',
      sig: '0'.repeat(128) // invalid signature!
    };

    mockDecrypt.mockResolvedValueOnce(JSON.stringify(forgedSeal));

    const fakeWrap = {
      id: 'wrap-forged-1',
      pubkey: 'e'.repeat(64),
      content: 'encrypted-seal',
      created_at: Math.floor(Date.now() / 1000)
    } as unknown as NDKEvent;

    const result = await unwrapGiftWrap(fakeWrap);
    expect(result).toBeNull();
    // Should never even attempt to decrypt the rumor after seal signature fails
    expect(mockDecrypt).toHaveBeenCalledTimes(1);
  });

  it('accepts a gift wrap with a validly signed kind:13 seal and matching rumor pubkey', async () => {
    const senderSk = generateSecretKey();
    const senderPk = getPublicKey(senderSk);
    const recipientPk = 'c'.repeat(64);
    const rumor: Record<string, unknown> = {
      kind: 14,
      pubkey: senderPk,
      created_at: 1_700_000_000,
      tags: [['p', recipientPk]],
      content: 'Authentic hello'
    };
    rumor.id = getEventHash(rumor as any);

    const validSeal = finalizeEvent(
      {
        kind: 13,
        created_at: 1_700_000_000,
        tags: [],
        content: 'cipher-rumor'
      },
      senderSk
    );

    mockDecrypt
      .mockResolvedValueOnce(JSON.stringify(validSeal))
      .mockResolvedValueOnce(JSON.stringify(rumor));

    const fakeWrap = {
      id: 'wrap-valid-1',
      pubkey: 'e'.repeat(64),
      content: 'cipher-seal',
      created_at: 1_700_000_000
    } as unknown as NDKEvent;

    const msg = await unwrapGiftWrap(fakeWrap);
    expect(msg).not.toBeNull();
    expect(msg?.sender).toBe(senderPk);
    expect(msg?.content).toBe('Authentic hello');
    expect(msg?.protocol).toBe('nip17');
  });
});
