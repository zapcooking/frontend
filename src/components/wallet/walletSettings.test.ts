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
  payWith: vi.fn(),
  savedAt: undefined as number | undefined,
  complete: true,
  elsewhere: false,
  isOf: true as boolean | null,
  history: vi.fn(),
  info: vi.fn()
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
vi.mock('$lib/wallet/payer', async () => {
  const { writable } = await import('svelte/store');
  return { payer: writable('nwc'), payWithWallet: m.payWith, payWithOutside: vi.fn(), settlePayer: vi.fn() };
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
    toggleBalanceVisibility: vi.fn(),
    removeWallet: vi.fn()
  };
});
vi.mock('$lib/wallet/nwc', async (original: () => Promise<object>) => ({
  ...(await original()),
  isNwcConnectedTo: () => true,
  parseNwcUrl: () => ({ relay: 'wss://relay.example.com', pubkey: 'c'.repeat(64) }),
  getNwcInfo: m.info
}));
vi.mock('$lib/wallet/nwcBackup', () => ({
  restoreNwcFromAnyApp: vi.fn(),
  backupNwcToNostr: m.save,
  hasNwcBackupInNostr: vi.fn(async () => true),
  isNwcConnectionBackedUp: vi.fn(async () => (m.elsewhere ? true : m.savedAt ? m.isOf : m.complete ? false : null)),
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

import { backupDay } from '$lib/wallet/backupDay';
import { walletModalOpen } from '$lib/wallet/walletModalStore';
import WalletModal from './WalletModal.svelte';

let modal: SvelteComponent;
const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const text = () => document.body.textContent?.replace(/\s+/g, ' ') ?? '';
const named = (name: string | RegExp) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].filter((b) => {
    const label = (b.getAttribute('aria-label') ?? b.textContent ?? '').replace(/\s+/g, ' ').trim();
    return typeof name === 'string' ? label === name || (b.matches('.wallet-row') && label.startsWith(name)) : name.test(label);
  });
async function press(name: string | RegExp, which = 0) {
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
  m.elsewhere = false;
  m.isOf = true;
  m.history.mockReset().mockResolvedValue({ transactions: [], hasMore: false });
  m.deleteBackup.mockReset().mockResolvedValue({ left: 0, unanswered: 0 });
  m.save.mockReset().mockResolvedValue(undefined);
  m.payWith.mockReset();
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
  expect(text()).toContain('NWC wallet settings');
  expect(text()).not.toContain('No payments yet');
  expect(named('Send')).toHaveLength(0);
  await press('Backup');
  expect(text()).toContain('Back up NWC wallet');
  await press('Back to settings');
  expect(text()).toContain('NWC wallet settings');
  await press('Remove wallet');
  expect(text()).toContain('Are you sure you want to remove Kitchen');
  await press('Back to settings');
  await press('Back to wallet');
  expect(text()).toContain('No payments yet');
  expect(named('Send')).toHaveLength(1);
});

it("the wallet's info unfolds in its own row, and folds up again", async () => {
  m.info.mockResolvedValue({ alias: 'My node', methods: ['pay_invoice'] });
  await press('Wallet settings');
  const row = () => named(/^Wallet info/)[0];
  expect(row().getAttribute('aria-expanded')).toBe('false');
  await press(/^Wallet info/);
  expect(row().getAttribute('aria-expanded')).toBe('true');
  expect(row().parentElement!.textContent).toContain('wss://relay.example.com');
  expect(text()).toMatch(/NWC wallet settings.*My node.*pay_invoice.*Remove wallet/);
  await press(/^Wallet info/);
  expect(text()).not.toContain('My node');
  await press(/^Wallet info/);
  await press('Back to wallet');
  await press('Wallet settings');
  expect(text()).not.toContain('My node');
});

it("a wallet's late answer is not shown for the one picked since", async () => {
  const { activeWallet } = await import('$lib/wallet');
  const store = activeWallet as unknown as { set: (w: object) => void };
  let answer: (info: object) => void = () => {};
  m.info.mockReturnValue(new Promise((done) => (answer = done)));
  await press('Wallet settings');
  await press(/^Wallet info/);
  try {
    store.set({ id: 8, kind: 3, name: 'Pantry', active: true, data: 'nostr+walletconnect://other' });
    answer({ alias: 'My node', methods: [] });
    await wait();
    expect(text()).not.toContain('My node');
    expect(named(/^Wallet info/)[0].getAttribute('aria-expanded')).toBe('false');
  } finally {
    store.set({ id: 7, kind: 3, name: 'Kitchen', active: true, data: m.connection });
  }
});

it('the backup is one press away, and its arrow leads back to the wallet', async () => {
  await press(/Manage$|Back up$/);
  expect(text()).toContain('Back up NWC wallet');
  await press('Back to wallet');
  expect(text()).toContain('No payments yet');
});

it('pressing the name lists every wallet, and picks the one that pays', async () => {
  await press('Kitchen, change wallet');
  const picks = [...document.querySelectorAll<HTMLButtonElement>('.pick')];
  expect(picks.map((b) => b.getAttribute('aria-pressed'))).toEqual(['true', 'false']);
  picks[1].click();
  await wait();
  expect(m.payWith).toHaveBeenCalledWith(8);
  expect(text()).toContain('No payments yet');
});

it('another wallet can be added without removing this one', async () => {
  await press('Kitchen, change wallet');
  await press('Add a wallet');
  expect(text()).toContain('Create a new wallet');
  await press('Back to wallet');
  expect(text()).toContain('No payments yet');
});

const toBackup = () => press(/Manage$|Back up$/);

it('says when the backup was made, and offers to delete it only then', async () => {
  await toBackup();
  expect(text()).toContain('Not backed up');
  expect(named('Delete backup')[0].disabled).toBe(true);

  m.savedAt = new Date(2026, 11, 24, 12).getTime() / 1000;
  await press('Back up to Nostr');
  expect(m.save).toHaveBeenCalledTimes(1);
  expect(text()).toContain(`Saved to Nostr ${backupDay(m.savedAt)}`);
  expect(named('Delete backup')[0].disabled).toBe(false);
});

it("doesn't say there is no backup while a relay hasn't answered", async () => {
  m.complete = false;
  await toBackup();
  expect(text()).not.toContain('Not backed up');
  expect(text()).toContain("Some relays didn't answer");
  expect(named('Delete backup')[0].disabled).toBe(false);
});

it('a backup is deleted only after a yes, and the wallet stays', async () => {
  m.savedAt = 1;
  await toBackup();
  await press('Delete backup');
  expect(text()).toContain('Delete this backup?');
  await press('Cancel');
  expect(m.deleteBackup).not.toHaveBeenCalled();
  await press('Delete backup');
  m.savedAt = undefined;
  await press('Delete');
  expect(m.deleteBackup).toHaveBeenCalledTimes(1);
  expect(m.disconnect).not.toHaveBeenCalled();
  expect(text()).toContain('Not backed up');
});

it('the connection string is shown blurred, with a warning', async () => {
  await toBackup();
  await press('Show connection string');
  expect(text()).toContain('Anyone who has it can spend from your wallet');
  const shown = () => [...document.querySelectorAll('span')].find((s) => s.textContent === m.connection);
  expect(shown()?.className).toContain('blur-sm');
  await press('Reveal');
  expect(shown()?.className).not.toContain('blur-sm');
});

it('a backup of another wallet is not taken for one of this', async () => {
  m.savedAt = 1;
  m.isOf = false; // Pantry's, not Kitchen's
  await toBackup();
  expect(text()).toContain('is of another wallet');
  expect(text()).not.toContain('Saved to Nostr');
  await press('Delete backup');
  expect(text()).toContain("may be of a wallet that isn't connected here");
});

it("says so when it can't tell whose backup it is", async () => {
  m.savedAt = 1;
  m.isOf = null;
  await toBackup();
  expect(text()).toContain('it may be of another wallet');
  expect(text()).not.toContain('Saved to Nostr');
});

it("another app's backup counts, and it says whose it is", async () => {
  m.elsewhere = true;
  modal.$destroy();
  modal = new WalletModal({ target: document.body });
  await wait(60);
  await toBackup();
  expect(text()).toContain('Backed up by another app');
  expect(text()).not.toContain('Not backed up');
});

it("removing a wallet doesn't offer to delete another wallet's backup", async () => {
  m.savedAt = 1;
  m.isOf = false; // Pantry's, not Kitchen's
  await press('Wallet settings');
  await press('Remove wallet');
  expect(text()).toContain('There is a backup of another NWC wallet');
  expect(document.querySelector('input[type=checkbox]')).toBeNull();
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

it("saving over a backup that may be another wallet's asks first", async () => {
  m.savedAt = 1;
  m.isOf = null;
  await toBackup();
  await press('Back up to Nostr');
  expect(text()).toContain('Replace the backup from');
  expect(m.save).not.toHaveBeenCalled();
  await press('Keep it');
  expect(text()).not.toContain('Replace the backup from');
  await press('Back up to Nostr');
  await press('Replace it');
  expect(m.save).toHaveBeenCalledTimes(1);
});

it('a Spark wallet with nothing but its phrase is removed only once they say they have it', async () => {
  const { activeWallet } = await import('$lib/wallet');
  const store = activeWallet as unknown as { set: (w: object) => void };
  store.set({ id: 9, kind: 4, name: 'Spark', active: true, data: 'a1b2c3d4e5f60718' });
  await wait(60);
  await press('Wallet settings');
  await press('Remove wallet');
  const remove = () => named('Remove')[0];
  const box = () => [...document.querySelectorAll('label')].find((l) => /saved the recovery phrase/.test(l.textContent!));
  const others = [...document.querySelectorAll<HTMLInputElement>('input.accent-red-500')];
  if (!box()) others[0].click();
  await wait();
  expect(remove().disabled).toBe(true);
  box()!.querySelector('input')!.click();
  await wait();
  expect(remove().disabled).toBe(false);
  store.set({ id: 7, kind: 3, name: 'Kitchen', active: true, data: m.connection });
});

it('a payment the extension was asked for is still there after closing the wallet', async () => {
  const { activeWallet } = await import('$lib/wallet');
  const { payer } = await import('$lib/wallet/payer');
  const { trackExtensionPayment } = await import('$lib/wallet/extensionPayment');
  const own = { id: 7, kind: 3, name: 'Kitchen', active: true, data: m.connection };
  const set = (store: unknown, value: unknown) => (store as { set: (v: unknown) => void }).set(value);
  modal.$destroy();
  set(activeWallet, null);
  set(payer, 'webln');
  try {
    const settled = trackExtensionPayment('1,000 sats to cook@example.com');
    modal = new WalletModal({ target: document.body });
    await wait(60);
    expect(text()).toContain('to send 1,000 sats to cook@example.com');
    await press('Send');
    expect(document.querySelector('.send-view')).toBeNull();
    settled(true);
    await wait();
    expect(text()).toContain("didn't say whether it sent 1,000 sats");
    await press('I checked');
    expect(text()).not.toContain('1,000 sats');
    await press('Send');
    expect(document.querySelector('.send-view')).toBeTruthy();
  } finally {
    set(payer, 'nwc');
    set(activeWallet, own);
  }
});
