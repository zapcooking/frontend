/**
 * Every place that asks for an invoice for a chosen amount: the right one is
 * paid once, and any other never reaches a wallet or a payment window.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

const m = vi.hoisted(() => ({
  sendPayment: vi.fn(),
  launchPayment: vi.fn(),
  requestInvoice: vi.fn(),
  inApp: true
}));

vi.mock('$app/environment', () => ({ browser: false }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable({}),
    ndkReady: Promise.resolve(),
    userPublickey: writable('f'.repeat(64)),
    standardRelays: []
  };
});
vi.mock('./authManager', () => ({ AuthManager: class {}, getAuthManager: () => ({}) }));
vi.mock('./profileResolver', () => ({ resolveProfileByPubkey: async () => null }));
vi.mock('$lib/nip89', () => ({ addClientTagToEvent: vi.fn(), ensureClientTag: (t: unknown) => t }));
vi.mock('$lib/currencyConversion', () => ({ convertToSats: async (price: number) => price }));
vi.mock('$lib/wallet', async () => {
  const { readable } = await import('svelte/store');
  return {
    activeWallet: readable(null, (set) => set((m.inApp ? { kind: 3 } : null) as never))
  };
});
vi.mock('$lib/wallet/walletManager', () => ({ sendPayment: m.sendPayment }));
vi.mock('$lib/lightningService', () => ({
  lightningService: { launchPayment: m.launchPayment }
}));
vi.mock('$lib/clink/nofferClient', () => ({ requestInvoice: m.requestInvoice }));

import NDK, { NDKPrivateKeySigner } from '@nostr-dev-kit/ndk';
import { INVOICE_AMOUNT_MESSAGE, InvoiceAmountError } from './invoiceAmount';
import { fetchLightningAddressInvoice } from './lightningAddressInvoice';
import { createProductPaymentController } from './marketplace/productPayment';
import { runInAppZap } from './wallet/inAppZap';
import { payOffer, payOfferInvoice, formatOfferSats } from './clink/payOffer';
import type { NofferData } from './clink/types';
import { ZapManager } from './zapManager';
import { ASKED_MSATS, makeInvoice, RIGHT_INVOICE, WRONG_INVOICES } from '../test/fixtures/invoices';

const SATS = ASKED_MSATS / 1000;
const COOK = '669ebbcccf409ee0467a33660ae88fd17e5379e646e41d7c236ff4963f3c36b6';
const PAID = { success: true, status: 'completed', preimage: 'p' };

/** A Lightning address whose server answers with `invoice`. */
function serverAnswers(invoice: unknown) {
  const fetched = vi.fn(async (input: unknown) => {
    const url = decodeURIComponent(String(input));
    return Response.json(
      /[?&]amount=/.test(url)
        ? { pr: invoice }
        : {
            tag: 'payRequest',
            callback: 'https://pay.example/callback',
            minSendable: 1000,
            maxSendable: 1_000_000_000,
            metadata: '[]'
          }
    );
  });
  vi.stubGlobal('fetch', fetched);
  return fetched;
}

beforeEach(() => {
  m.inApp = true;
  m.sendPayment.mockReset().mockResolvedValue(PAID);
  m.launchPayment.mockReset().mockResolvedValue({ setPaid: vi.fn() });
  m.requestInvoice.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a zap', () => {
  async function zapInvoice(amount = ASKED_MSATS) {
    const manager = new ZapManager(new NDK({ signer: NDKPrivateKeySigner.generate() }));
    const request = await manager.createZapRequest({
      pubkey: COOK,
      amount,
      relays: ['wss://relay.example']
    });
    const pay = {
      callback: 'https://pay.example/callback',
      minSendable: 0,
      maxSendable: 1_000_000_000,
      metadata: '[]',
      nostrPubkey: COOK,
      allowsNostr: true
    };
    return manager.getZapInvoice(pay, request, amount);
  }

  for (const where of ['the website', 'the packaged app']) {
    describe(`in ${where}`, () => {
      beforeEach(() => {
        const native = where === 'the packaged app';
        vi.stubGlobal('window', { Capacitor: { isNativePlatform: () => native } });
      });

      it('gets the invoice it asked for', async () => {
        const fetched = serverAnswers(RIGHT_INVOICE);
        expect((await zapInvoice()).pr).toBe(RIGHT_INVOICE);
        expect(String(fetched.mock.calls[0][0]).startsWith('/api/lnurl')).toBe(
          where === 'the website'
        );
      });

      for (const [what, invoice] of WRONG_INVOICES) {
        it(`refuses: ${what}`, async () => {
          const fetched = serverAnswers(invoice);
          await expect(zapInvoice()).rejects.toThrow(
            invoice === '' ? /No invoice/ : INVOICE_AMOUNT_MESSAGE
          );
          expect(fetched).toHaveBeenCalledTimes(1);
        });
      }
    });
  }

  it('asks nobody for an invoice without an amount', async () => {
    const fetched = serverAnswers(RIGHT_INVOICE);
    await expect(zapInvoice(0)).rejects.toBeInstanceOf(InvoiceAmountError);
    expect(fetched).not.toHaveBeenCalled();
  });

  it('from the zap dialog: a refused invoice is never paid, and it says why', async () => {
    serverAnswers(makeInvoice('21m'));
    const onCompleted = vi.fn();
    const outcome = await runInAppZap({
      availability: () => 'ready',
      ensureReady: async () => true,
      createInvoice: async () => (await zapInvoice()).pr,
      pay: m.sendPayment,
      onCompleted
    });
    expect(outcome).toEqual({ kind: 'error', message: INVOICE_AMOUNT_MESSAGE });
    expect(m.sendPayment).not.toHaveBeenCalled();
    expect(onCompleted).not.toHaveBeenCalled();
  });
});

describe('a marketplace purchase', () => {
  async function buy(price = SATS) {
    const controller = createProductPaymentController();
    const product = {
      price,
      currency: 'SATS',
      title: 'Jam',
      pubkey: COOK,
      lightningAddress: 'cook@pay.example'
    };
    controller.sync(product as never, true);
    await vi.waitFor(() => expect(get(controller.resolvedLightningAddress)).toBeTruthy());
    await controller.handlePayment(product as never);
    return { state: get(controller.paymentState), error: get(controller.paymentError) };
  }

  it('pays the invoice it asked for', async () => {
    serverAnswers(RIGHT_INVOICE);
    expect((await buy()).state).toBe('success');
    expect(m.sendPayment).toHaveBeenCalledTimes(1);
    expect(m.sendPayment.mock.calls[0][0]).toBe(RIGHT_INVOICE);
  });

  for (const inApp of [true, false]) {
    for (const [what, invoice] of WRONG_INVOICES) {
      it(`refuses ${inApp ? 'in the app' : 'with another wallet'}: ${what}`, async () => {
        m.inApp = inApp;
        serverAnswers(invoice);
        expect((await buy()).state).toBe('error');
        expect(m.sendPayment).not.toHaveBeenCalled();
        expect(m.launchPayment).not.toHaveBeenCalled();
      });
    }
  }
});

describe('a Cheffy tip with another wallet', () => {
  it('gets the invoice it asked for', async () => {
    serverAnswers(RIGHT_INVOICE);
    expect(await fetchLightningAddressInvoice('cheffy@pay.example', ASKED_MSATS)).toBe(
      RIGHT_INVOICE
    );
  });
  for (const [what, invoice] of WRONG_INVOICES) {
    it(`refuses: ${what}`, async () => {
      serverAnswers(invoice);
      await expect(
        fetchLightningAddressInvoice('cheffy@pay.example', ASKED_MSATS)
      ).rejects.toThrow();
    });
  }
});

describe('an offer', () => {
  const offer = (over: Partial<NofferData> = {}): NofferData => ({
    pubkey: COOK,
    relay: 'wss://relay.example',
    offerId: 'jam',
    pricingType: 'fixed',
    price: SATS,
    ...over
  });
  const answers = (bolt11: unknown) => m.requestInvoice.mockResolvedValue({ bolt11 });

  it('with a typed amount: pays exactly that', async () => {
    answers(RIGHT_INVOICE);
    const onPaying = vi.fn();
    const step = await payOffer(offer({ pricingType: 'variable', price: 5 }), SATS, onPaying);
    expect(step).toEqual({ kind: 'sent', result: PAID, msats: ASKED_MSATS });
    expect(m.sendPayment.mock.calls).toEqual([
      [RIGHT_INVOICE, { amount: SATS, description: 'CLINK offer: jam', pubkey: COOK }]
    ]);
    expect(onPaying).toHaveBeenCalledTimes(1);
  });

  for (const pricingType of ['variable', 'spontaneous'] as const) {
    for (const [what, invoice] of WRONG_INVOICES) {
      it(`with a typed amount (${pricingType}) refuses: ${what}`, async () => {
        answers(invoice);
        await expect(payOffer(offer({ pricingType }), SATS)).rejects.toBeInstanceOf(
          InvoiceAmountError
        );
        expect(m.sendPayment).not.toHaveBeenCalled();
      });
    }
  }

  it('at the price shown: paid at once, whatever amount was typed for another offer', async () => {
    answers(RIGHT_INVOICE);
    expect((await payOffer(offer(), 999)).kind).toBe('sent');
    expect(m.requestInvoice.mock.calls[0][1].amountSats).toBeUndefined();
    expect(m.sendPayment.mock.calls[0][1].amount).toBe(SATS);
  });

  for (const [when, price] of [
    ['at another price than the one shown', 20],
    ['with no price shown', undefined]
  ] as const) {
    it(`${when}: asks first, then pays the invoice's own amount once`, async () => {
      answers(RIGHT_INVOICE);
      const step = await payOffer(offer({ price }), 0);
      expect(step).toEqual({ kind: 'ask', invoice: { bolt11: RIGHT_INVOICE, msats: ASKED_MSATS } });
      expect(m.sendPayment).not.toHaveBeenCalled();
      if (step.kind !== 'ask') return;
      await payOfferInvoice(offer({ price }), step.invoice);
      expect(m.sendPayment).toHaveBeenCalledTimes(1);
      expect(m.sendPayment.mock.calls[0][1].amount).toBe(SATS);
    });
  }

  it('1 millisat away from the price shown is another price', async () => {
    answers(makeInvoice('210010p'));
    expect((await payOffer(offer(), 0)).kind).toBe('ask');
    expect(formatOfferSats(21_001)).toBe('21.001');
  });

  for (const [what, invoice] of WRONG_INVOICES.slice(5)) {
    it(`whose invoice is unreadable or has no amount is refused, not asked about: ${what}`, async () => {
      answers(invoice);
      await expect(payOffer(offer(), 0)).rejects.toThrow(INVOICE_AMOUNT_MESSAGE);
      expect(m.sendPayment).not.toHaveBeenCalled();
    });
  }
});
