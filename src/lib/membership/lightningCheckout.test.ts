import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import {
  CHECK_FAILED_MESSAGE,
  EXPIRED_MESSAGE,
  NO_ANSWER_MESSAGE,
  REPLACED_MESSAGE,
  WINDOW_FAILED_MESSAGE,
  clearlyNotPaid,
  createLightningCheckout,
  type CheckoutDeps,
  type CheckoutProduct
} from './lightningCheckout';
import {
  PENDING_MESSAGE,
  completed,
  failed,
  pending,
  type PaymentResult
} from '$lib/wallet/paymentOutcome';

const ME = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const NOW = new Date('2026-12-19T12:00:00Z').getTime();
const MIN = 60_000;

type Verify = 'unpaid' | 'paid' | 'gone' | 'refused' | 'down' | 'held' | 'unconfirmed' | 'ended';

/** A pretend server, wallet and payment window; pages (or tabs) share it. */
function world() {
  const saved = new Map<string, string>();
  const w = {
    pubkey: ME,
    verify: 'unpaid' as Verify,
    sats: 50_000 as number | null,
    saysExpiry: true,
    canPay: true,
    minted: [] as Array<{ url: string; body: Record<string, unknown> }>,
    asked: [] as Array<Record<string, unknown>>,
    /** What the server says instead of making an invoice. */
    mintNotice: null as object | null,
    authorizations: [] as Array<string | null>,
    /** Invoices the wallet was told to pay. */
    paid: [] as string[],
    windows: [] as Array<{ invoice: string; onPaid: () => void; onCancelled: () => void }>,
    closed: 0,
    dismissed: 0,
    confirmed: [] as string[],
    /** Whose payment was confirmed, for which plan, and until when. */
    terms: [] as Array<[string, string, string | undefined, string | undefined]>,
    connect: vi.fn(async () => true),
    walletAnswer: (): Promise<PaymentResult> => Promise.resolve(completed('c'.repeat(64))),
    openWindow: null as null | (() => void),
    saved,
    serverClockAhead: 0,
    page(product: CheckoutProduct = 'cook', extra: Partial<CheckoutDeps> = {}) {
      return createLightningCheckout(product, {
        fetch: (async (url: string, init: RequestInit) => {
          const body = JSON.parse(String(init.body));
          const serverNow = Date.now() + w.serverClockAhead;
          const reply = (status: number, data: unknown) =>
            new Response(JSON.stringify(data), {
              status,
              headers: { date: new Date(serverNow).toUTCString() }
            });
          if (url.endsWith('create-lightning-invoice')) {
            w.authorizations.push(new Headers(init.headers).get('Authorization'));
            if (w.mintNotice) return reply(409, { error: 'no', notice: w.mintNotice });
            w.minted.push({ url, body });
            const n = w.minted.length;
            return reply(200, {
              invoice: `lnbc${n}`,
              paymentHash: `hash${n}`,
              receiveRequestId: `req${n}`,
              amountSats: w.sats,
              discountedUsdAmount: 46.55,
              expiresAt: w.saysExpiry ? Math.floor(serverNow / 1000) + 1800 : undefined
            });
          }
          w.asked.push({ url, ...body });
          if (w.verify === 'down') throw new Error('offline');
          if (w.verify === 'paid') {
            return url.includes('genesis')
              ? reply(200, { verified: true, founderNumber: 7 })
              : reply(200, {
                  success: true,
                  subscriptionEnd: '2027-12-19T12:00:00.000Z',
                  nip05: 'me@zap.cooking',
                  nip05Username: 'me'
                });
          }
          if (w.verify === 'ended') return reply(410, { notice: { kind: 'ended' } });
          if (w.verify === 'held') return reply(409, { notice: { kind: 'held' } });
          if (w.verify === 'unconfirmed') return reply(503, { notice: { kind: 'unconfirmed' } });
          if (w.verify === 'refused') return reply(400, { error: 'All spots are taken' });
          return reply(w.verify === 'gone' ? 404 : 402, { error: 'no' });
        }) as unknown as typeof fetch,
        currentPubkey: () => w.pubkey,
        wallet: {
          canPay: () => w.canPay,
          connect: () => w.connect(),
          pay: (invoice) => {
            w.paid.push(invoice);
            return w.walletAnswer();
          }
        },
        openPaymentWindow: async (params) => {
          w.openWindow?.();
          w.windows.push(params);
          return { setPaid: () => void w.closed++, close: () => void w.dismissed++ };
        },
        onConfirmed: (url, { pubkey, product, period }, end) => {
          w.confirmed.push(url);
          w.terms.push([pubkey, product, period, end]);
        },
        storage: {
          getItem: (k) => saved.get(k) ?? null,
          setItem: (k, v) => void saved.set(k, v),
          removeItem: (k) => void saved.delete(k)
        },
        ...extra
      });
    }
  };
  return w;
}

const yearly = { period: 'annual' as const, shownSats: 50_000, description: 'Cook+ membership' };
const monthly = { ...yearly, period: 'monthly' as const };
const never = () => new Promise<PaymentResult>(() => {});

describe('membership Lightning checkout', () => {
  let w: ReturnType<typeof world>;
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    w = world();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('with a wallet that can pay here', () => {
    it('pays from it without opening the payment window, and waits for our server', async () => {
      const page = w.page();
      await page.pay(yearly);
      expect(w.paid).toEqual(['lnbc1']);
      expect(w.windows).toEqual([]);
      expect(w.confirmed).toEqual([]);
      expect(get(page)).toMatchObject({ busy: true, waiting: true, offerWindow: false });

      w.verify = 'paid';
      await vi.advanceTimersByTimeAsync(3000);
      expect(w.confirmed).toEqual([
        '/membership/confirmation?payment_method=lightning&tier=cook&nip05=me%40zap.cooking&nip05_username=me'
      ]);
      expect(w.saved.size).toBe(0);
      expect(w.terms).toEqual([[ME, 'cook', 'annual', '2027-12-19T12:00:00.000Z']]);
    });

    it('asks our server from the start, even while the wallet is slow', async () => {
      w.walletAnswer = never;
      const page = w.page();
      void page.pay(yearly);
      await vi.advanceTimersByTimeAsync(1000);
      w.verify = 'paid';
      await vi.advanceTimersByTimeAsync(3000);
      expect(w.confirmed).toHaveLength(1);
    });

    it('opens the payment window, which shows the amount, if the price went up', async () => {
      w.sats = 50_501;
      const page = w.page();
      await page.pay(yearly);
      expect(w.paid).toEqual([]);
      expect(w.windows.map((x) => x.invoice)).toEqual(['lnbc1']);
    });

    it('opens the payment window when our server gave no price in sats', async () => {
      w.sats = null;
      await w.page().pay(yearly);
      expect(w.paid).toEqual([]);
      expect(w.windows).toHaveLength(1);
    });

    it('still pays in one press when the price moved by 1% or less', async () => {
      w.sats = 50_500;
      await w.page().pay(yearly);
      expect(w.paid).toEqual(['lnbc1']);
    });

    it('opens the payment window when the page had no price in sats', async () => {
      await w.page().pay({ ...yearly, shownSats: null });
      expect(w.paid).toEqual([]);
      expect(w.windows).toHaveLength(1);
    });

    it('offers the window when the wallet never connects, and sends nothing later', async () => {
      let connected = (_: boolean) => {};
      w.connect = vi.fn(() => new Promise<boolean>((resolve) => (connected = resolve)));
      const page = w.page();
      const pressing = page.pay(yearly);
      await vi.advanceTimersByTimeAsync(30_000);
      await pressing;
      expect(get(page)).toMatchObject({ busy: false, error: NO_ANSWER_MESSAGE, offerWindow: true });
      connected(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(w.paid).toEqual([]);
    });

    it('does not pay for someone who signed out or switched while it connected', async () => {
      w.connect = vi.fn(async () => {
        w.pubkey = OTHER;
        return true;
      });
      const page = w.page();
      await page.pay(yearly);
      expect(w.paid).toEqual([]);
      await vi.advanceTimersByTimeAsync(3000);
      expect(get(page)).toMatchObject({ busy: false, waiting: false });
    });

    it('does not pay after the page is closed', async () => {
      const page = w.page();
      w.connect = vi.fn(async () => {
        page.destroy();
        return true;
      });
      await page.pay(yearly);
      expect(w.paid).toEqual([]);
    });
  });

  describe('when the wallet says no', () => {
    beforeEach(() => {
      w.walletAnswer = () => Promise.resolve(failed('Insufficient balance'));
    });

    it('offers the same invoice in the payment window', async () => {
      const page = w.page();
      await page.pay(yearly);
      expect(get(page)).toMatchObject({
        busy: false,
        error: 'Insufficient balance',
        offerWindow: true
      });
      await page.openWindow();
      expect(w.windows.map((x) => x.invoice)).toEqual(['lnbc1']);
      expect(w.minted).toHaveLength(1);
    });

    it('pressing again tries the same invoice', async () => {
      const page = w.page();
      await page.pay(yearly);
      await page.pay(yearly);
      expect(w.paid).toEqual(['lnbc1', 'lnbc1']);
      expect(w.minted).toHaveLength(1);
    });

    it('lets them pay by card or choose another plan, once our server says unpaid', async () => {
      const page = w.page();
      await page.pay(yearly);
      expect(await page.clearToPayAnotherWay()).toBe(true);
      expect(get(page)).toMatchObject({ busy: false, offerWindow: false });
      await page.pay(monthly);
      expect(w.minted.map((m) => m.body.period)).toEqual(['annual', 'monthly']);
    });

    it('stops offering the old invoice when the plan or code changes', async () => {
      const page = w.page();
      await page.pay(yearly);
      page.optionsChanged('annual', undefined);
      expect(get(page).offerWindow).toBe(true);
      page.optionsChanged('annual', 'SOUP');
      expect(get(page).offerWindow).toBe(false);
      await page.pay(yearly);
      page.optionsChanged('monthly', undefined);
      expect(get(page).offerWindow).toBe(false);
    });
  });

  describe('when the payment may still go through', () => {
    const cases: Array<[string, () => Promise<PaymentResult>]> = [
      ['the wallet says pending', () => Promise.resolve(pending())],
      ['the wallet never answers', never],
      ['the connection dropped', () => Promise.resolve(failed('Connection closed'))],
      ['the wallet code threw', () => Promise.reject(new Error('balance refresh'))],
      [
        'the wallet had an internal error',
        () => Promise.resolve({ ...failed('insufficient memory'), code: 'INTERNAL' })
      ]
    ];
    for (const [name, answer] of cases) {
      it(`${name}: nothing else can be bought, only the same invoice`, async () => {
        w.walletAnswer = answer;
        const page = w.page();
        const pressing = page.pay(yearly);
        await vi.advanceTimersByTimeAsync(30_000);
        await pressing;
        expect(get(page)).toMatchObject({
          busy: true,
          notice: PENDING_MESSAGE,
          offerWindow: true
        });

        // The button is off; after a reload, or on another plan's page:
        for (const again of [w.page('cook'), w.page('pro'), w.page('genesis')]) {
          expect(await again.clearToPayAnotherWay()).toBe(false);
          expect(get(again)).toMatchObject({ busy: true, notice: PENDING_MESSAGE });
        }
        for (const again of [w.page('cook'), w.page('pro')]) {
          await again.pay(monthly);
          expect(get(again)).toMatchObject({ busy: true, notice: PENDING_MESSAGE });
          await again.openWindow();
        }
        expect(w.minted).toHaveLength(1);
        expect(w.paid).toEqual(['lnbc1']);
        expect(new Set(w.windows.map((x) => x.invoice))).toEqual(new Set(['lnbc1']));
      });
    }

    it('a late no frees them; a late yes takes the offer back', async () => {
      let answer = (_: PaymentResult) => {};
      w.walletAnswer = () => new Promise((resolve) => (answer = resolve));
      const page = w.page();
      const pressing = page.pay(yearly);
      await vi.advanceTimersByTimeAsync(30_000);
      await pressing;
      expect(get(page).offerWindow).toBe(true);
      answer(failed('Insufficient balance'));
      await vi.advanceTimersByTimeAsync(0);
      expect(get(page)).toMatchObject({ busy: false, error: 'Insufficient balance', notice: null });

      const second = page.pay(yearly);
      await vi.advanceTimersByTimeAsync(30_000);
      await second;
      answer(completed('c'.repeat(64)));
      await vi.advanceTimersByTimeAsync(0);
      expect(get(page)).toMatchObject({ busy: true, notice: null, offerWindow: false });
      expect(w.minted).toHaveLength(1);
    });

    it("the wallet's late no leaves the open payment window alone", async () => {
      let answer = (_: PaymentResult) => {};
      w.walletAnswer = () => new Promise((resolve) => (answer = resolve));
      const page = w.page();
      const pressing = page.pay(yearly);
      await vi.advanceTimersByTimeAsync(30_000);
      await pressing;
      await page.openWindow();
      answer(failed('Insufficient balance'));
      await vi.advanceTimersByTimeAsync(0);
      expect(get(page)).toMatchObject({ busy: true, error: null, offerWindow: false });
      w.windows[0].onCancelled();
      expect(get(page)).toMatchObject({ busy: false, offerWindow: true });
    });

    it("the wallet's late no can't undo a payment made in the window", async () => {
      let answer = (_: PaymentResult) => {};
      w.walletAnswer = () => new Promise((resolve) => (answer = resolve));
      const page = w.page();
      const pressing = page.pay(yearly);
      await vi.advanceTimersByTimeAsync(30_000);
      await pressing;
      await page.openWindow();
      w.windows[0].onPaid();
      answer(failed('Insufficient balance'));
      await vi.advanceTimersByTimeAsync(0);
      expect(await w.page().clearToPayAnotherWay()).toBe(false);
    });

    it('closing the payment window keeps waiting', async () => {
      w.walletAnswer = () => Promise.resolve(pending());
      const page = w.page();
      await page.pay(yearly);
      await page.openWindow();
      w.windows[0].onCancelled();
      expect(get(page)).toMatchObject({ busy: true, notice: PENDING_MESSAGE, error: null });
      w.verify = 'paid';
      await vi.advanceTimersByTimeAsync(3000);
      expect(w.confirmed).toHaveLength(1);
    });

    it('a reload picks it up, and confirms it when it lands', async () => {
      w.walletAnswer = () => Promise.resolve(pending());
      const first = w.page();
      await first.pay(yearly);
      first.destroy();
      const page = w.page();
      await page.resume();
      expect(get(page)).toMatchObject({ busy: true, notice: PENDING_MESSAGE });
      w.verify = 'paid';
      await vi.advanceTimersByTimeAsync(3000);
      expect(w.confirmed).toHaveLength(1);
    });

    it('frees them only once the invoice has expired and our server says unpaid', async () => {
      w.walletAnswer = () => Promise.resolve(pending());
      const page = w.page();
      await page.pay(yearly);
      await vi.advanceTimersByTimeAsync(31 * MIN);
      expect(get(page).busy).toBe(true);
      w.verify = 'down';
      await vi.advanceTimersByTimeAsync(5 * MIN);
      expect(get(page).busy).toBe(true);
      w.verify = 'gone';
      await vi.advanceTimersByTimeAsync(3000);
      expect(get(page)).toMatchObject({ busy: false, error: EXPIRED_MESSAGE });
      await page.pay(yearly);
      expect(w.paid).toEqual(['lnbc1', 'lnbc2']);
    });

    it('another tab waits instead of paying with the same invoice', async () => {
      w.walletAnswer = never;
      w.connect = vi.fn(async () => {
        // The other tab got there while this one was connecting.
        const key = [...w.saved.keys()][0];
        w.saved.set(key, JSON.stringify({ ...JSON.parse(w.saved.get(key)!), maybeSent: true }));
        return true;
      });
      const page = w.page();
      await page.pay(yearly);
      expect(w.paid).toEqual([]);
      expect(get(page)).toMatchObject({ busy: true, notice: PENDING_MESSAGE });
    });
  });

  describe('with the payment window', () => {
    beforeEach(() => {
      w.canPay = false;
    });

    it('works as it did: opens, waits, and confirms', async () => {
      const page = w.page('genesis');
      await page.pay({ shownSats: 1, description: '' });
      expect(w.minted[0]).toEqual({
        url: '/api/genesis/create-lightning-invoice',
        body: { pubkey: ME }
      });
      expect(get(page)).toMatchObject({ busy: true, waiting: true });
      w.verify = 'paid';
      await vi.advanceTimersByTimeAsync(3000);
      expect(w.closed).toBe(1);
      expect(w.confirmed).toEqual([
        '/membership/confirmation?payment_method=lightning&tier=genesis&founder_number=7'
      ]);
    });

    it('closing it and pressing again opens the same invoice', async () => {
      const page = w.page();
      await page.pay(yearly);
      w.windows[0].onCancelled();
      expect(get(page)).toMatchObject({ busy: false, error: 'Payment cancelled' });
      await page.pay(yearly);
      expect(w.windows.map((x) => x.invoice)).toEqual(['lnbc1', 'lnbc1']);
      expect(w.minted).toHaveLength(1);
    });

    it('a payment from another device just before closing it is found', async () => {
      const page = w.page();
      await page.pay(yearly);
      w.windows[0].onCancelled();
      w.verify = 'paid';
      await vi.advanceTimersByTimeAsync(3000);
      expect(w.confirmed).toHaveLength(1);
      await page.pay(yearly);
      expect(w.minted).toHaveLength(1);
    });

    it('asks about the last invoice before making one for another plan', async () => {
      const page = w.page();
      await page.pay(yearly);
      w.windows[0].onCancelled();
      w.verify = 'down';
      await page.pay(monthly);
      expect(get(page)).toMatchObject({ busy: false, error: CHECK_FAILED_MESSAGE });
      expect(w.minted).toHaveLength(1);
      w.verify = 'paid';
      await page.pay(monthly);
      expect(w.minted).toHaveLength(1);
      expect(w.confirmed).toHaveLength(1);
      expect(w.asked.at(-1)).toMatchObject({ tier: 'cook', period: 'annual' });
    });

    it('paying in the window counts as sent, even before our server sees it', async () => {
      const page = w.page();
      await page.pay(yearly);
      w.windows[0].onPaid();
      w.windows[0].onCancelled();
      expect(get(page)).toMatchObject({ busy: true, notice: PENDING_MESSAGE });
      expect(await w.page().clearToPayAnotherWay()).toBe(false);
    });

    it('says so when the window will not open, and keeps the invoice', async () => {
      w.openWindow = () => {
        throw new Error('blocked');
      };
      const page = w.page();
      await page.pay(yearly);
      expect(get(page)).toMatchObject({ busy: false, error: WINDOW_FAILED_MESSAGE });
      w.openWindow = null;
      await page.pay(yearly);
      expect(w.windows.map((x) => x.invoice)).toEqual(['lnbc1']);
    });

    it("never uses one plan's invoice for another", async () => {
      const page = w.page('cook');
      await page.pay(yearly);
      w.windows[0].onCancelled();
      await w.page('pro').pay(yearly);
      expect(w.windows.map((x) => x.invoice)).toEqual(['lnbc1', 'lnbc2']);
    });

    it('allows 30 minutes if our server does not say when the invoice expires', async () => {
      w.saysExpiry = false;
      const page = w.page();
      await page.pay(yearly);
      w.windows[0].onCancelled();
      await page.pay(yearly);
      expect(w.minted).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(33 * MIN);
      expect(get(page).error).toBe(EXPIRED_MESSAGE);
    });

    it('makes a new invoice when the old one has under a minute left', async () => {
      const page = w.page();
      await page.pay(yearly);
      w.windows[0].onCancelled();
      await vi.advanceTimersByTimeAsync(29 * MIN + 1000);
      await page.pay(yearly);
      expect(w.windows.map((x) => x.invoice)).toEqual(['lnbc1', 'lnbc2']);
    });

    it("counts the time left by the server's clock", async () => {
      w.serverClockAhead = -3 * 60 * MIN;
      const page = w.page();
      await page.pay(yearly);
      w.windows[0].onCancelled();
      await page.pay(yearly);
      expect(w.minted).toHaveLength(1);
    });

    it('two tabs pressing at once share one invoice', async () => {
      let last: Promise<unknown> = Promise.resolve();
      const locks = {
        request: (_: string, work: () => Promise<unknown>) => (last = last.then(work))
      } as unknown as CheckoutDeps['locks'];
      await Promise.all([
        w.page('cook', { locks }).pay(yearly),
        w.page('cook', { locks }).pay(yearly)
      ]);
      expect(w.minted).toHaveLength(1);
    });

    it('remembers the invoice in a browser that blocks storage', async () => {
      const blocked = () => {
        throw new Error('blocked');
      };
      const storage = { getItem: blocked, setItem: blocked, removeItem: blocked };
      w.pubkey = 'd'.repeat(64);
      const page = w.page('cook', { storage });
      await page.pay(yearly);
      w.windows[0].onCancelled();
      await page.pay(yearly);
      expect(w.minted).toHaveLength(1);
    });
  });

  describe('in two tabs', () => {
    let last: Promise<unknown>;
    const locks = {
      request: (_: string, work: () => Promise<unknown>) => {
        const mine = last.then(work);
        last = mine.catch(() => {});
        return mine;
      }
    } as unknown as CheckoutDeps['locks'];
    const tab = (product: CheckoutProduct = 'cook') => w.page(product, { locks });
    /** A tab that has pressed Pay, and whose wallet connects when told to. */
    async function connecting(product: CheckoutProduct = 'cook') {
      let go = (_: boolean) => {};
      w.connect = vi.fn(() => new Promise<boolean>((resolve) => (go = resolve)));
      const page = tab(product);
      const pressing = page.pay(yearly);
      await vi.advanceTimersByTimeAsync(0);
      w.connect = vi.fn(async () => true);
      return {
        page,
        connect: async () => {
          go(true);
          await vi.advanceTimersByTimeAsync(0);
          await pressing;
        }
      };
    }
    beforeEach(() => (last = Promise.resolve()));

    it("another plan is paid while this tab's wallet connects: it doesn't pay too", async () => {
      const one = await connecting();
      await tab('pro').pay(monthly);
      await one.connect();
      expect(w.paid).toEqual(['lnbc2']);
      // It waits for the other payment, rather than offering its own invoice.
      expect(get(one.page)).toMatchObject({ busy: true, notice: PENDING_MESSAGE });
      await one.page.openWindow();
      expect(w.windows.map((x) => x.invoice)).toEqual(['lnbc2']);
    });

    it('the same, once the other is confirmed', async () => {
      const one = await connecting();
      await tab().pay(monthly);
      w.verify = 'paid';
      await vi.advanceTimersByTimeAsync(2000); // the other one's own check, not this tab's
      w.saved.clear();
      w.verify = 'unpaid';
      await one.connect();
      expect(w.paid).toEqual(['lnbc2']);
      expect(get(one.page)).toMatchObject({
        busy: false,
        error: REPLACED_MESSAGE,
        offerWindow: false
      });
    });

    it('both wallets connecting for different plans: only the last one pays', async () => {
      const one = await connecting();
      const two = await connecting('pro');
      await one.connect();
      expect(w.paid).toEqual([]);
      expect(get(one.page)).toMatchObject({ busy: false, error: REPLACED_MESSAGE });
      await two.connect();
      expect(w.paid).toEqual(['lnbc2']);
    });

    it('both connecting for the same plan: told to pay once', async () => {
      const one = await connecting();
      const two = await connecting();
      await Promise.all([one.connect(), two.connect()]);
      expect(w.paid).toEqual(['lnbc1']);
    });

    it('paying by card in one stops a wallet that is still connecting in the other', async () => {
      const one = await connecting();
      const two = tab();
      expect(await two.clearToPayAnotherWay()).toBe(true);
      await one.connect();
      expect(w.paid).toEqual([]);
      expect(get(one.page)).toMatchObject({ busy: false, error: REPLACED_MESSAGE });
      // Back from the card page: the same invoice, so there's still only one.
      await two.pay(yearly);
      expect(w.paid).toEqual(['lnbc1']);
      expect(w.minted).toHaveLength(1);
    });

    it('card in one tab just as the wallet connects in the other: only one goes ahead', async () => {
      const one = await connecting();
      const card = tab().clearToPayAnotherWay();
      void one.connect();
      await vi.advanceTimersByTimeAsync(0);
      expect([await card, w.paid.length]).toEqual([true, 0]);
    });

    it("choosing the card doesn't lose an invoice the other tab is making", async () => {
      w.canPay = false;
      await tab().pay(yearly);
      w.windows[0].onCancelled();
      const slow = (async () => {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        return new Response('{}', { status: 402 });
      }) as unknown as typeof fetch;
      const card = w.page('cook', { locks, fetch: slow }).clearToPayAnotherWay();
      const other = tab().pay(monthly);
      await vi.advanceTimersByTimeAsync(2000);
      await Promise.all([card, other]);
      expect(JSON.parse([...w.saved.values()][0])).toMatchObject({ receiveRequestId: 'req2' });
    });

    it("doesn't open the window for an invoice another tab moved on from", async () => {
      w.walletAnswer = () => Promise.resolve(failed('Insufficient balance'));
      const one = tab();
      await one.pay(yearly);
      await tab().pay(monthly);
      await one.openWindow();
      expect(w.windows).toEqual([]);
      expect(get(one)).toMatchObject({ busy: false, error: REPLACED_MESSAGE, offerWindow: false });
    });

    it('nor after the other tab went to pay by card', async () => {
      w.walletAnswer = () => Promise.resolve(failed('Insufficient balance'));
      const one = tab();
      await one.pay(yearly);
      await tab().clearToPayAnotherWay();
      await one.openWindow();
      expect(w.windows).toEqual([]);
    });
  });

  it("doesn't allow the card while our server can't say if the last invoice was paid", async () => {
    w.canPay = false;
    const page = w.page();
    await page.pay(yearly);
    w.windows[0].onCancelled();
    w.verify = 'down';
    expect(await page.clearToPayAnotherWay()).toBe(false);
    expect(get(page)).toMatchObject({ busy: false, error: CHECK_FAILED_MESSAGE });
    w.verify = 'unpaid';
    expect(await page.clearToPayAnotherWay()).toBe(true);
  });

  it("shows our server's refusal and makes no new invoice", async () => {
    const page = w.page('genesis');
    await page.pay({ shownSats: 50_000, description: '' });
    w.verify = 'refused';
    await vi.advanceTimersByTimeAsync(3000);
    expect(get(page)).toMatchObject({ busy: false, error: 'All spots are taken' });
    await page.pay({ shownSats: 50_000, description: '' });
    expect(get(page).error).toBe('All spots are taken');
    expect(w.minted).toHaveLength(1);
  });

  describe('when the member should not pay (again)', () => {
    const stopped = (kind: string, pubkey = ME) => ({
      busy: false,
      waiting: false,
      error: null,
      offerWindow: false,
      stopped: { pubkey, notice: { kind } }
    });

    for (const kind of ['held', 'unconfirmed'] as const) {
      for (const how of ['wallet', 'window'] as const) {
        it(`paid from the ${how}, then ${kind}: says so, and offers no way to pay`, async () => {
          w.canPay = how === 'wallet';
          const page = w.page();
          await page.pay(yearly);
          w.verify = kind;
          if (how === 'window') w.windows[0].onPaid();
          await vi.advanceTimersByTimeAsync(3000);
          expect(get(page)).toMatchObject(stopped(kind));

          // Closing the window changes nothing, and it stops asking by itself.
          if (how === 'window') {
            expect(w.dismissed).toBe(1);
            w.windows[0].onCancelled();
          }
          const asked = w.asked.length;
          await vi.advanceTimersByTimeAsync(60_000);
          expect(w.asked).toHaveLength(asked);
          expect(get(page)).toMatchObject(stopped(kind));
        });
      }

      it(`${kind}: a reload says it again, and paying by card is not offered`, async () => {
        const first = w.page();
        await first.pay(yearly);
        w.verify = kind;
        await vi.advanceTimersByTimeAsync(3000);
        first.destroy();

        const reloaded = w.page();
        await reloaded.resume();
        expect(get(reloaded)).toMatchObject(stopped(kind));
        const third = w.page();
        expect(await third.clearToPayAnotherWay()).toBe(false);
        expect(get(third)).toMatchObject(stopped(kind));
        expect(w.minted).toHaveLength(1);
      });
    }

    describe('once a person has handled the held payment', () => {
      for (const product of ['cook', 'pro', 'genesis'] as const) {
        const held = async () => {
          const page = w.page(product);
          await page.pay(yearly);
          w.verify = 'held';
          await vi.advanceTimersByTimeAsync(3000);
          expect(get(page)).toMatchObject(stopped('held'));
          w.verify = 'ended';
          return page;
        };

        it(`${product}: a reload forgets it and opens checkout as normal`, async () => {
          (await held()).destroy();
          const page = w.page(product);
          await page.resume();
          expect(get(page)).toMatchObject({ stopped: null, busy: false, error: null });
          expect(w.saved.size).toBe(0);
          expect(w.confirmed).toEqual([]);

          w.verify = 'unpaid';
          await page.pay(yearly);
          expect(w.minted).toHaveLength(2);
          expect(w.paid).toEqual(['lnbc1', 'lnbc2']);
        });

        it(`${product}: they can pay by card, or again by Lightning, without a reload`, async () => {
          (await held()).destroy();
          expect(await w.page(product).clearToPayAnotherWay()).toBe(true);

          w = world();
          (await held()).destroy();
          await w.page(product).pay(yearly);
          expect(w.minted).toHaveLength(2);
        });
      }

      it('days later, opening the page forgets it', async () => {
        const page = w.page();
        await page.pay(yearly);
        w.verify = 'held';
        await vi.advanceTimersByTimeAsync(3000);
        page.destroy();
        await vi.advanceTimersByTimeAsync(3 * 86_400_000);
        const before = w.page();
        await before.resume();
        expect(get(before)).toMatchObject(stopped('held'));
        w.verify = 'ended';
        const after = w.page();
        await after.resume();
        expect(get(after)).toMatchObject({ stopped: null, busy: false, error: null });
        expect(w.saved.size).toBe(0);
      });

      it('a page that is open when it happens goes back to checkout', async () => {
        const page = w.page();
        await page.pay(yearly);
        w.verify = 'ended';
        await vi.advanceTimersByTimeAsync(3000);
        expect(get(page)).toMatchObject({ stopped: null, busy: false, waiting: false });
        const asked = w.asked.length;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(w.asked).toHaveLength(asked);

        const other = w.page();
        w.verify = 'unpaid';
        await other.pay(yearly);
        w.verify = 'unconfirmed';
        await vi.advanceTimersByTimeAsync(3000);
        w.verify = 'ended';
        await other.recheck();
        expect(get(other)).toMatchObject({ stopped: null, busy: false });
      });
    });

    it('closes a window that was still opening when the answer came', async () => {
      w.canPay = false;
      let opened = () => {};
      const page = w.page('cook', {
        openPaymentWindow: () =>
          new Promise((resolve) => {
            opened = () =>
              resolve({ setPaid: () => void w.closed++, close: () => void w.dismissed++ });
          })
      });
      void page.pay(yearly);
      await vi.advanceTimersByTimeAsync(0);
      w.verify = 'held';
      await vi.advanceTimersByTimeAsync(3000);
      expect(get(page)).toMatchObject(stopped('held'));
      opened();
      await vi.advanceTimersByTimeAsync(0);
      expect([w.dismissed, w.closed]).toEqual([1, 0]);
    });

    it('trying again asks about the same payment, and finishes it', async () => {
      const page = w.page();
      await page.pay(yearly);
      w.verify = 'unconfirmed';
      await vi.advanceTimersByTimeAsync(3000);

      w.verify = 'down';
      await page.recheck();
      expect(get(page)).toMatchObject(stopped('unconfirmed'));

      w.verify = 'paid';
      await page.recheck();
      expect(w.confirmed).toHaveLength(1);
      expect(new Set(w.asked.map((a) => a.receiveRequestId))).toEqual(new Set(['req1']));
      expect(w.paid).toEqual(['lnbc1']);
    });

    it('shows why instead of making an invoice, and only to that account', async () => {
      w.mintNotice = { kind: 'founder' };
      const page = w.page();
      await page.pay(yearly);
      expect(get(page)).toMatchObject(stopped('founder'));
      expect(w.paid).toEqual([]);
      w.pubkey = OTHER;
      w.mintNotice = null;
      await page.pay(yearly);
      expect(get(page).stopped).toBeNull();
    });

    it('signs the request for Cook+, and still works when they will not sign', async () => {
      const authorize = vi.fn(async () => 'Nostr abc' as string | null);
      await w.page('cook', { authorize }).pay(yearly);
      authorize.mockResolvedValue(null);
      w.pubkey = OTHER;
      await w.page('cook', { authorize }).pay(yearly);
      expect(w.authorizations).toEqual(['Nostr abc', null]);
      expect(w.minted).toHaveLength(2);
    });
  });

  it('asks our server one question at a time', async () => {
    let open = 0;
    let most = 0;
    const page = w.page('cook', {
      fetch: (async (url: string) => {
        if (url.endsWith('create-lightning-invoice')) {
          return new Response(
            JSON.stringify({ invoice: 'lnbc', receiveRequestId: 'r', expiresAt: NOW / 1000 + 1800 })
          );
        }
        most = Math.max(most, ++open);
        await new Promise((r) => setTimeout(r, 10_000));
        open--;
        return new Response('{}', { status: 402 });
      }) as unknown as typeof fetch
    });
    await page.pay(yearly);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(most).toBe(1);
  });

  it("one account's invoice is never used for another", async () => {
    w.canPay = false;
    const page = w.page();
    await page.pay(yearly);
    w.windows[0].onCancelled();
    w.pubkey = OTHER;
    await w.page().pay(yearly);
    expect(w.minted.map((m) => m.body.pubkey)).toEqual([ME, OTHER]);
  });

  it('only a clear no counts as not paid', () => {
    expect(clearlyNotPaid({ success: false, status: 'unavailable' })).toBe(true);
    expect(clearlyNotPaid(failed('The payment failed. No sats were sent.'))).toBe(true);
    expect(clearlyNotPaid({ ...failed('no'), code: 'INSUFFICIENT_BALANCE' })).toBe(true);
    expect(clearlyNotPaid({ ...failed('no'), code: 'OTHER' })).toBe(false);
    expect(clearlyNotPaid(failed('socket closed'))).toBe(false);
    expect(clearlyNotPaid(pending())).toBe(false);
    expect(clearlyNotPaid(completed(''))).toBe(false);
  });
});
