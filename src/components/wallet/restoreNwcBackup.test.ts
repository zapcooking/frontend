// @vitest-environment jsdom
/**
 * A wallet backup that may have been deleted is connected only after a yes, and is
 * saved again only once connected: a new copy would undo the deletion. This is the
 * real wallet screen, with a made-up wallet; nothing here opens a connection.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SvelteComponent } from 'svelte';

const m = vi.hoisted(() => ({
  /** Relays connect: only the last test does this, since it stays so. */
  connected: () => {},
  zapProfile: vi.fn(),
  connect: vi.fn(),
  restore: vi.fn(),
  saveAgain: vi.fn(),
  newest: vi.fn(),
  deleteBackup: vi.fn(),
  disconnect: vi.fn(),
  findSpark: vi.fn(),
  saved: { list: [] as object[] }
}));

vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable({}),
    userPublickey: writable('a'.repeat(64)),
    ndkReady: new Promise<void>((resolve) => (m.connected = resolve))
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
  return { payer: writable(null), payWithWallet: vi.fn(), payWithOutside: vi.fn(), settlePayer: vi.fn() };
});
vi.mock('$lib/wallet', async () => {
  const { writable } = await import('svelte/store');
  return {
    wallets: writable(m.saved.list),
    activeWallet: writable(null),
    walletBalance: writable(null),
    walletConnected: writable(false),
    walletLoading: writable(false),
    balanceVisible: writable(true),
    toggleBalanceVisibility: vi.fn(),
    removeWallet: vi.fn()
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
vi.mock('$lib/wallet/zapAddress', async (original: () => Promise<object>) => ({
  ...(await original()),
  readZapProfile: m.zapProfile
}));
vi.mock('$lib/spark', async (original: () => Promise<object>) => ({
  ...(await original()),
  findSparkBackups: m.findSpark,
  createAndConnectWallet: vi.fn(async () => 'made up words'),
  getSparkWalletId: () => '0123456789abcdef'
}));

import { get, type Writable } from 'svelte/store';
import { ndk, userPublickey } from '$lib/nostr';
import { walletModalOpen, walletModalSuspended } from '$lib/wallet/walletModalStore';
import { activeWallet, wallets, type Wallet } from '$lib/wallet';
import { hasNwcBackupInNostr } from '$lib/wallet/nwcBackup';
import WalletPanel from './WalletPanel.svelte';

let panel: SvelteComponent;
const text = () => document.body.textContent?.replace(/\s+/g, ' ') ?? '';
const QUESTION = 'Connect this wallet?';
async function press(name: string) {
  const label = (b: Element) => b.textContent?.replace(/\s+/g, ' ').trim() ?? '';
  const all = [...document.querySelectorAll('button')];
  const b = all.find((b) => label(b) === name) ?? all.find((b) => label(b).startsWith(name));
  expect(b, `the button ${name} in: ${text()}`).toBeTruthy();
  b!.click();
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r));
}
async function restore(complete: boolean) {
  const connection = 'nostr+walletconnect://made-up';
  m.restore.mockResolvedValue({
    connection,
    app: 'zap.cooking',
    complete,
    saveAgain: m.saveAgain
  });
  panel = new WalletPanel({ target: document.body });
  await new Promise((r) => setTimeout(r, 20)); // the backup is found
  await press('Restore');
}

beforeEach(() => {
  // A signer that can open a backup, or none is looked for.
  Object.assign(window, { nostr: { nip44: { encrypt: vi.fn(), decrypt: vi.fn() } } });
  walletModalOpen.set(true);
  m.connect.mockReset().mockResolvedValue({ success: true });
  m.saveAgain.mockReset().mockResolvedValue(undefined);
  m.findSpark.mockReset().mockRejectedValue(new Error('No answer'));
});
afterEach(() => {
  panel.$destroy();
  document.body.innerHTML = '';
});

it('Cancel: nothing is connected, and nothing is saved', async () => {
  await restore(false);
  expect(text()).toContain(QUESTION);
  await press('Cancel');
  expect(text()).not.toContain(QUESTION);
  expect(m.connect).not.toHaveBeenCalled();
  expect(m.saveAgain).not.toHaveBeenCalled();
});

it('Connect: it is connected, then saved again', async () => {
  await restore(false);
  expect(m.connect).not.toHaveBeenCalled();
  expect(m.saveAgain).not.toHaveBeenCalled();
  await press('Connect');
  expect(m.connect).toHaveBeenCalledTimes(1);
  expect(m.saveAgain).toHaveBeenCalledTimes(1);
});

it("a wallet that can't be connected isn't saved again", async () => {
  m.connect.mockResolvedValue({ success: false, error: 'No answer' });
  await restore(false);
  await press('Connect');
  expect(text()).toContain('No answer');
  expect(m.saveAgain).not.toHaveBeenCalled();
});

it('every relay answered: it is connected and saved again without a question', async () => {
  await restore(true);
  expect(text()).not.toContain(QUESTION);
  expect(m.connect).toHaveBeenCalledTimes(1);
  expect(m.saveAgain).toHaveBeenCalledTimes(1);
});

it('the question opens above the wallet window, and Escape answers only the question', async () => {
  await restore(false);
  const question = document.querySelector<HTMLElement>('[aria-labelledby="uncertain-backup-title"]')!;
  const layer = Number(/(?:^|\s)z-\[?(\d+)\]?/.exec(question.parentElement!.className)?.[1]);
  // Modal.svelte's backdrop, which the wallet window sits in, is at 10000.
  expect(layer).toBeGreaterThan(10000);
  expect(get(walletModalSuspended)).toBe(true);

  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  await new Promise((r) => setTimeout(r));
  expect(text()).not.toContain(QUESTION);
  expect(get(walletModalOpen)).toBe(true);
  expect(get(walletModalSuspended)).toBe(false);
  expect(m.connect).not.toHaveBeenCalled();
});

it('says it is looking while the relays are asked', async () => {
  let answer: (v: null) => void = () => {};
  m.restore.mockReturnValue(new Promise((r) => (answer = r)));
  panel = new WalletPanel({ target: document.body });
  await new Promise((r) => setTimeout(r, 20)); // the backup is found
  await press('Restore');
  expect(text()).toContain('Looking for your backup');
  answer(null);
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r));
  expect(text()).not.toContain('Looking for your backup');
  expect(text()).toContain('No NWC backup found');
});

/** Restores while a slow relay hasn't answered. `say` is what it says in the end. */
async function restoreEarly() {
  let say: (v: 'there' | 'deleted' | 'replaced' | 'unsure') => void = () => {};
  m.restore.mockResolvedValue({
    connection: 'nostr+walletconnect://made-up',
    app: 'Sidecar',
    complete: false,
    later: new Promise((r) => (say = r)),
    newest: m.newest,
    saveAgain: m.saveAgain
  });
  panel = new WalletPanel({ target: document.body });
  await new Promise((r) => setTimeout(r, 20)); // the backup is found
  await press('Restore');
  expect(text()).toContain("We're still checking");
  return async (v: 'there' | 'deleted' | 'replaced' | 'unsure') => {
    say(v);
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r));
  };
}

it('the last relays answer and it was not deleted: it connects by itself', async () => {
  const say = await restoreEarly();
  expect(m.connect).not.toHaveBeenCalled();
  await say('there');
  expect(text()).not.toContain(QUESTION);
  expect(m.connect).toHaveBeenCalledTimes(1);
});

it('the last relays say it was deleted: it is not connected', async () => {
  const say = await restoreEarly();
  await say('deleted');
  expect(text()).not.toContain(QUESTION);
  expect(text()).toContain('has been deleted');
  expect(m.connect).not.toHaveBeenCalled();
});

it('the last relays never answer: the question stays, and says so', async () => {
  const say = await restoreEarly();
  await say('unsure');
  expect(text()).toContain(QUESTION);
  expect(text()).toContain("some relays didn't answer");
  expect(m.connect).not.toHaveBeenCalled();
});

it('after Cancel, a late answer connects nothing', async () => {
  const say = await restoreEarly();
  await press('Cancel');
  await say('there');
  expect(m.connect).not.toHaveBeenCalled();
});

it('after the wallet is closed, a late answer connects nothing', async () => {
  const say = await restoreEarly();
  panel.$destroy();
  await say('there');
  expect(m.connect).not.toHaveBeenCalled();
});

it('the last relays have a newer copy: that one is connected', async () => {
  m.newest.mockResolvedValue({ connection: 'nostr+walletconnect://newer', app: 'Sidecar', complete: true });
  const say = await restoreEarly();
  await say('replaced');
  expect(text()).not.toContain('has been deleted');
  expect(m.connect).toHaveBeenCalledTimes(1);
  expect(m.connect).toHaveBeenCalledWith(3, 'nostr+walletconnect://newer');
});

it('closed while it is still looking: what is found then connects nothing', async () => {
  for (const complete of [true, false]) {
    let answer: (v: object) => void = () => {};
    m.restore.mockReturnValue(new Promise((r) => (answer = r)));
    panel = new WalletPanel({ target: document.body });
  await new Promise((r) => setTimeout(r, 20)); // the backup is found
    await press('Restore');
    panel.$destroy();
    answer({
      connection: 'nostr+walletconnect://made-up',
      app: 'Sidecar',
      complete,
      ...(complete ? {} : { later: Promise.resolve('there') })
    });
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r));
  }
  expect(m.connect).not.toHaveBeenCalled();
});

const NEW_WALLET = 'Create new wallet?';
async function create() {
  panel = new WalletPanel({ target: document.body });
  await new Promise((r) => setTimeout(r, 20));
  await press('Create a new wallet');
}

it('a new wallet is made without a question when there is no backup', async () => {
  m.findSpark.mockResolvedValue({ backups: [], complete: true });
  await create();
  expect(text()).not.toContain(NEW_WALLET);
});

it("it doesn't ask about a backup nobody has found, and offers to look again", async () => {
  m.findSpark.mockResolvedValue({ backups: [], complete: false });
  vi.mocked(hasNwcBackupInNostr).mockResolvedValueOnce(null);
  panel = new WalletPanel({ target: document.body });
  await new Promise((r) => setTimeout(r, 20));
  expect(text()).toContain("Some relays didn't answer. Used a wallet here before? Check again");
  await press('Create a new wallet');
  expect(text()).not.toContain(NEW_WALLET);
});

it('pressed while it is still looking, it waits for the answer', async () => {
  let answer!: (v: object) => void;
  m.findSpark.mockReturnValue(new Promise((r) => (answer = r)));
  await create();
  expect(text()).toContain('Checking for a saved wallet');
  expect(text()).not.toContain(NEW_WALLET);
  answer({ backups: [{ walletId: '0123456789abcdef', createdAt: 1 }], complete: true });
  await new Promise((r) => setTimeout(r, 250));
  expect(text()).toContain('You have a wallet in your backups');
});

it('a new wallet can be opened without a backup, and home says there is none', async () => {
  vi.stubEnv('VITE_BREEZ_API_KEY', 'made-up');
  vi.mocked(hasNwcBackupInNostr).mockResolvedValueOnce(null as never);
  const made: Wallet = { id: 1, kind: 4, name: 'Spark', data: '0123456789abcdef', active: true };
  m.connect.mockImplementation(async () => {
    (wallets as Writable<Wallet[]>).set([made]);
    (activeWallet as Writable<Wallet | null>).set(made);
    return { success: true };
  });
  panel = new WalletPanel({ target: document.body });
  await new Promise((r) => setTimeout(r, 20));
  await press('Create a new wallet');
  await new Promise((r) => setTimeout(r, 50));
  expect(text()).toContain('Your wallet is ready');
  await press('Back up later');
  // Without an address on their profile nobody can zap them, so that is asked next.
  expect(text()).toContain('Get zapped for your recipes');
  await press('Not now');
  // The relays can't be asked here, but it was made a moment ago.
  await vi.waitFor(() => expect(text()).toContain('Not backed up'));
  // Opened again, where no relay answers: it is still known that this one was never backed up.
  panel.$destroy();
  panel = new WalletPanel({ target: document.body });
  await new Promise((r) => setTimeout(r, 300));
  expect(text()).toContain('Not backed up');
  expect(text()).toContain('Back up');
  // Removing it still asks about the phrase.
  document.querySelector<HTMLElement>('[title="Wallet settings"]')!.click();
  await new Promise((r) => setTimeout(r, 20));
  await press('Remove wallet');
  expect(text()).toContain('I saved the recovery phrase. Without it, the money in this wallet is lost.');
  const remove = [...document.querySelectorAll('button')].find((b) => b.textContent!.trim() === 'Remove')!;
  expect(remove.disabled).toBe(true);
  (wallets as Writable<Wallet[]>).set([]);
  (activeWallet as Writable<Wallet | null>).set(null);
  vi.unstubAllEnvs();
});

it("says nobody can zap them only when their profile has no address for certain", async () => {
  vi.mocked(hasNwcBackupInNostr).mockResolvedValue(null as never);
  const address = 'zoe@example.com';
  const nwc = `nostr+walletconnect://${'c'.repeat(64)}?relay=wss://x.example&secret=${'d'.repeat(64)}`;
  (ndk as unknown as Writable<object>).set({ fetchEvents: async () => new Set() });
  m.connected();
  let account = 'a';
  const home = async (profile: object | null, data: string) => {
    if (profile) m.zapProfile.mockResolvedValue(profile);
    else m.zapProfile.mockRejectedValue(new Error('timeout'));
    const wallet: Wallet = { id: 1, kind: 3, name: 'Hub', data, active: true };
    (wallets as Writable<Wallet[]>).set([wallet]);
    (activeWallet as Writable<Wallet | null>).set(wallet);
    panel = new WalletPanel({ target: document.body });
    // Another account signs in: its profile is read.
    account = account === 'a' ? 'b' : 'a';
    (userPublickey as unknown as Writable<string>).set(account.repeat(64));
    await new Promise((r) => setTimeout(r, 50));
    return text();
  };
  const YET = 'Not getting zaps';
  const none = { address: null, older: false, names: [] };
  const own = `${nwc}&lud16=${address}`;
  for (const [profile, data] of [
    [null, own], // relays didn't answer
    [{ ...none, address: 'zoe@other.com' }, own], // zaps go to another wallet
    [{ ...none, older: true }, own],
    [none, nwc] // this wallet has no address to give
  ] as const) {
    expect(await home(profile, data)).not.toContain(YET);
    panel.$destroy();
  }
  await home(none, own);
  expect(text()).toContain(YET);
  await press(YET);
  expect(text()).toContain(address);
  // The offer was for that wallet: it ends when another one pays.
  expect(text()).toContain('Turn on zaps');
  const other: Wallet = { id: 2, kind: 3, name: 'Second', data: own, active: true };
  (wallets as Writable<Wallet[]>).set([other]);
  (activeWallet as Writable<Wallet | null>).set(other);
  await new Promise((r) => setTimeout(r, 20));
  expect(text()).not.toContain('Turn on zaps');
  (wallets as Writable<Wallet[]>).set([]);
  (activeWallet as Writable<Wallet | null>).set(null);
});
