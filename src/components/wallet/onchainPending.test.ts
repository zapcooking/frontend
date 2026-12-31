// @vitest-environment jsdom
/**
 * The real Send screen while nobody knows what happened to an on-chain payment:
 * after closing it, a reload and a wallet switch. Made-up wallet, no network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tick, type SvelteComponent } from 'svelte';
import { get, type Writable } from 'svelte/store';
import { PENDING_MESSAGE } from '$lib/wallet/paymentOutcome';
import { DAY, HOUR, MINUTE, madeUpWallet } from '../../test/madeUpOnchainWallet';

const m = vi.hoisted(() => ({
  made: null as unknown as ReturnType<typeof import('../../test/madeUpOnchainWallet').madeUpWallet>,
  connected: true,
  sendPayment: vi.fn()
}));

// As in a browser: without this, onMount does nothing here.
// @ts-expect-error Svelte's internals have no types.
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable({}),
    userPublickey: writable('a'.repeat(64)),
    ndkReady: new Promise(() => {})
  };
});
vi.mock('$lib/spark', async (original: () => Promise<object>) => {
  const { writable } = await import('svelte/store');
  return {
    ...(await original()),
    walletInitialized: writable(true),
    onchainWallet: async () => {
      if (!m.connected) throw new Error('not connected');
      return m.made.wallet;
    },
    prepareOnchainSend: (address: string, sats: number) => m.made.wallet.prepare(address, sats),
    listUnclaimedDeposits: async () => []
  };
});
vi.mock('$lib/wallet/walletManager', async () => {
  const { writable } = await import('svelte/store');
  type Row = { id: string };
  const pendingTransactions = writable<Row[]>([]);
  return {
    sendPayment: m.sendPayment,
    refreshBalance: vi.fn(async () => {}),
    getPaymentHistory: vi.fn(async () => ({ transactions: [], hasMore: false })),
    ensurePendingTransactionsLoaded: vi.fn(),
    connectWallet: vi.fn(),
    disconnectWallet: vi.fn(),
    createInvoice: vi.fn(),
    lookupInvoice: vi.fn(),
    isValidNwcUrl: () => false,
    addPendingTransaction: (tx: Row) =>
      pendingTransactions.update((all) => [{ ...tx, status: 'pending' }, ...all]),
    updatePendingTransaction: (id: string, change: object) =>
      pendingTransactions.update((all) =>
        all.map((tx) => (tx.id === id ? { ...tx, ...change } : tx))
      ),
    removePendingTransaction: (id: string) =>
      pendingTransactions.update((all) => all.filter((tx) => tx.id !== id)),
    reconcilePendingWithHistory: () => ({ migrate: [], remove: [] }),
    pendingTransactions,
    transactionsNeedRefresh: writable(false)
  };
});
vi.mock('$lib/wallet', async () => {
  const { writable } = await import('svelte/store');
  const wallet = { id: 1, kind: 4, name: 'Made up', active: true, data: '' };
  return {
    wallets: writable([wallet]),
    activeWallet: writable(wallet),
    walletBalance: writable(100000n),
    walletConnected: writable(true),
    walletLoading: writable(false),
    balanceVisible: writable(true),
    getWalletKindName: () => 'Spark',
    setActiveWallet: vi.fn(),
    toggleBalanceVisibility: vi.fn(),
    removeWallet: vi.fn(),
    fingerprintWalletData: () => 'x'
  };
});

import { activeWallet as madeUpActive } from '$lib/wallet';
import { pendingTransactions } from '$lib/wallet/walletManager';
import { walletModalOpen } from '$lib/wallet/walletModalStore';
import { UNSETTLED_PREFIX } from '$lib/wallet/onchainSend';
import { clearAccountLocalStorage } from '$lib/sessionCleanup';
import WalletPanel from './WalletPanel.svelte';

const ADDRESS = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';
const activeWallet = madeUpActive as unknown as Writable<{ id: number; kind: number }>;
const NEW = 'Start a new payment';
let panel: SvelteComponent | null = null;
const clock = {
  get now() {
    return Date.now();
  }
};
const text = () => document.body.textContent?.replace(/\s+/g, ' ') ?? '';
const button = (name: string) =>
  [...document.querySelectorAll('button')].find(
    (b) =>
      (b.getAttribute('aria-label') ?? b.textContent ?? '').replace(/\s+/g, ' ').trim() === name
  );
const settle = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r));
};
async function press(name: string) {
  expect(button(name), `the button ${name} in: ${text()}`).toBeTruthy();
  button(name)!.click();
  await settle();
}
async function type(selector: string, value: string) {
  const field = document.querySelector<HTMLInputElement>(selector)!;
  field.value = value;
  field.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
}
async function openPage() {
  panel?.$destroy();
  document.body.innerHTML = '';
  panel = new WalletPanel({ target: document.body });
  await settle();
}
async function enter() {
  await type('textarea', ADDRESS);
  await type('input[placeholder="Enter amount in sats"]', '10000');
}
async function pay() {
  await press('Send');
  await enter();
  await press('Get Fee Quote');
  await press('Continue');
  await press('Confirm Send');
}
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const rows = () => get(pendingTransactions) as { unsettled?: boolean; status: string }[];
const kept = () => Object.keys(localStorage).filter((k) => k.startsWith(UNSETTLED_PREFIX));

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 });
  const held = new Set<string>();
  vi.stubGlobal('navigator', {
    ...navigator,
    userAgent: 'test',
    locks: {
      request: async (name: string, _: object, work: (lock: object | null) => unknown) => {
        if (held.has(name)) return work(null);
        held.add(name);
        try {
          return await work({});
        } finally {
          held.delete(name);
        }
      }
    }
  });
  localStorage.clear();
  pendingTransactions.set([]);
  activeWallet.set({ id: 1, kind: 4 });
  m.made = madeUpWallet(clock);
  m.connected = true;
  m.sendPayment.mockReset();
  walletModalOpen.set(true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  await openPage();
});
afterEach(() => {
  panel?.$destroy();
  panel = null;
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('a payment that answers pending is sent', async () => {
  m.made.outcome = 'answers pending';
  await pay();
  expect(text()).toContain('On-chain payment sent!');
  expect(text()).not.toContain(PENDING_MESSAGE);
  expect(rows()).toMatchObject([{ status: 'completed', unsettled: false, txid: 'tx-1' }]);
  expect(kept()).toEqual([]);
});

it('a payment that answers failed says so, and another one can start', async () => {
  m.made.outcome = 'answers failed';
  await pay();
  expect(text()).toContain('The on-chain payment failed. You can start a new one.');
  expect(text()).not.toContain('On-chain payment sent!');
  expect(rows()).toEqual([]);
  expect(button('Get Fee Quote')?.disabled).toBe(false);
});

it('an error before anything was sent is shown, and it can be tried again', async () => {
  m.made.outcome = new Error('Invalid input: The onchain fee rose to 300 sats.');
  await pay();
  expect(text()).toContain('The onchain fee rose');
  expect(text()).not.toContain(PENDING_MESSAGE);
  expect(rows()).toEqual([]);
  m.made.outcome = 'answers';
  await press('Confirm Send');
  expect(text()).toContain('On-chain payment sent!');
});

it('an answer lost after the money left: found at once, and shown as sent', async () => {
  m.made.outcome = 'leaves, then an error';
  await pay();
  expect(text()).toContain('On-chain payment sent!');
  expect(m.made.started.size).toBe(1);
  expect(rows()).toMatchObject([{ status: 'completed' }]);
});

describe('nobody knows what happened', () => {
  beforeEach(async () => {
    m.made.outcome = 'leaves unlisted, then an error';
    await pay();
  });
  /** Everything that could pay, pressed. */
  async function nothingPays() {
    for (const name of ['Get Fee Quote', 'Continue', 'Confirm Send']) button(name)?.click();
    await settle();
    expect(m.made.asked).toHaveLength(1);
  }

  it('says so, keeps its row, and starts nothing new', async () => {
    expect(text()).toContain(PENDING_MESSAGE);
    expect(text()).toContain('Lightning payments and receiving still work.');
    expect(rows()).toMatchObject([
      { status: 'pending', unsettled: true, sdkPaymentId: m.made.asked[0].key }
    ]);
    await enter();
    expect(button('Get Fee Quote')).toBeUndefined();
    expect(button(NEW)).toBeUndefined();
    await nothingPays();
  });

  for (const [name, away] of [
    [
      'closing and opening it',
      async () => {
        await press('Back to wallet');
        await press('Send');
      }
    ],
    [
      'a reload',
      async () => {
        await openPage();
        await press('Send');
      }
    ],
    [
      'another wallet and back',
      async () => {
        const [mine, wallet] = [m.made, get(activeWallet)];
        m.made = madeUpWallet(clock, 'wallet-b');
        activeWallet.set({ ...wallet, id: 2 });
        await settle();
        expect(text()).not.toContain(PENDING_MESSAGE);
        expect(kept()).toHaveLength(1);
        m.made = mine;
        activeWallet.set(wallet);
        await settle();
      }
    ],
    [
      'logging out and adding the wallet again',
      async () => {
        clearAccountLocalStorage();
        pendingTransactions.set([]);
        activeWallet.set({ ...get(activeWallet), id: 3 });
        await openPage();
        await press('Send');
        expect(rows()).toMatchObject([{ unsettled: true, walletId: 3 }]);
      }
    ]
  ] as [string, () => Promise<void>][])
    it(`the same after ${name}`, async () => {
      await away();
      expect(text()).toContain(PENDING_MESSAGE);
      await enter();
      await nothingPays();
      expect(rows()).toHaveLength(1);
    });

  it('checks nothing in a wallet that was connected meanwhile', async () => {
    const other = madeUpWallet(clock, 'wallet-b');
    const sync = vi.spyOn(other.wallet, 'sync');
    m.made = other;
    await press('Check again');
    await press('Try again');
    expect(sync).not.toHaveBeenCalled();
    expect(other.prepared).toEqual([]);
    expect(kept()).toHaveLength(1);
    expect(text()).toContain(PENDING_MESSAGE);
  });

  it('is not shown for another wallet that is not connected yet', async () => {
    m.connected = false;
    activeWallet.set({ ...get(activeWallet), id: 2 });
    await settle();
    expect(text()).not.toContain(PENDING_MESSAGE);
    expect(kept()).toHaveLength(1);
  });

  it('Lightning still pays', async () => {
    m.sendPayment.mockResolvedValue({ success: true, status: 'completed' });
    await type('textarea', 'lnbc1madeup');
    await press('Send Payment');
    expect(m.sendPayment).toHaveBeenCalledTimes(1);
  });

  it('trying again shows the fee, and repeats the same payment', async () => {
    m.made.fee = 321;
    m.made.outcome = 'answers';
    await press('Try again');
    expect(text()).toContain('10,000 sats + 321 sats network fee');
    expect(m.made.asked).toHaveLength(1);
    await press('Confirm');
    expect(text()).toContain('On-chain payment sent!');
    expect(m.made.asked[1]).toEqual(m.made.asked[0]);
    expect(m.made.started.size).toBe(1);
    expect(kept()).toEqual([]);
  });

  it('after 8 days, a new one needs the stronger yes', async () => {
    later(8 * DAY);
    await press('Check again');
    await press(NEW);
    expect(text()).toContain('a new one could pay twice');
    await press('Keep waiting');
    expect(kept()).toHaveLength(1);
    await press(NEW);
    await press(NEW);
    expect(kept()).toEqual([]);
    expect(rows()).toEqual([]);
    expect(text()).not.toContain(PENDING_MESSAGE);
  });
});

it('a payment that never started: a new one after an hour and two checks', async () => {
  m.made.outcome = 'never starts';
  await pay();
  later(HOUR);
  await press('Check again');
  expect(button(NEW)).toBeUndefined();
  later(10 * MINUTE);
  await press('Check again');
  await press(NEW);
  expect(text()).toContain("your balance doesn't either");
  expect(kept()).toHaveLength(1);
  await press(NEW);
  expect(kept()).toEqual([]);
  await enter();
  expect(button('Get Fee Quote')?.disabled).toBe(false);
});

it('a payment from the USD balance offers no other try', async () => {
  m.made.fromUsd = true;
  m.made.outcome = 'never starts';
  await pay();
  expect(text()).toContain("This payment uses your USD balance, so it can't be tried again.");
  expect(button('Try again')).toBeUndefined();
  expect(button('Check again')).toBeTruthy();
});

it('settled in another tab: it goes here too, without checking each other forever', async () => {
  m.made.outcome = 'leaves unlisted, then an error';
  await pay();
  const [key] = kept();
  const sync = vi.spyOn(m.made.wallet, 'sync');
  window.dispatchEvent(new StorageEvent('storage', { key }));
  await settle();
  expect(text()).toContain(PENDING_MESSAGE);
  // Looking at the record again asks the wallet nothing, so two tabs can't keep each other busy.
  expect(sync).not.toHaveBeenCalled();
  localStorage.removeItem(key);
  window.dispatchEvent(new StorageEvent('storage', { key }));
  await settle();
  expect(text()).not.toContain(PENDING_MESSAGE);
  expect(rows()).toMatchObject([{ unsettled: false }]);
});
