// @vitest-environment jsdom
/**
 * "Zap the team", the Cheffy page's zap and Marketplace purchases, paid from the
 * in-app wallet: a payment that may still go through is never offered again
 * (another try could pay twice), one that failed can be retried, and one that
 * went through isn't paid again by a second tap. These are the real screens, with
 * a made-up wallet; nothing here opens a connection.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get, type Writable } from 'svelte/store';
import type { SvelteComponent } from 'svelte';
import {
  PENDING_MESSAGE,
  completed,
  failed,
  pending,
  type PaymentResult
} from '$lib/wallet/paymentOutcome';

const m = vi.hoisted(() => ({
  sendPayment: vi.fn(),
  launchPayment: vi.fn(),
  notice: null as string | null,
  product: null as unknown
}));
const COOK = 'b'.repeat(64);

// Under Node, `svelte` is its server build, whose onMount does nothing; the Cheffy
// page is only ready after it.
// @ts-expect-error Svelte ships no types for this path.
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable({ getUser: () => ({ fetchProfile: async () => null }) }),
    userPublickey: writable('a'.repeat(64)),
    ndkReady: new Promise(() => {}),
    getCurrentRelays: () => []
  };
});
vi.mock('$lib/wallet/walletManager', () => ({ sendPayment: m.sendPayment }));
vi.mock('$lib/wallet/payer', async () => {
  const { writable } = await import('svelte/store');
  return { payer: writable('nwc'), paysInApp: writable(true), standInNotice: () => m.notice };
});
vi.mock('$lib/wallet', async () => {
  const { writable } = await import('svelte/store');
  return {
    activeWallet: writable({ id: 'w', kind: 3, name: 'Made up', active: true, data: '' }),
    getWalletKindName: () => 'NWC'
  };
});
vi.mock('$lib/lightningService', () => ({
  lightningService: { launchPayment: m.launchPayment }
}));
vi.mock('$lib/shipped/zap', () => ({
  requestTeamInvoice: async (amountSats: number) => ({ invoice: 'lnbc-made-up', amountSats })
}));
vi.mock('$lib/marketplace/products', () => ({
  parseProductEvent: () => m.product,
  getInvoiceFromLightningAddress: async () => ({ invoice: 'lnbc-made-up' })
}));

// Cheffy's zap sits under a recipe Cheffy wrote: a member, signed in, gets one.
vi.mock('$lib/stores/membershipStatus', async (original: () => Promise<object>) => {
  const { writable } = await import('svelte/store');
  return {
    ...(await original()),
    membershipStatusMap: writable({ ['a'.repeat(64)]: { active: true } }),
    queueMembershipLookup: vi.fn()
  };
});
vi.mock('$lib/auth/sessionReady', () => ({
  sessionReadyFor: async () => 'ready',
  whenAccountCanSign: async () => {}
}));
vi.mock('$lib/nip98', () => ({ signNip98AuthHeader: async () => 'Nostr made-up' }));

import PowZapButton from './pow/PowZapButton.svelte';
import ProductViewModal from './marketplace/ProductViewModal.svelte';
import PaymentActionPanel from './marketplace/PaymentActionPanel.svelte';
import ProductCard from './marketplace/ProductCard.svelte';
import MessageSellerModal from './marketplace/MessageSellerModal.svelte';
import CheffyPage from '../routes/cheffy/+page.svelte';
import { PRESS_WAIT_MS } from '$lib/deliberatePress';
import { ZAP_THANKS_TITLES } from '$lib/cheffy';
import { toasts } from '$lib/toast';
import { payer as madeUpPayer } from '$lib/wallet/payer';
import { createProductPaymentController } from '$lib/marketplace/productPayment';

const product = {
  id: 'jam',
  pubkey: COOK,
  title: 'Jam',
  price: 21,
  currency: 'SATS',
  images: [],
  status: 'active',
  category: 'other',
  lightningAddress: 'cook@example.com',
  paymentMethods: ['lightning']
} as never;

const payer = madeUpPayer as unknown as Writable<string>;
let open: SvelteComponent[] = [];
const text = () => document.body.textContent?.replace(/\s+/g, ' ') ?? '';
const button = (name: string | RegExp) =>
  [...document.querySelectorAll('button')].find((b) => {
    const label = (b.getAttribute('aria-label') ?? b.textContent ?? '').replace(/\s+/g, ' ').trim();
    return typeof name === 'string' ? label === name : name.test(label);
  });
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r));
};
/** The button, once it takes a press: a Pay button waits a moment first. */
const ready = (name: string | RegExp) =>
  vi.waitFor(
    () => {
      const b = button(name);
      expect(b, `the button ${name} in: ${text()}`).toBeTruthy();
      expect(b!.disabled || b!.hasAttribute('aria-disabled'), `${name} is off`).toBe(false);
      return b!;
    },
    { timeout: 3000 }
  );
async function press(name: string | RegExp) {
  (await ready(name)).click();
  await settle();
}
const answers = (...results: PaymentResult[]) => {
  for (const r of results) m.sendPayment.mockResolvedValueOnce(r);
};

beforeEach(() => {
  m.sendPayment.mockReset();
  m.launchPayment.mockReset();
  m.product = product;
  m.notice = null;
  toasts.set([]);
  Element.prototype.scrollIntoView = () => {}; // jsdom has none
  vi.stubGlobal('fetch', async (url: unknown) =>
    String(url) === '/api/zappy'
      ? Response.json({
          ok: true,
          output: '# Soup\n\n## Ingredients\n- water\n\n## Directions\n1. Boil.'
        })
      : new Response('{}', { status: 404 })
  );
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  for (const c of open) c.$destroy();
  open = [];
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

interface Screen {
  start(): Promise<void>;
  /** The buttons from the opened screen to the wallet; `again` after a failure. */
  pay: (string | RegExp)[];
  again: (string | RegExp)[];
  failed: string;
  paid: string[];
}
const screens: Record<string, Screen> = {
  'Zap the team': {
    async start() {
      open.push(new PowZapButton({ target: document.body }));
      await press(/Zap the team/);
    },
    pay: ['Zap 210 sats', 'Pay 210 sats'],
    again: ['Zap 210 sats', 'Pay 210 sats'],
    failed: "The payment didn't go through.",
    paid: ['Every sat goes back into the kitchen.']
  },
  "the Cheffy page's zap": {
    async start() {
      open.push(new CheffyPage({ target: document.body }));
      const field = await vi.waitFor(() => {
        const found = document.querySelector('textarea');
        expect(found, text()).toBeTruthy();
        return found!;
      });
      field.value = 'soup';
      field.dispatchEvent(new Event('input', { bubbles: true }));
      await settle();
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await press('Zap Cheffy');
    },
    pay: [/sats to Cheffy/],
    again: ['Try Again', /sats to Cheffy/],
    failed: 'Not enough sats',
    paid: ZAP_THANKS_TITLES
  },
  'a Marketplace product': {
    async start() {
      open.push(new ProductViewModal({ target: document.body, props: { open: true, product } }));
      await settle();
    },
    pay: [/^Pay /],
    again: ['Try Again', /^Pay /],
    failed: 'Not enough sats',
    paid: ['Payment sent!']
  },
  "a Marketplace product, from the seller's message window": {
    async start() {
      open.push(new MessageSellerModal({ target: document.body, props: { open: true, product } }));
      await settle();
    },
    pay: [/^Pay /],
    again: ['Try Again', /^Pay /],
    failed: 'Not enough sats',
    paid: ['Payment sent!']
  }
};
/** Every button that is about paying. */
const payButtons = () =>
  [...document.querySelectorAll('[role="dialog"] button, dialog button')].filter((b) =>
    /pay|zap|send .*sats|try again/i.test(b.textContent ?? '')
  ) as HTMLButtonElement[];

it("the Cheffy page's zap from a browser wallet: the address goes along, so an account change is noticed", async () => {
  payer.set('webln');
  try {
    answers(completed('made-up'));
    const { start, pay } = screens["the Cheffy page's zap"];
    await start();
    for (const b of pay) await press(b);
    expect(m.sendPayment).toHaveBeenCalledTimes(1);
    expect(m.sendPayment.mock.calls[0][0]).toBe('ZapCooking@getalby.com');
    expect(m.sendPayment.mock.calls[0][1].amount).toBeGreaterThan(0);
  } finally {
    payer.set('nwc');
  }
});

for (const [name, screen] of Object.entries(screens)) {
  describe(name, () => {
    const go = async (path: (string | RegExp)[]) => {
      for (const b of path) await press(b);
    };

    it('pending: says so, by the status and not the text, and offers no way to pay again', async () => {
      answers({ ...pending(), error: 'Something else' });
      await screen.start();
      await go(screen.pay);
      expect(m.sendPayment).toHaveBeenCalledTimes(1);
      expect(text()).toContain(PENDING_MESSAGE);
      expect(text()).not.toContain('Something else');
      expect(payButtons()).toHaveLength(0);
    });

    it('failed: says why, and can be tried again', async () => {
      answers(failed('Not enough sats'), pending());
      await screen.start();
      await go(screen.pay);
      expect(text()).toContain(screen.failed);
      expect(text()).not.toContain(PENDING_MESSAGE);
      await go(screen.again);
      expect(m.sendPayment).toHaveBeenCalledTimes(2);
      expect(text()).toContain(PENDING_MESSAGE);
    });

    it('two taps in a row, and a tap after it went through, pay once', async () => {
      m.sendPayment.mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 20));
        return completed('made-up');
      });
      await screen.start();
      await go(screen.pay.slice(0, -1));
      const last = await ready(screen.pay[screen.pay.length - 1]);
      last.click();
      last.click();
      await vi.waitFor(() =>
        expect(
          screen.paid.some((t) => text().includes(t)),
          text()
        ).toBe(true)
      );
      last.click();
      await settle();
      expect(m.sendPayment).toHaveBeenCalledTimes(1);
      expect(payButtons().filter((b) => !b.disabled)).toHaveLength(0);
    });
  });
}

describe('a Marketplace Pay button that has just appeared', () => {
  const inTop = (name: RegExp) => {
    const top = [...document.querySelectorAll('dialog')].pop();
    return [...(top?.querySelectorAll('button') ?? [])].find((b) =>
      name.test((b.textContent ?? '').replace(/\s+/g, ' ').trim())
    );
  };
  const pay = () => inTop(/^Pay /);
  /** A tap the way a finger makes it: the press starts and ends on the button. */
  const tap = async (b: HTMLElement) => {
    b.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    b.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    await settle();
  };
  /** Pay is there and on, but a tap now pays nothing. Once it's ready, one tap pays once. */
  const paysOnlyLater = async (before: number) => {
    await vi.waitFor(() => expect(pay()?.disabled).toBe(false));
    await tap(pay()!);
    expect(m.sendPayment).toHaveBeenCalledTimes(before);
    expect(pay()!.getAttribute('aria-disabled')).toBe('true');
    await vi.waitFor(() => expect(pay()!.hasAttribute('aria-disabled')).toBe(false), 3000);
    expect(m.sendPayment).toHaveBeenCalledTimes(before);
    answers(completed('made-up'));
    await tap(pay()!);
    expect(m.sendPayment).toHaveBeenCalledTimes(before + 1);
    expect(text()).toContain('Payment sent!');
  };

  const states: Record<string, PaymentResult | 'sending' | null> = {
    unpaid: null,
    sending: 'sending',
    pending: pending(),
    paid: completed('made-up')
  };
  for (const [state, answer] of Object.entries(states))
    it(`double tap on "Message seller", ${state}: pays nothing more`, async () => {
      open.push(new ProductCard({ target: document.body, props: { event: { id: 'e' } as never } }));
      document.querySelector<HTMLElement>('.product-card')!.click();
      await settle();
      if (answer) {
        m.sendPayment.mockImplementationOnce(() =>
          answer === 'sending' ? new Promise(() => {}) : Promise.resolve(answer)
        );
        await press(/^Pay /);
      }
      const before = answer ? 1 : 0;
      expect(m.sendPayment).toHaveBeenCalledTimes(before);

      const productWindow = [...document.querySelectorAll('dialog')].pop();
      await tap(inTop(/^Message seller/)!);
      expect([...document.querySelectorAll('dialog')].pop()).not.toBe(productWindow);
      await paysOnlyLater(before);
    });

  for (const [name, Window] of Object.entries({ ProductViewModal, MessageSellerModal })) {
    it(`double tap on "Try Again" pays nothing more (${name})`, async () => {
      answers(failed('Not enough sats'));
      open.push(new Window({ target: document.body, props: { open: true, product } }));
      await press(/^Pay /);
      await tap(inTop(/^Try Again$/)!);
      await paysOnlyLater(1);
    });
  }

  it('waits again when a slow address lookup turns it on', async () => {
    const onPay = vi.fn();
    const target = document.body.appendChild(document.createElement('dialog'));
    const panel = new PaymentActionPanel({
      target,
      props: {
        canInstantBuy: true,
        paymentState: 'idle',
        paymentLabel: '21 sats',
        resolvingLightning: true
      }
    });
    open.push(panel);
    panel.$on('pay', onPay);
    await new Promise((r) => setTimeout(r, PRESS_WAIT_MS + 100));
    expect(target.querySelector('button')?.disabled).toBe(true);
    panel.$set({ resolvingLightning: false, resolvedLightningAddress: 'cook@example.com' });
    await settle();
    expect(pay()?.disabled).toBe(false);
    await tap(pay()!);
    expect(onPay).not.toHaveBeenCalled();
    expect(pay()?.getAttribute('aria-disabled')).toBe('true');
    await vi.waitFor(() => expect(pay()!.hasAttribute('aria-disabled')).toBe(false), 3000);
    await tap(pay()!);
    expect(onPay).toHaveBeenCalledTimes(1);
  });
});

describe('a Marketplace purchase', () => {
  const buy = async (result: PaymentResult) => {
    answers(result);
    const payment = createProductPaymentController();
    payment.sync(product, true);
    await settle();
    const onSuccess = vi.fn();
    await payment.handlePayment(product, { onSuccess });
    return { payment, onSuccess };
  };

  it("doesn't count as paid while it is pending", async () => {
    const { payment, onSuccess } = await buy(pending());
    expect(get(payment.paymentState)).toBe('pending');
    expect(onSuccess).not.toHaveBeenCalled();
    await payment.handlePayment(product, { onSuccess });
    expect(m.sendPayment).toHaveBeenCalledTimes(1);
  });

  it('counts as paid once, when it went through', async () => {
    const { payment, onSuccess } = await buy(completed('made-up'));
    await payment.handlePayment(product, { onSuccess });
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(m.sendPayment).toHaveBeenCalledTimes(1);
  });

  it('says so before another wallet pays than the one they picked', async () => {
    m.notice = "Sidecar isn't available, so your Spark wallet is paying.";
    let before: string[] = [];
    m.sendPayment.mockImplementationOnce(async () => {
      before = get(toasts).map((t) => t.message);
      return completed('made-up');
    });
    const payment = createProductPaymentController();
    payment.sync(product, true);
    await settle();
    await payment.handlePayment(product);
    expect(before).toEqual([m.notice]);
  });

  it('says nothing when the one they picked pays', async () => {
    await buy(completed('made-up'));
    expect(get(toasts)).toEqual([]);
  });

  it('starts fresh once its window has closed', async () => {
    const { payment } = await buy(pending());
    payment.sync(product, false);
    expect(get(payment.paymentState)).toBe('idle');
  });
});
