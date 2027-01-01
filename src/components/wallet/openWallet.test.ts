// @vitest-environment jsdom
/**
 * What the wallet window reads when it opens, with Sidecar paying: the balance once each
 * time, because Sidecar may ask for the PIN, and the Lightning address of this account's
 * profile only. The real wallet window; nothing opens a connection.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SvelteComponent } from 'svelte';
import type { Writable } from 'svelte/store';

const ME = 'a'.repeat(64);
const YOU = 'b'.repeat(64);
const THEM = 'c'.repeat(64);
const m = vi.hoisted(() => ({ read: vi.fn(), profile: vi.fn() }));

vi.mock('$app/navigation', () => ({ afterNavigate: () => {}, goto: vi.fn() }));
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable({ fetchEvents: m.profile }),
    userPublickey: writable('a'.repeat(64)),
    ndkReady: Promise.resolve()
  };
});
vi.mock('$lib/wallet/walletManager', async () => {
  const { writable } = await import('svelte/store');
  return {
    sendPayment: vi.fn(),
    refreshBalance: vi.fn(async () => {}),
    getPaymentHistory: vi.fn(async () => ({ transactions: [], hasMore: false })),
    ensurePendingTransactionsLoaded: vi.fn(),
    connectWallet: vi.fn(),
    disconnectWallet: vi.fn(),
    createInvoice: vi.fn(async () => ({ invoice: 'lnbc1soup' })),
    lookupInvoice: vi.fn(),
    isValidNwcUrl: () => false,
    addPendingTransaction: vi.fn(),
    updatePendingTransaction: vi.fn(),
    removePendingTransaction: vi.fn(),
    reconcilePendingWithHistory: () => ({ migrate: [], remove: [] }),
    pendingTransactions: writable([]),
    transactionsNeedRefresh: writable(false)
  };
});
vi.mock('$lib/wallet/payer', async () => {
  const { writable } = await import('svelte/store');
  return { payer: writable('webln'), payWithWallet: vi.fn(), payWithOutside: vi.fn(), settlePayer: vi.fn() };
});
vi.mock('$lib/wallet', async () => {
  const { writable } = await import('svelte/store');
  return {
    wallets: writable([]),
    activeWallet: writable(null),
    walletBalance: writable(null),
    walletConnected: writable(true),
    walletLoading: writable(false),
    balanceVisible: writable(true),
    toggleBalanceVisibility: vi.fn(),
    removeWallet: vi.fn()
  };
});
vi.mock('$lib/wallet/webln', async (original: () => Promise<object>) => {
  const { writable } = await import('svelte/store');
  return {
    ...(await original()),
    weblnConnected: writable(true),
    weblnWalletName: writable('Sidecar'),
    readWeblnBalance: m.read
  };
});
vi.mock('$lib/wallet/zapList', async (original: () => Promise<object>) => ({
  ...(await original()),
  watchZaps: () => ({ stop() {} })
}));
vi.mock('$lib/branta', () => ({ registerWithBranta: vi.fn(async () => ({})) }));

import { walletModalOpen } from '$lib/wallet/walletModalStore';
import WalletModal from './WalletModal.svelte';

import { userPublickey } from '$lib/nostr';
import { weblnConnected } from '$lib/wallet/webln';

const user = userPublickey as Writable<string>;
let panel: SvelteComponent;
/** Answers to the profile requests, by account. */
let answer: Record<string, (events: Set<object>) => void>;
const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const text = () => document.body.textContent?.replace(/\s+/g, ' ') ?? '';
const reads = () => m.read.mock.calls.filter((c: unknown[]) => c[0] === 'open').length;
const profile = (lud16: string) =>
  new Set([{ created_at: 1, content: JSON.stringify({ lud16 }) }]);

beforeEach(async () => {
  Object.assign(Element.prototype, { animate: () => ({ cancel() {}, finished: Promise.resolve() }) });
  Object.assign(HTMLDialogElement.prototype, { show() {} });
  answer = {};
  user.set(ME);
  weblnConnected.set(true);
  m.read.mockReset().mockResolvedValue(5000);
  m.profile.mockReset().mockImplementation(
    (filter: { authors: string[] }) => new Promise((r) => (answer[filter.authors[0]] = r))
  );
  walletModalOpen.set(true);
  panel = new WalletModal({ target: document.body });
  await wait(60);
});
afterEach(() => {
  panel.$destroy();
  walletModalOpen.set(false);
  document.body.innerHTML = '';
});

it('the balance is read once, however often Sidecar comes and goes meanwhile', async () => {
  expect(reads()).toBe(1);
  for (const there of [false, true, false, true]) {
    weblnConnected.set(there);
    await wait();
  }
  expect(reads()).toBe(1);
  walletModalOpen.set(false);
  await wait();
  walletModalOpen.set(true);
  await wait();
  expect(reads()).toBe(2);
});

it("a profile that arrives after an account change isn't shown to the next account", async () => {
  user.set(YOU);
  await wait();
  user.set(THEM);
  await wait();
  answer[YOU](profile('you@soup.example'));
  await wait();
  expect(text()).not.toContain('you@soup.example');
  answer[THEM](profile('them@soup.example'));
  await wait();
  expect(text()).toContain('them@soup.example');
});
