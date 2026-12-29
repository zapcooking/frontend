// @vitest-environment jsdom
/**
 * Removing a wallet and its relay backup, with the wallet closed before the relays have
 * answered: the wallet goes too. The real wallet window; nothing opens a connection.
 */
import { expect, it, vi } from 'vitest';
import type { SvelteComponent } from 'svelte';

const m = vi.hoisted(() => ({
  connect: vi.fn(),
  restore: vi.fn(),
  saveAgain: vi.fn(),
  deleteBackup: vi.fn(),
  disconnect: vi.fn(),
  saved: { list: [{ id: 7, kind: 3, name: 'W', active: true, data: 'nostr+walletconnect://x' }] as object[] }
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
    connectWallet: m.connect,
    disconnectWallet: m.disconnect,
    createInvoice: vi.fn(),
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
vi.mock('$lib/wallet', async () => {
  const { writable } = await import('svelte/store');
  return {
    wallets: writable(m.saved.list),
    activeWallet: writable(m.saved.list[0]),
    walletBalance: writable(null),
    walletConnected: writable(true),
    walletLoading: writable(false),
    balanceVisible: writable(true),
    getWalletKindName: () => 'NWC',
    setActiveWallet: vi.fn(),
    toggleBalanceVisibility: vi.fn(),
    removeWallet: vi.fn(),
    fingerprintWalletData: () => 'x'
  };
});
vi.mock('$lib/wallet/nwcBackup', () => ({
  restoreNwcFromAnyApp: m.restore,
  backupNwcToNostr: vi.fn(),
  hasNwcBackupInNostr: vi.fn(async () => true),
  isNwcConnectionBackedUp: vi.fn(async () => false),
  hasEncryptionSupport: () => true,
  deleteBackupFromNostr: m.deleteBackup
}));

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
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r));
}

const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));

it('removes the wallet even if its window is closed while the backup is being deleted', async () => {
  Object.assign(Element.prototype, { animate: () => ({ cancel() {}, finished: Promise.resolve() }) });
  Object.assign(HTMLDialogElement.prototype, { show() {} });
  let deleted: (v: object) => void = () => {};
  m.deleteBackup.mockReturnValue(new Promise((r) => (deleted = r)));
  walletModalOpen.set(true);
  panel = new WalletModal({ target: document.body });
  await wait(100);
  document.querySelectorAll('button').forEach((b) => {
    if (/option/i.test(`${b.getAttribute('aria-label')} ${b.title}`)) b.click();
  });
  await wait();
  const remove = [...document.querySelectorAll('button')].find((b) => /remove|delete/i.test(`${b.textContent} ${b.getAttribute('aria-label')}`));
  remove!.click();
  await wait();
  document.querySelector<HTMLInputElement>('input.accent-red-500')!.click();
  await press('Remove');
  expect(m.deleteBackup).toHaveBeenCalledTimes(1);
  expect(m.disconnect).not.toHaveBeenCalled();
  walletModalOpen.set(false);
  await wait(50);
  deleted({ left: 0, unanswered: 0 });
  await wait(50);
  expect(m.disconnect).toHaveBeenCalledWith(7);
  panel.$destroy();
});
