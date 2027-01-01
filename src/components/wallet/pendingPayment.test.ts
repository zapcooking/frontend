// @vitest-environment jsdom
/**
 * A payment that may still go through is never offered again: another try could
 * pay twice. One that failed can be retried, and one that went through can't be
 * paid again while the screen is still closing. These are the real screens, with a
 * made-up wallet; nothing here opens a connection.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bech32 } from 'bech32';
import { tick, type SvelteComponent } from 'svelte';
import {
  PENDING_MESSAGE,
  completed,
  failed,
  pending,
  type PaymentResult
} from '$lib/wallet/paymentOutcome';

const m = vi.hoisted(() => ({ sendPayment: vi.fn(), requestInvoice: vi.fn(), msats: 21_000 }));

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
    sendPayment: m.sendPayment,
    refreshBalance: vi.fn(async () => {}),
    getPaymentHistory: vi.fn(async () => ({ transactions: [], hasMore: false })),
    ensurePendingTransactionsLoaded: vi.fn(),
    connectWallet: vi.fn(),
    disconnectWallet: vi.fn(),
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
  return { payer: writable('nwc'), paysInApp: writable(true), payWithWallet: vi.fn(), payWithOutside: vi.fn(), settlePayer: vi.fn() };
});
vi.mock('$lib/wallet', async () => {
  const { writable } = await import('svelte/store');
  const wallet = { id: 'w', kind: 3, name: 'Made up', active: true, data: '' };
  return {
    wallets: writable([wallet]),
    activeWallet: writable(wallet),
    walletBalance: writable(1000n),
    walletConnected: writable(true),
    walletLoading: writable(false),
    balanceVisible: writable(true),
    toggleBalanceVisibility: vi.fn(),
    removeWallet: vi.fn()
  };
});
vi.mock('$lib/clink/nofferClient', () => ({ requestInvoice: m.requestInvoice }));
vi.mock('$lib/invoiceAmount', async (original: () => Promise<object>) => ({
  ...(await original()),
  invoiceMsats: () => m.msats,
  invoiceFor: (_: number, invoice: string) => invoice
}));

import { PRESS_WAIT_MS } from '$lib/deliberatePress';
import { walletModalOpen } from '$lib/wallet/walletModalStore';
import WalletPanel from './WalletPanel.svelte';
import NofferPayModal from '../clink/NofferPayModal.svelte';

const HEX = new Uint8Array(32).fill(7);
/** A fixed offer for 21 sats. */
const OFFER = bech32.encode(
  'noffer',
  bech32.toWords(
    new Uint8Array(
      [
        [0, HEX],
        [1, new TextEncoder().encode('wss://relay.example')],
        [2, new TextEncoder().encode('tip')],
        [3, new Uint8Array([0])],
        [4, new Uint8Array([0, 0, 0, 21])]
      ].flatMap(([type, value]) => [
        type as number,
        (value as Uint8Array).length,
        ...(value as Uint8Array)
      ])
    )
  ),
  5000
);

let open: SvelteComponent[] = [];
const text = () => document.body.textContent?.replace(/\s+/g, ' ') ?? '';
const button = (name: string | RegExp) =>
  [...document.querySelectorAll('button')].find((b) => {
    const label = (b.getAttribute('aria-label') ?? b.textContent ?? '').replace(/\s+/g, ' ').trim();
    return typeof name === 'string' ? label === name : name.test(label);
  });
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r));
};
async function press(name: string | RegExp) {
  const b = button(name);
  expect(b, `the button ${name} in: ${text()}`).toBeTruthy();
  b!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  b!.click();
  await settle();
}
async function type(selector: string, value: string) {
  const field = document.querySelector<HTMLInputElement>(selector)!;
  field.value = value;
  field.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
}
const answers = (...results: PaymentResult[]) => {
  for (const r of results) m.sendPayment.mockResolvedValueOnce(r);
};

beforeEach(() => {
  m.msats = 21_000;
  walletModalOpen.set(true);
  m.sendPayment.mockReset();
  m.requestInvoice.mockReset().mockResolvedValue({ bolt11: 'lnbc-made-up' });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  for (const c of open) c.$destroy();
  open = [];
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

const screens = {
  "the wallet's Send screen, a Lightning address": {
    async start() {
      open.push(new WalletPanel({ target: document.body }));
      await settle();
      await press('Send');
      await type('textarea', 'cook@example.com');
      await type('input[placeholder="Enter amount in sats"]', '21');
    },
    pay: 'Send Payment',
    again: 'Send Payment'
  },
  "the wallet's Send screen, an offer": {
    async start() {
      open.push(new WalletPanel({ target: document.body }));
      await settle();
      await press('Send');
      await type('textarea', OFFER);
    },
    pay: 'Pay Offer',
    again: 'Pay Offer'
  },
  'the offer window': {
    async start() {
      open.push(
        new NofferPayModal({ target: document.body, props: { open: true, noffer: OFFER } })
      );
      await settle();
    },
    pay: /Pay with my wallet/,
    again: 'Try Again'
  }
};

for (const [name, screen] of Object.entries(screens)) {
  describe(name, () => {
    const usable = () => {
      const b = button(screen.again);
      return !!b && !b.disabled;
    };

    it('pending: says so, and offers no way to pay again', async () => {
      answers(pending());
      await screen.start();
      await press(screen.pay);
      expect(m.sendPayment).toHaveBeenCalledTimes(1);
      expect(text()).toContain(PENDING_MESSAGE);
      expect(usable()).toBe(false);
      for (const b of document.querySelectorAll('button'))
        if (/pay|send|try again/i.test(b.textContent ?? '')) b.click();
      await settle();
      expect(m.sendPayment).toHaveBeenCalledTimes(1);
    });

    it('goes by the status, not by the text', async () => {
      answers({ ...pending(), error: 'Something else' });
      await screen.start();
      await press(screen.pay);
      expect(text()).toContain(PENDING_MESSAGE);
      expect(text()).not.toContain('Something else');
      expect(usable()).toBe(false);
    });

    it('failed: says why, and can be tried again', async () => {
      answers(failed('Not enough sats'), pending());
      await screen.start();
      await press(screen.pay);
      expect(text()).toContain('Not enough sats');
      expect(text()).not.toContain(PENDING_MESSAGE);
      expect(usable()).toBe(true);
      await press(screen.again);
      if (screen.again !== screen.pay) await press(screen.pay);
      expect(m.sendPayment).toHaveBeenCalledTimes(2);
      expect(text()).toContain(PENDING_MESSAGE);
      expect(text()).not.toContain('Not enough sats');
    });

    if (!name.includes('address'))
      it('pending after a yes to another amount: the same', async () => {
        m.msats = 30_000;
        answers(pending());
        await screen.start();
        await press(screen.pay);
        expect(m.sendPayment).not.toHaveBeenCalled();
        await new Promise((r) => setTimeout(r, PRESS_WAIT_MS + 50));
        await press('Pay 30 sats');
        expect(m.sendPayment).toHaveBeenCalledTimes(1);
        expect(text()).toContain(PENDING_MESSAGE);
        expect(usable()).toBe(false);
        expect(button('Pay 30 sats')).toBeUndefined();
      });
  });
}

describe("the wallet's Send screen while a payment is pending", () => {
  it('locks its fields, and is ready for another payment once it is opened again', async () => {
    answers(pending());
    const screen = screens["the wallet's Send screen, a Lightning address"];
    await screen.start();
    await press(screen.pay);
    const fields = [...document.querySelectorAll<HTMLInputElement>('textarea, input')];
    expect(fields).toHaveLength(3);
    expect(fields.every((f) => f.disabled)).toBe(true);
    expect(button('Scan QR code')?.disabled).toBe(true);
    await press('Activity');
    await press('Send');
    expect(text()).not.toContain(PENDING_MESSAGE);
    expect(document.querySelector('textarea')?.disabled).toBe(false);
  });
});

it('the Send screen stays until its payment has an answer', async () => {
  let answer: (r: PaymentResult) => void = () => {};
  m.sendPayment.mockReturnValueOnce(new Promise((r) => (answer = r)));
  const screen = screens["the wallet's Send screen, a Lightning address"];
  await screen.start();
  await press(screen.pay);
  expect(button('Activity')?.disabled).toBe(true);
  expect(button('Wallet settings')?.disabled).toBe(true);
  answer({ status: 'failed', success: false, error: 'No route' } as PaymentResult);
  await settle();
  expect(text()).toContain('No route');
  expect(button('Activity')?.disabled).toBe(false);
});

describe("the wallet's Send screen after a payment went through", () => {
  for (const name of [
    "the wallet's Send screen, a Lightning address",
    "the wallet's Send screen, an offer"
  ] as const)
    it(`${name}: a second tap pays nothing, and the next payment starts fresh`, async () => {
      const screen = screens[name];
      m.sendPayment.mockResolvedValue(completed('made-up'));
      await screen.start();
      await press(screen.pay);
      expect(text()).toContain('Payment sent successfully!');
      await press(screen.pay);
      expect(m.sendPayment).toHaveBeenCalledTimes(1);
      expect(button(screen.pay)?.disabled).toBe(true);

      // The screen closes by itself; opened again, it takes another payment.
      await vi.waitFor(() => expect(button(screen.pay)).toBeUndefined(), 3000);
      await press('Send');
      expect(text()).not.toContain('Payment sent successfully!');
      await type('textarea', OFFER);
      await press('Pay Offer');
      expect(m.sendPayment).toHaveBeenCalledTimes(2);
    });
});
