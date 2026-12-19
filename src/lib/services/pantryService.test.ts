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
vi.mock('$lib/authManager', () => ({ getAuthManager: () => null }));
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

import { askAgain } from '$lib/askAgain';
import { userPublickey } from '$lib/nostr';
import { decrypt, encrypt } from '$lib/encryptionService';
import { readOwnRecords } from '$lib/services/ownRecords';
import { createSilentRelays } from '$lib/services/silentRelays';
import { createEmptyPantry, serializePantry } from '$lib/pantry/schema';
import { fetchPantry, publishPantry, signPantry } from './pantryService';

const account = userPublickey as unknown as ReturnType<typeof writable<string>>;
const read = vi.mocked(readOwnRecords);
type Read = Awaited<ReturnType<typeof readOwnRecords>>;
const record = {
  id: 'saved',
  tags: [['d', 'pantry']],
  content: serializePantry(createEmptyPantry())
} as unknown as Read['events'][number];
const all: Read = {
  events: [record],
  complete: true,
  enough: true,
  silent: [],
  deletedAt: new Map()
};
const some: Read = {
  events: [record],
  complete: false,
  enough: false,
  silent: [],
  deletedAt: new Map()
};

beforeEach(() => {
  account.set(ALICE);
  signer = ALICE;
  published.mockReset();
});

describe('fetchPantry', () => {
  it('is empty only when the relays confirm it', async () => {
    read.mockResolvedValue({ ...all, events: [] });
    expect(await fetchPantry()).toEqual({ status: 'empty' });
    read.mockResolvedValue({ ...some, events: [] });
    expect(await fetchPantry()).toEqual({ status: 'unavailable' });
  });

  it('uses a pantry it found, even when some relays did not answer', async () => {
    read.mockResolvedValue(some);
    expect((await fetchPantry()).status).toBe('ok');
  });

  it('before a save, one it found is not enough: the relays must confirm it', async () => {
    const beforeSave = createSilentRelays();
    read.mockResolvedValue(some);
    expect(await fetchPantry({ beforeSave })).toEqual({ status: 'unavailable' });
    expect(read.mock.calls.at(-1)![3]).toEqual({ dTags: ['pantry'], everyRelay: true });
    read.mockResolvedValue(all);
    expect((await fetchPantry({ beforeSave })).status).toBe('ok');
  });

  it('goes on without a silent relay only after a tap, and only with enough others', async () => {
    const beforeSave = createSilentRelays();
    const again = askAgain();
    const quiet = (url: string, rest: Partial<Read> = {}): Read => ({
      ...all,
      complete: false,
      silent: [url],
      ...rest
    });
    const status = async (tap?: typeof again) =>
      (await fetchPantry({ beforeSave, again: tap })).status;

    read.mockResolvedValue(quiet('a'));
    expect(await status()).toBe('unavailable');
    expect(await status()).toBe('unavailable');
    // Too few others answer: a tap changes nothing.
    read.mockResolvedValue(quiet('a', { enough: false }));
    expect(await status(again)).toBe('unavailable');
    // So the cook hasn't been told about this relay alone yet.
    read.mockResolvedValue(quiet('a'));
    expect(await status(again)).toBe('unavailable');
    expect(await status(again)).toBe('ok');
    // From now on it's skipped without a tap, but another one isn't.
    expect(await status()).toBe('ok');
    read.mockResolvedValue(quiet('b'));
    expect(await status()).toBe('unavailable');
    expect(await status(again)).toBe('ok');
    read.mockResolvedValue(quiet('b', { silent: ['a', 'b'], events: [] }));
    expect(await status()).toBe('empty');
    read.mockResolvedValue(quiet('b', { enough: false }));
    expect(await status()).toBe('unavailable');
    beforeSave.clear();
    read.mockResolvedValue(quiet('a'));
    expect(await status()).toBe('unavailable');
  });

  it('never unlocks the version the app already has', async () => {
    const event = { ...record, id: 'mine' } as Read['events'][number];
    read.mockResolvedValue({ ...all, events: [event] });
    vi.mocked(decrypt).mockClear();
    expect(await fetchPantry({ beforeSave: createSilentRelays(), have: 'mine' })).toEqual({
      status: 'same'
    });
    expect(decrypt).not.toHaveBeenCalled();
    expect((await fetchPantry({ beforeSave: createSilentRelays(), have: 'other' })).status).toBe(
      'ok'
    );
    expect(decrypt).toHaveBeenCalledTimes(1);
  });

  it('passes a tap on Try again to the signer', async () => {
    read.mockResolvedValue(all);
    const again = askAgain();
    await fetchPantry({ again });
    expect(vi.mocked(decrypt).mock.calls.at(-1)![3]).toEqual({ again });
  });

  it('is never empty when nobody is signed in', async () => {
    account.set('');
    expect(await fetchPantry()).toEqual({ status: 'unavailable' });
  });
});

describe('signPantry and publishPantry', () => {
  const sign = (after = 0) => signPantry(createEmptyPantry(), { pubkey: ALICE, after });

  it('is dated after the version it replaces, and signing publishes nothing', async () => {
    const future = Math.floor(Date.now() / 1000) + 1000;
    const event = await sign(future);
    expect(event.created_at).toBe(future + 1);
    expect(published).not.toHaveBeenCalled();
    await publishPantry(event, ALICE);
    expect(published).toHaveBeenCalledWith(event);
  });

  it('publishes nothing for another account, whenever the switch happens', async () => {
    account.set(BOB);
    await expect(sign()).rejects.toThrow('account changed');

    account.set(ALICE);
    signer = BOB;
    await expect(sign()).rejects.toThrow('account changed');

    signer = ALICE;
    vi.mocked(encrypt).mockImplementationOnce(async () => {
      account.set(BOB);
      return { ciphertext: 'x', method: 'nip44' };
    });
    await expect(sign()).rejects.toThrow('account changed');

    account.set(ALICE);
    const event = await sign();
    account.set(BOB);
    await expect(publishPantry(event, ALICE)).rejects.toThrow('account changed');
    expect(published).not.toHaveBeenCalled();
  });
});
