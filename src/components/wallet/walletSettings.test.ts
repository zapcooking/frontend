// @vitest-environment jsdom
/**
 * The way through the wallet's screens: activity, settings, backups and back, and what
 * can be done with a backup there. The real wallet window; nothing opens a connection.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SvelteComponent } from 'svelte';

const m = vi.hoisted(() => ({
  connection: 'nostr+walletconnect://made-up?secret=hush',
  save: vi.fn(),
  deleteBackup: vi.fn(),
  disconnect: vi.fn(),
  setActive: vi.fn(),
  savedAt: undefined as number | undefined,
  complete: true,
  isOf: true as boolean | null,
  history: vi.fn()
}));

vi.mock('$app/navigation', () => ({ afterNavigate: () => {}, goto: vi.fn() }));
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('a'.repeat(64)), ndkReady: new Promise(() => {}) };
});
vi.mock('$lib/wallet/walletManager', async () => {
  const { writable } = await import('svelte/store');
  return {
    sendPayment: vi.fn(),
    refreshBalance: vi.fn(async () => {}),
    getPaymentHistory: m.history,
    ensurePendingTransactionsLoaded: vi.fn(),
    connectWallet: vi.fn(),
    disconnectWallet: m.disconnect,
    createInvoice: vi.fn(),
    lookupInvoice: vi.fn(),
    isValidNwcUrl: () => false,
    addPendingTransaction: vi.fn(),
    updatePendingTransaction: vi.fn(),
    removePendingTransaction: vi.fn(),
    reconcilePendingWithHistory: () => ({ remove: [], migrate: [] }),
    pendingTransactions: writable([]),
    transactionsNeedRefresh: writable(false)
  };
});
vi.mock('$lib/wallet', async () => {
  const { writable } = await import('svelte/store');
  const list = [
    { id: 7, kind: 3, name: 'Kitchen', active: true, data: m.connection },
    { id: 8, kind: 3, name: 'Pantry', active: false, data: 'nostr+walletconnect://other' }
  ];
  return {
    wallets: writable(list),
    activeWallet: writable(list[0]),
    walletBalance: writable(48727),
    walletConnected: writable(true),
    walletLoading: writable(false),
    balanceVisible: writable(true),
    getWalletKindName: () => 'NWC',
    setActiveWallet: m.setActive,
    toggleBalanceVisibility: vi.fn(),
    removeWallet: vi.fn(),
    fingerprintWalletData: () => 'x'
  };
});
vi.mock('$lib/wallet/nwcBackup', () => ({
  restoreNwcFromAnyApp: vi.fn(),
  backupNwcToNostr: m.save,
  hasNwcBackupInNostr: vi.fn(async () => true),
  isNwcConnectionBackedUp: vi.fn(async () => true),
  hasEncryptionSupport: () => true,
  isOurNwcBackupOf: vi.fn(async (_: string, connection: string) =>
    m.isOf === null ? null : m.isOf === (connection === m.connection)
  ),
  deleteBackupFromNostr: m.deleteBackup
}));
vi.mock('$lib/wallet/walletBackupSearch', async (original: () => Promise<object>) => ({
  ...(await original()),
  savedBackups: vi.fn(async () => ({ complete: m.complete, nwc: m.savedAt, spark: {} }))
}));

import { walletModalOpen } from '$lib/wallet/walletModalStore';
import WalletModal from './WalletModal.svelte';

let modal: SvelteComponent;
const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const text = () => document.body.textContent?.replace(/\s+/g, ' ') ?? '';
const named = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].filter(
    (b) => (b.getAttribute('aria-label') ?? b.textContent ?? '').replace(/\s+/g, ' ').trim() === name
  );
async function press(name: string, which = 0) {
  expect(named(name)[which], `the button ${name} in: ${text()}`).toBeTruthy();
  named(name)[which].click();
  await wait();
}

beforeEach(async () => {
  Object.assign(Element.prototype, { animate: () => ({ cancel() {}, finished: Promise.resolve() }) });
  Object.assign(HTMLDialogElement.prototype, { show() {} });
  // A signer that can encrypt, or no backup is offered.
  Object.assign(window, { nostr: { nip44: { encrypt: vi.fn(), decrypt: vi.fn() } } });
  m.savedAt = undefined;
  m.complete = true;
  m.isOf = true;
  m.history.mockReset().mockResolvedValue({ transactions: [], hasMore: false });
  m.deleteBackup.mockReset().mockResolvedValue({ left: 0, unanswered: 0 });
  m.save.mockReset().mockResolvedValue(undefined);
  m.setActive.mockReset();
  walletModalOpen.set(true);
  modal = new WalletModal({ target: document.body });
  await wait(60);
});
afterEach(() => {
  walletModalOpen.set(false);
  modal.$destroy();
  document.body.innerHTML = '';
});

it('settings take the place of the activity, and each arrow goes one step back', async () => {
  expect(named('Send')).toHaveLength(1);
  await press('Wallet settings');
  expect(text()).toContain('Your wallets');
  expect(text()).not.toContain('No payments yet');
  expect(named('Send')).toHaveLength(0);
  await press('Manage backups');
  await press('Settings');
  expect(text()).toContain('Your wallets');
  await press('Activity');
  expect(text()).toContain('No payments yet');
  expect(named('Send')).toHaveLength(1);
});

it('the gear leads back to the activity from any screen', async () => {
  await press('Wallet settings');
  await press('Remove');
  expect(text()).toContain('Are you sure you want to remove');
  await press('Wallet settings');
  expect(text()).toContain('No payments yet');
  expect(text()).not.toContain('Are you sure');
});

it('another wallet is switched to from settings', async () => {
  await press('Wallet settings');
  expect(named('Switch')).toHaveLength(1);
  await press('Switch');
  expect(m.setActive).toHaveBeenCalledWith(8);
});

it('says when the backup was made, and offers to delete it only then', async () => {
  await press('Wallet settings');
  await press('Manage backups');
  expect(text()).toContain('Not backed up to Nostr');
  expect(named('Delete backup')[0].disabled).toBe(true);

  m.savedAt = new Date(2026, 11, 24, 12).getTime() / 1000;
  await press('Back up to Nostr');
  expect(m.save).toHaveBeenCalledTimes(1);
  expect(text()).toContain(`Backed up to Nostr on ${new Date(m.savedAt * 1000).toLocaleDateString()}`);
  expect(named('Delete backup')[0].disabled).toBe(false);
});

it("doesn't say there is no backup while a relay hasn't answered", async () => {
  m.complete = false;
  await press('Wallet settings');
  await press('Manage backups');
  expect(text()).not.toContain('Not backed up to Nostr');
  expect(text()).toContain("some relays didn't answer");
  expect(named('Delete backup')[0].disabled).toBe(false);
});

it('a backup is deleted only after a yes, and the wallet stays', async () => {
  m.savedAt = 1;
  await press('Wallet settings');
  await press('Manage backups');
  await press('Delete backup');
  expect(text()).toContain('Delete this backup?');
  await press('Cancel');
  expect(m.deleteBackup).not.toHaveBeenCalled();
  await press('Delete backup');
  m.savedAt = undefined;
  await press('Delete');
  expect(m.deleteBackup).toHaveBeenCalledTimes(1);
  expect(m.disconnect).not.toHaveBeenCalled();
  expect(text()).toContain('Not backed up to Nostr');
});

it('the connection string is shown blurred, with a warning', async () => {
  await press('Wallet settings');
  await press('Manage backups');
  await press('View connection string');
  expect(text()).toContain('Anyone who has it can spend from your wallet');
  const shown = () => [...document.querySelectorAll('span')].find((s) => s.textContent === m.connection);
  expect(shown()?.className).toContain('blur-sm');
  await press('Reveal');
  expect(shown()?.className).not.toContain('blur-sm');
});

it('a backup of another wallet is not taken for one of this', async () => {
  m.savedAt = 1;
  m.isOf = false; // Pantry's, not Kitchen's
  await press('Wallet settings');
  await press('Manage backups');
  const [kitchen, pantry] = [...document.querySelectorAll('[data-testid="wallet-backups"]')].map((e) => e.textContent);
  expect(kitchen).toContain('is of another wallet');
  expect(kitchen).not.toContain('Backed up to Nostr on');
  expect(pantry).toContain('Backed up to Nostr on');
  await press('Delete backup');
  expect(text()).toContain("may be of a wallet that isn't connected here");
});

it("says so when it can't tell whose backup it is", async () => {
  m.savedAt = 1;
  m.isOf = null;
  await press('Wallet settings');
  await press('Manage backups');
  expect(text()).toContain('it may be of another wallet');
  expect(text()).not.toContain('Backed up to Nostr on');
});

const paid = (id: string, description: string, pubkey?: string) => ({
  id, description, pubkey, type: 'incoming', amount: 5, timestamp: 1, status: 'completed'
});

it("a payment whose sender's key is made up is listed without a sender", async () => {
  m.history.mockResolvedValue({ transactions: [paid('one', 'Soup', 'zz'), paid('two', 'Bread')], hasMore: false });
  await press('Refresh wallet');
  expect(document.querySelectorAll('[data-testid="wallet-tx"]')).toHaveLength(2);
  expect(text()).toContain('Soup');
});
