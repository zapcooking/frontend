// @vitest-environment jsdom
/**
 * Removing a Spark wallet: unless a backup of it was seen, they first say that they have the
 * phrase. The real wallet window; nothing opens a connection.
 */
import { expect, it, vi } from 'vitest';
import type { SvelteComponent } from 'svelte';

const m = vi.hoisted(() => ({
  connect: vi.fn(),
  restore: vi.fn(),
  saveAgain: vi.fn(),
  deleteBackup: vi.fn(),
  disconnect: vi.fn(),
  backups: vi.fn(),
  saved: { list: [{ id: 7, kind: 4, name: 'Spark wallet', active: true, data: '0123456789abcdef' }] as object[] }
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
vi.mock('$lib/wallet/payer', async () => {
  const { writable } = await import('svelte/store');
  return { payer: writable('spark'), payWithWallet: vi.fn(), payWithOutside: vi.fn(), settlePayer: vi.fn() };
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
    toggleBalanceVisibility: vi.fn(),
    removeWallet: vi.fn()
  };
});
vi.mock('$lib/wallet/walletBackupSearch', async (original: () => Promise<object>) => ({
  ...(await original()),
  savedBackups: m.backups
}));
vi.mock('$lib/wallet/nwcBackup', () => ({
  restoreNwcFromAnyApp: m.restore,
  backupNwcToNostr: vi.fn(),
  hasNwcBackupInNostr: vi.fn(async () => true),
  isNwcConnectionBackedUp: vi.fn(async () => false),
  hasEncryptionSupport: () => true,
  isOurNwcBackupOf: vi.fn(async () => true),
  deleteBackupFromNostr: m.deleteBackup
}));

import { walletModalOpen } from '$lib/wallet/walletModalStore';
import { isUnsaved, setUnsaved } from '$lib/wallet/unsavedWallets';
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

const question = () => text().includes('I saved the recovery phrase');
const remove = () =>
  [...document.querySelectorAll('button')].find((b) => b.textContent!.trim() === 'Remove') as HTMLButtonElement;

for (const [when, saved, asks] of [
  ['a relay did not answer', { complete: false, spark: {} }, true],
  ['an older backup may be of it', { complete: true, spark: {}, olderSpark: 1_700_000_000 }, true],
  ['the relays could not be asked', null, true],
  ['there is no backup', { complete: true, spark: {} }, true],
  ['a backup of it was seen', { complete: false, spark: { '0123456789abcdef': 1_700_000_000 } }, false]
] as const)
  it(`${asks ? 'asks for the phrase' : 'just removes it'} when ${when}`, async () => {
    Object.assign(Element.prototype, { animate: () => ({ cancel() {}, finished: Promise.resolve() }) });
    Object.assign(HTMLDialogElement.prototype, { show() {} });
    if (saved) m.backups.mockResolvedValue(saved);
    else m.backups.mockRejectedValue(new Error('offline'));
    walletModalOpen.set(true);
    panel = new WalletModal({ target: document.body });
    await wait(100);
    document.querySelector<HTMLElement>('[aria-label="Wallet settings"]')!.click();
    await wait();
    await press('Remove wallet');
    await wait();
    expect(question()).toBe(asks);
    expect(remove().disabled).toBe(asks);
    if (asks) {
      const boxes = [...document.querySelectorAll<HTMLInputElement>('input[type=checkbox]')];
      boxes.find((b) => b.closest('label')!.textContent!.includes('recovery phrase'))!.click();
      await wait();
      expect(remove().disabled).toBe(false);
    }
    panel.$destroy();
    walletModalOpen.set(false);
    document.body.innerHTML = '';
  });

const ID = '0123456789abcdef';
const ME = 'a'.repeat(64);
for (const [when, saved, unsaved, says, action] of [
  ['a relay did not answer and none was found', { complete: false, answered: true, spark: {} }, false, 'No backup found yet', 'Back up'],
  ['the same, for a wallet made here', { complete: false, answered: true, spark: {} }, true, 'Not backed up', 'Back up'],
  ['nobody could be asked, for a wallet made here', null, true, 'Not backed up', 'Back up'],
  ['every relay says there is none', { complete: true, answered: true, spark: {} }, false, 'Not backed up', 'Back up'],
  ['a wallet made here was backed up elsewhere', { complete: false, answered: true, spark: { [ID]: 1_700_000_000 } }, true, 'Backed up', 'Manage']
] as const)
  it(`the wallet's screen says "${says}" when ${when}, also when opened again`, async () => {
    Object.assign(Element.prototype, { animate: () => ({ cancel() {}, finished: Promise.resolve() }) });
    Object.assign(HTMLDialogElement.prototype, { show() {} });
    localStorage.clear();
    setUnsaved(ME, ID, unsaved);
    if (saved) m.backups.mockResolvedValue(saved);
    else m.backups.mockRejectedValue(new Error('offline'));
    for (let opened = 0; opened < 2; opened++) {
      walletModalOpen.set(true);
      panel = new WalletModal({ target: document.body });
      await wait(100);
      const row = document.querySelector<HTMLElement>('.wallet-row.backup')!;
      expect(row.textContent!.replace(/\s+/g, ' ')).toContain(says);
      expect(row.querySelector('.wallet-row-action')!.textContent!.trim()).toBe(action);
      expect(row.classList.contains('missing')).toBe(action === 'Back up');
      panel.$destroy();
      walletModalOpen.set(false);
      document.body.innerHTML = '';
    }
    // A backup that was seen ends it.
    expect(isUnsaved(ME, ID)).toBe(unsaved && action === 'Back up');
  });
