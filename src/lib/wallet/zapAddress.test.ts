import { expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ load: vi.fn(), pending: null as object | null }));
vi.mock('$lib/ownKind0', () => ({
  loadLatestKind0: m.load,
  withPendingKind0: (_ndk: unknown, _pubkey: string, loaded: unknown) => m.pending ?? loaded
}));
import { addressNameIdeas, readZapProfile, sameAddress, toAddressName } from './zapAddress';

const PK = 'abcdef0123'.padEnd(64, '0');

it('suggests their own names first, then some nobody else is likely to have', () => {
  expect(addressNameIdeas(['Chef Zoë!', 'zoe'], PK)).toEqual([
    'chefzoe',
    'zoe',
    'chefzoezaps',
    'chefzoecooks',
    'chefzoeabcd',
    'chefabcdef01'
  ]);
  // Nothing usable in the name: there is still one to offer.
  expect(addressNameIdeas(['李', undefined, 5, 'ab'], PK)).toEqual(['chefabcdef01']);
  expect(toAddressName('A'.repeat(40))).toHaveLength(24);
});

it('reads the address, and does not guess when the profile cannot be read', async () => {
  m.load.mockResolvedValueOnce({ status: 'found', content: { name: 'Zoe', lud16: ' zoe@x.com ' } });
  expect(await readZapProfile({} as never, PK)).toEqual({
    address: 'zoe@x.com',
    older: false,
    names: ['Zoe', undefined]
  });
  m.load.mockResolvedValueOnce({ status: 'found', content: { lud16: ' ', lud06: 'lnurl1x' } });
  expect(await readZapProfile({} as never, PK)).toMatchObject({ address: null, older: true });
  m.load.mockRejectedValueOnce(new Error('timeout'));
  await expect(readZapProfile({} as never, PK)).rejects.toThrow('timeout');
});

it('compares addresses, and none is never the same as none', () => {
  expect(sameAddress('Zoe@x.com ', 'zoe@x.com')).toBe(true);
  expect(sameAddress(null, null)).toBe(false);
});

it("a new account's profile that no relay has accepted yet counts", async () => {
  m.load.mockResolvedValueOnce({ status: 'none' });
  m.pending = { status: 'found', content: { name: 'Zoe', lud16: 'zoe@x.com' } };
  expect(await readZapProfile({} as never, PK)).toMatchObject({ address: 'zoe@x.com', names: ['Zoe', undefined] });
  m.pending = null;
});
