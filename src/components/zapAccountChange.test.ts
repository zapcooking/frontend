// @vitest-environment jsdom
/**
 * The account changes while the zap window waits for the invoice: the zap was pressed by
 * the one before, so the next one's wallet must not pay it. The real window, with a
 * made-up wallet; nothing opens a connection.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import NDK, { NDKEvent } from '@nostr-dev-kit/ndk';
import type { SvelteComponent } from 'svelte';
import type { Writable } from 'svelte/store';
import { completed } from '$lib/wallet/paymentOutcome';

// The first test to load a component waits for it to compile.
vi.setConfig({ testTimeout: 30000 });

const ME = 'a'.repeat(64);
const YOU = 'b'.repeat(64);
const COOK = 'c'.repeat(64);
const m = vi.hoisted(() => ({ createZap: vi.fn(), sendPayment: vi.fn() }));

// @ts-expect-error Svelte ships no types for this path.
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('') };
});
vi.mock('$lib/zapManager', () => ({
  ZapManager: class {
    createZap = m.createZap;
    prefetchZap() {}
  }
}));
vi.mock('$lib/wallet', async () => {
  const { writable } = await import('svelte/store');
  return { activeWallet: writable({ id: 1, kind: 4, name: 'Spark' }), getWalletKindName: () => 'Spark' };
});
vi.mock('$lib/wallet/walletManager', () => ({
  sendPayment: m.sendPayment,
  walletAvailability: () => 'ready',
  ensurePaymentWalletReady: async () => true
}));
vi.mock('$lib/wallet/payer', async () => {
  const { writable } = await import('svelte/store');
  return { payer: writable('spark'), paysInApp: writable(true) };
});
vi.mock('$lib/lightningService', () => ({ lightningService: { launchPayment: vi.fn() } }));
vi.mock('$lib/auth/requireAuth', async () => {
  const { writable } = await import('svelte/store');
  return { requireAuth: vi.fn(), signedIn: writable(true) };
});
vi.mock('$lib/wallet/zapWalletPrompt', async () => {
  const { writable } = await import('svelte/store');
  return {
    hasAnyWallet: writable(true),
    walletCheckPending: writable(false),
    shouldOfferWalletAtZap: () => false,
    zapWalletPromptSeen: () => true,
    offerWalletSetup: vi.fn()
  };
});

import { userPublickey } from '$lib/nostr';
import ZapModal from './ZapModal.svelte';

const user = userPublickey as Writable<string>;
const wait = () => new Promise((r) => setTimeout(r, 20));
const text = () => document.body.textContent?.replace(/\s+/g, ' ') ?? '';
let modal: SvelteComponent;
let invoiceArrives: (zap: { invoice: string }) => void;

beforeEach(async () => {
  user.set(ME);
  m.sendPayment.mockReset().mockResolvedValue(completed('made-up'));
  m.createZap.mockReset().mockReturnValue(new Promise((r) => (invoiceArrives = r)));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const event = new NDKEvent(new NDK(), {
    id: 'e'.repeat(64),
    pubkey: COOK,
    kind: 1,
    content: 'Soup',
    tags: [],
    created_at: 1
  });
  modal = new ZapModal({ target: document.body, props: { open: true, event } });
  await wait();
  const send = [...document.querySelectorAll('button')].find((b) =>
    b.textContent?.includes('Send 21 sats')
  );
  expect(send, text()).toBeTruthy();
  send!.click();
  await wait();
  expect(m.createZap).toHaveBeenCalledTimes(1);
});
afterEach(() => {
  modal.$destroy();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

it('pays nothing, and says why', async () => {
  user.set(YOU);
  invoiceArrives({ invoice: 'lnbc-made-up' });
  await wait();
  expect(m.sendPayment).not.toHaveBeenCalled();
  expect(text()).toContain('Your account changed, so nothing was sent.');
});

it('pays once when the account is still the same', async () => {
  invoiceArrives({ invoice: 'lnbc-made-up' });
  await wait();
  expect(m.sendPayment).toHaveBeenCalledTimes(1);
});
