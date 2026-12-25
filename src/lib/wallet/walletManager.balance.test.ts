import { beforeEach, expect, it, vi } from 'vitest';
import type { Writable } from 'svelte/store';

// Connecting no longer waits for the balance, so its answer can come when another
// wallet, or another account, is in that wallet's place.
const h = vi.hoisted(() => ({ answer: (_: number) => {} }));
vi.mock('$app/environment', () => ({ browser: false, dev: false, building: false }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable(''), ndkReady: Promise.resolve() };
});
vi.mock('$lib/wallet/nwc', async (original: () => Promise<object>) => ({
  ...(await original()),
  connectNwc: async () => true,
  disconnectNwc: async () => {},
  isNwcConnectedTo: () => true,
  getNwcInfo: async () => ({ alias: 'W', methods: [] }),
  getNwcBalance: () => new Promise((r) => (h.answer = r))
}));

import { get } from 'svelte/store';
import { userPublickey } from '$lib/nostr';
import { connectWallet } from './walletManager';
import { addWallet, clearAllWallets, setActiveWallet, walletBalance } from './walletStore';

const settle = () => new Promise((r) => setTimeout(r, 5));
const signIn = (as: string) => (userPublickey as unknown as Writable<string>).set(as.repeat(64));

beforeEach(() => {
  signIn('a');
  clearAllWallets();
});

it('shows the balance once it is in', async () => {
  await connectWallet(3, 'nostr+walletconnect://x');
  await settle();
  h.answer(777);
  await settle();
  expect(get(walletBalance)).toBe(777);
});

it("a late balance isn't shown for the wallet switched to", async () => {
  const other = addWallet(1, 'other', 'webln');
  await settle();
  await connectWallet(3, 'nostr+walletconnect://x');
  await settle();
  setActiveWallet(other.id);
  h.answer(777);
  await settle();
  expect(get(walletBalance)).toBeNull();
});

it('nor for the next account', async () => {
  await connectWallet(3, 'nostr+walletconnect://x');
  await settle();
  clearAllWallets();
  signIn('b');
  h.answer(555);
  await settle();
  expect(get(walletBalance)).toBeNull();
});
