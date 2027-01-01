// @vitest-environment jsdom
/**
 * Waiting for an invoice made by Sidecar to be paid. Its balance is read for a few minutes
 * only: after that Sidecar may have locked, and would ask for the PIN with nothing pressed.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SvelteComponent } from 'svelte';

const m = vi.hoisted(() => ({
  read: vi.fn()
}));

vi.mock('$app/navigation', () => ({ afterNavigate: () => {}, goto: vi.fn() }));
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable({}),
    userPublickey: writable('a'.repeat(64)),
    ndkReady: new Promise(() => {})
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
    reconcilePendingWithHistory: () => ({ migrate: [] }),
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
vi.mock('$lib/branta', () => ({ registerWithBranta: vi.fn(async () => ({})) }));

import { walletModalOpen } from '$lib/wallet/walletModalStore';
import WalletModal from './WalletModal.svelte';

let panel: SvelteComponent;
const text = () => document.body.textContent?.replace(/\s+/g, ' ') ?? '';
async function press(name: string) {
  const label = (b: Element) => b.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const all = [...document.querySelectorAll('button')];
  const b = all.find((b) => label(b) === name) ?? all.find((b) => label(b).startsWith(name));
  expect(b, `the button ${name} in: ${text()}`).toBeTruthy();
  b!.click();
  await vi.advanceTimersByTimeAsync(10);
}

const reads = (why: string) => m.read.mock.calls.filter((c: unknown[]) => c[0] === why).length;
const go = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(async () => {
  vi.useFakeTimers();
  Object.assign(Element.prototype, { animate: () => ({ cancel() {}, finished: Promise.resolve() }) });
  Object.assign(HTMLDialogElement.prototype, { show() {} });
  m.read.mockReset().mockResolvedValue(5000);
  walletModalOpen.set(true);
  panel = new WalletModal({ target: document.body });
  await go(100);
  await press('Receive');
  await press('1k');
  await go(50);
  expect(text()).toContain('Waiting for the payment...');
});
afterEach(() => {
  panel.$destroy();
  walletModalOpen.set(false);
  document.body.innerHTML = '';
  vi.useRealTimers();
});

it('sees that it was paid', async () => {
  await go(8000);
  m.read.mockResolvedValue(6000);
  await go(4000);
  expect(text()).toContain('Payment received: 1,000 sats!');
});

it('stops by itself after four minutes, and then looks only when they press', async () => {
  await go(4 * 60_000 + 5000);
  const stopped = reads('watch');
  expect(stopped).toBeGreaterThan(50);
  await go(10 * 60_000);
  expect(reads('watch')).toBe(stopped);
  expect(reads('press')).toBe(0);
  await press('Check for payment');
  await go(10);
  expect(reads('press')).toBe(1);
  expect(text()).toContain('Not paid yet.');
  m.read.mockResolvedValue(6000);
  await press('Check for payment');
  await go(10);
  expect(text()).toContain('Payment received: 1,000 sats!');
});

it('stops at the first read without an answer', async () => {
  m.read.mockResolvedValue(null);
  await go(4000);
  const stopped = reads('watch');
  await go(60_000);
  expect(reads('watch')).toBe(stopped);
  expect(text()).toContain("Check Sidecar to see when it's paid.");
});

it('stops when the computer slept in between', async () => {
  await go(4000);
  const before = reads('watch');
  vi.setSystemTime(Date.now() + 100_000);
  await go(60_000);
  expect(reads('watch')).toBe(before);
});
