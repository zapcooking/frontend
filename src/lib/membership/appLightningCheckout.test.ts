/** The checkout itself is tested in lightningCheckout.test.ts. This is what the app adds. */
import { beforeEach, expect, it, vi } from 'vitest';

const app = vi.hoisted(() => ({
  saved: new Map<string, string>(),
  goto: vi.fn(),
  deps: null as any
}));
vi.mock('$app/environment', () => ({ browser: false }));
vi.mock('$app/navigation', () => ({ goto: app.goto }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('a'.repeat(64)) };
});
vi.mock('$lib/lightningService', () => ({ lightningService: {} }));
vi.mock('$lib/wallet/walletStore', () => ({ getActiveWallet: () => null }));
vi.mock('$lib/wallet/walletManager', () => ({
  ensurePaymentWalletReady: vi.fn(),
  sendPayment: vi.fn(),
  walletAvailability: () => 'none'
}));
vi.mock('./signAsMember', () => ({ signAsMember: vi.fn() }));
vi.mock('./lightningCheckout', () => ({
  createLightningCheckout: (_product: string, deps: unknown) => void (app.deps = deps)
}));

import { appLightningCheckout } from './appLightningCheckout';
import { readTerm } from './renewNotice';

const ME = 'a'.repeat(64);

beforeEach(() => {
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => app.saved.get(k) ?? null,
    setItem: (k: string, v: string) => void app.saved.set(k, v),
    removeItem: (k: string) => void app.saved.delete(k)
  });
});

it('remembers a confirmed payment for the Renew notice, then opens the next page', () => {
  localStorage.setItem('nostrcooking_loggedInPublicKey', ME);
  appLightningCheckout('cook', () => {});
  const paid = { pubkey: ME, product: 'cook', period: 'monthly' };
  app.deps.onConfirmed('/membership/confirmation', paid, '2027-01-23T12:00:00.000Z');
  expect(readTerm(ME)).toEqual({
    end: Date.parse('2027-01-23T12:00:00.000Z'),
    period: 'monthly',
    closed: []
  });
  expect(app.goto).toHaveBeenCalledWith('/membership/confirmation');
});
