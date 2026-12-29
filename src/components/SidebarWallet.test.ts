// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = await vi.hoisted(async () => {
  const { writable } = await import('svelte/store');
  return {
    balance: writable<number | null>(null),
    loading: writable(false),
    restoring: writable(false),
    visible: writable(true),
    syncing: writable(false)
  };
});
vi.mock('$lib/wallet', async () => {
  const { writable } = await import('svelte/store');
  return {
    balanceVisible: m.visible,
    walletBalance: m.balance,
    walletLoading: m.loading,
    walletRestoring: m.restoring,
    walletConnected: writable(true),
    walletSetupCheckPending: writable(false),
    wallets: writable([{ id: 1 }]),
    openWallet: vi.fn(),
    refreshBalance: vi.fn(),
    toggleBalanceVisibility: vi.fn()
  };
});
vi.mock('$lib/wallet/payer', async () => ({
  payer: (await import('svelte/store')).writable('nwc')
}));
vi.mock('$lib/wallet/webln', async () => {
  const { writable } = await import('svelte/store');
  return {
    readWeblnBalance: vi.fn(),
    weblnBalance: writable(null),
    weblnBalanceLoading: writable(false),
    weblnConnected: writable(false),
    weblnWalletName: writable('')
  };
});
vi.mock('$lib/wallet/bitcoinConnect', async () => {
  const { writable } = await import('svelte/store');
  return {
    bitcoinConnectEnabled: writable(false),
    bitcoinConnectWalletInfo: writable({ connected: false }),
    bitcoinConnectBalance: writable(null),
    bitcoinConnectBalanceLoading: writable(false),
    refreshBitcoinConnectBalance: vi.fn()
  };
});
vi.mock('$lib/spark', async () => ({
  stableBalance: (await import('svelte/store')).writable({ active: false, balance: 0n }),
  sparkSyncing: m.syncing
}));

import { tick } from 'svelte';
import SidebarWallet from './SidebarWallet.svelte';

let card: SidebarWallet;
const spinner = () => document.querySelector('.sidebar-wallet-card .spinner');
const line = () => document.querySelector('.balance-line')?.textContent ?? '';
const shown = async () => {
  await tick();
  await vi.advanceTimersByTimeAsync(400); // the old figure leaves
};

beforeEach(() => {
  vi.useFakeTimers();
  // jsdom has no animations.
  Element.prototype.animate ??= (() => ({ cancel() {}, finished: Promise.resolve() })) as never;
  m.balance.set(null);
  m.loading.set(true);
  m.restoring.set(false);
  m.visible.set(true);
});
afterEach(() => {
  card.$destroy();
  vi.useRealTimers();
});

it('turns a spinner while the balance is on its way, then shows it', async () => {
  card = new SidebarWallet({ target: document.body });
  await shown();
  expect(spinner()?.getAttribute('aria-label')).toBe('Loading balance');
  expect(line()).not.toContain('...');
  m.balance.set(210);
  m.loading.set(false);
  await shown();
  expect(line()).toContain('210');
});

it('keeps the figure during a refresh', async () => {
  m.balance.set(210);
  m.loading.set(false);
  card = new SidebarWallet({ target: document.body });
  m.loading.set(true);
  await shown();
  expect(line()).toContain('210');
  expect(document.querySelector('.balance-line.pulse')).not.toBeNull();
  expect(spinner()).toBeNull();
  m.loading.set(false);
  await shown();
  expect(document.querySelector('.balance-line.pulse')).toBeNull();
});

it('stops turning when no balance came', async () => {
  card = new SidebarWallet({ target: document.body });
  m.loading.set(false);
  await shown();
  expect(spinner()).not.toBeNull();
  await vi.advanceTimersByTimeAsync(10_500);
  expect(line()).toContain('--');
});

it('says a wallet is being restored', async () => {
  m.restoring.set(true);
  card = new SidebarWallet({ target: document.body });
  await shown();
  expect(spinner()).not.toBeNull();
  expect(document.body.textContent).toContain('Restoring wallet');
});
