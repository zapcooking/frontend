import { beforeEach, describe, expect, it, vi } from 'vitest';
import { writable } from 'svelte/store';

const ALICE = 'a'.repeat(64);
const BOB = 'b'.repeat(64);
const published = vi.fn();

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable: store } = await import('svelte/store');
  return {
    ndk: store({ signer: {} }),
    userPublickey: store(''),
    ndkReady: Promise.resolve()
  };
});
vi.mock('$lib/relayListCache', () => ({ getOutboxRelays: async () => [] }));
vi.mock('$lib/services/ownRecords', () => ({ readOwnRecords: vi.fn() }));
vi.mock('$lib/encryptionService', () => ({
  encrypt: vi.fn(async (_pk: string, text: string) => ({ ciphertext: text })),
  decrypt: vi.fn(async (_pk: string, text: string) => text),
  detectEncryptionMethod: () => 'nip44'
}));
/** Who the signer signs as. */
let signer = ALICE;
vi.mock('@nostr-dev-kit/ndk', () => ({
  NDKRelaySet: {},
  NDKEvent: class {
    pubkey = '';
    async sign() {
      this.pubkey = signer;
    }
    async publish() {
      published(this);
    }
  }
}));

import { userPublickey } from '$lib/nostr';
import { encrypt } from '$lib/encryptionService';
import { readOwnRecords } from '$lib/services/ownRecords';
import { createEmptyPantry, serializePantry } from '$lib/pantry/schema';
import { fetchPantry, savePantry } from './pantryService';

const account = userPublickey as unknown as ReturnType<typeof writable<string>>;
const read = vi.mocked(readOwnRecords);
type Read = Awaited<ReturnType<typeof readOwnRecords>>;
const record = {
  tags: [['d', 'pantry']],
  content: serializePantry(createEmptyPantry())
} as unknown as Read['events'][number];

beforeEach(() => {
  account.set(ALICE);
  signer = ALICE;
  published.mockReset();
});

describe('fetchPantry', () => {
  it('is empty only when the relays confirm it', async () => {
    read.mockResolvedValue({ events: [], complete: true });
    expect(await fetchPantry()).toEqual({ status: 'empty' });
    read.mockResolvedValue({ events: [], complete: false });
    expect(await fetchPantry()).toEqual({ status: 'unavailable' });
  });

  it('uses a pantry it found, even when some relays did not answer', async () => {
    read.mockResolvedValue({ events: [record], complete: false });
    expect((await fetchPantry()).status).toBe('ok');
  });

  it('is never empty when nobody is signed in', async () => {
    account.set('');
    expect(await fetchPantry()).toEqual({ status: 'unavailable' });
  });
});

describe('savePantry', () => {
  it('is dated after the version it replaces', async () => {
    const future = Math.floor(Date.now() / 1000) + 1000;
    await savePantry(createEmptyPantry(), { pubkey: ALICE, after: future });
    expect(published.mock.calls[0][0].created_at).toBe(future + 1);
  });

  it('publishes nothing for another account, whenever the switch happens', async () => {
    const save = () => savePantry(createEmptyPantry(), { pubkey: ALICE, after: 0 });
    account.set(BOB);
    await expect(save()).rejects.toThrow('account changed');

    account.set(ALICE);
    signer = BOB;
    await expect(save()).rejects.toThrow('account changed');

    signer = ALICE;
    vi.mocked(encrypt).mockImplementationOnce(async () => {
      account.set(BOB);
      return { ciphertext: 'x', method: 'nip44' };
    });
    await expect(save()).rejects.toThrow('account changed');
    expect(published).not.toHaveBeenCalled();
  });
});
