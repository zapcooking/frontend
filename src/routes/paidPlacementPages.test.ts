// @vitest-environment jsdom
/** The real sponsor and boost pages keep asking until a payment is saved. Nothing here opens a connection. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SvelteComponent } from 'svelte';

const m = vi.hoisted(() => ({
  launchPayment: vi.fn(),
  setPaid: vi.fn(),
  close: vi.fn(),
  expiresAt: undefined as unknown,
  serverAhead: 0,
  invoiceTakes: 0,
  askTakes: 0,
  answers: [] as (number | 'lost')[],
  asked: [] as { at: number; body: unknown }[],
  invoices: 0
}));
// @ts-expect-error Svelte ships no types for this path.
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable({
      fetchEvent: async () => ({ tags: [['title', 'Soup']], author: { pubkey: 'c'.repeat(64) } })
    }),
    userPublickey: writable('a'.repeat(64)),
    ndkReady: new Promise(() => {}),
    ensureNdkConnected: async () => {}
  };
});
vi.mock('$lib/lightningService', () => ({ lightningService: { launchPayment: m.launchPayment } }));
vi.mock('../components/ImageUploader.svelte', async () => {
  // @ts-expect-error Svelte ships no types for this path.
  const { SvelteComponent } = await import('svelte/internal');
  return {
    default: class extends SvelteComponent {
      constructor(options: { props: { setUrl(url: string): void } }) {
        super();
        queueMicrotask(() => options.props.setUrl('https://img.example/a.jpg'));
      }
      $$ = { fragment: null, on_mount: [], on_destroy: [], after_update: [], ctx: [] };
      $destroy() {}
    }
  };
});

import { nip19 } from 'nostr-tools';
import BoostPage from './boost/+page.svelte';
import SponsorPage from './sponsors/+page.svelte';

const START = 1_800_000_000_000;
let open: SvelteComponent | null = null;
const text = () => document.body.textContent?.replace(/\s+/g, ' ') ?? '';
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
async function press(name: RegExp) {
  const found = [...document.querySelectorAll('button')].find((b) =>
    name.test((b.getAttribute('aria-label') ?? b.textContent ?? '').replace(/\s+/g, ' ').trim())
  );
  expect(found, `${name} in: ${text()}`).toBeTruthy();
  expect(found!.disabled, `${name} is off`).toBe(false);
  found!.click();
  await tick();
}
function type(index: number, value: string) {
  const field = document.querySelectorAll<HTMLInputElement>('input:not([type=file])')[index];
  field.value = value;
  field.dispatchEvent(new Event('input', { bubbles: true }));
}
const wallet = () => m.launchPayment.mock.lastCall![0];

const pages = {
  boost: {
    async pay() {
      open = new BoostPage({ target: document.body });
      await tick();
      await this.fill();
      await press(/Pay .* sats/);
    },
    clear: () => press(/^Change/),
    async fill() {
      type(
        0,
        nip19.naddrEncode({ kind: 30023, pubkey: 'c'.repeat(64), identifier: 'soup', relays: [] })
      );
      await tick();
      await press(/^(Fetch|Load|Find|Go)/);
    },
    done: "You're boosted!",
    body: { boostId: 'id1', receiveRequestId: 'rr1' }
  },
  sponsor: {
    async pay() {
      open = new SponsorPage({ target: document.body });
      await tick();
      await this.fill();
      await press(/Pay .* sats/);
    },
    clear: () => press(/^Close$/),
    async fill() {
      await press(/Sponsor Zap.Cooking/);
      await press(/^Kitchen Card/);
      type(0, 'Jam');
      type(1, 'Good jam');
      type(2, 'https://shop.example');
      await tick();
    },
    done: "You're live!",
    body: { sponsorId: 'id1', receiveRequestId: 'rr1' }
  }
};

beforeEach(() => {
  vi.useFakeTimers({ now: START });
  m.answers = [];
  m.asked = [];
  m.invoices = 0;
  m.expiresAt = START / 1000 + 3600;
  m.serverAhead = 0;
  m.invoiceTakes = 0;
  m.askTakes = 0;
  m.setPaid.mockReset();
  m.close.mockReset();
  m.launchPayment.mockReset().mockResolvedValue({ setPaid: m.setPaid, close: m.close });
  vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
    if (String(url).endsWith('/create-invoice')) {
      const n = ++m.invoices;
      if (m.invoiceTakes) await new Promise((done) => setTimeout(done, m.invoiceTakes));
      return Response.json(
        {
          invoice: 'lnbc-made-up',
          boostId: `id${n}`,
          sponsorId: `id${n}`,
          receiveRequestId: `rr${n}`,
          invoiceExpiresAt: m.expiresAt
        },
        { headers: { date: new Date(Date.now() + m.serverAhead).toUTCString() } }
      );
    }
    if (String(url).endsWith('/verify-payment')) {
      m.asked.push({ at: Date.now() - START, body: JSON.parse(String(init!.body)) });
      const status = m.answers.shift() ?? 402;
      if (m.askTakes) await new Promise((done) => setTimeout(done, m.askTakes));
      if (status === 'lost') throw new TypeError('made-up lost connection');
      return Response.json({ success: status === 200 }, { status });
    }
    return Response.json({ sponsors: [] });
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  open?.$destroy();
  open = null;
  document.body.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const times = () => m.asked.map((a: { at: number }) => a.at / 1000);

for (const [name, page] of Object.entries(pages)) {
  describe(`the ${name} page`, () => {
    it('asks again after a server error, about 15 seconds later, until it is paid', async () => {
      m.answers = [402, 'lost', 500, 503, 402, 200];
      await page.pay();
      await tick(60_000);
      expect(times()).toEqual([3, 6, 9, 24, 39, 42]);
      expect(m.asked[5].body).toEqual(page.body);
      expect(text()).toContain(page.done);
      expect(m.setPaid).toHaveBeenCalledOnce();
    });

    it('keeps asking when the wallet has paid but the first save fails', async () => {
      m.answers = [500, 200];
      await page.pay();
      wallet().onPaid({ preimage: 'made up' });
      await tick();
      expect(times()).toEqual([0]);
      expect(text()).not.toContain(page.done);
      await tick(15_000);
      expect(times()).toEqual([0, 15]);
      expect(text()).toContain(page.done);
    });

    it('stops at any other 4xx', async () => {
      m.answers = [404];
      await page.pay();
      await tick(60_000);
      expect(times()).toEqual([3]);
    });

    it('stops when the page is left', async () => {
      m.answers = [500];
      await page.pay();
      await tick(3000);
      open!.$destroy();
      open = null;
      await tick(60_000);
      expect(times()).toEqual([3]);
    });

    it('still finds a payment after the payment window is closed', async () => {
      m.answers = [402, 402, 200];
      await page.pay();
      wallet().onCancelled();
      await tick();
      expect(text()).toContain('Payment cancelled.');
      await tick(60_000);
      expect(times()).toEqual([3, 18, 33]);
      expect(text()).toContain(page.done);
      expect(text()).not.toContain('Payment cancelled.');
      expect(m.setPaid).not.toHaveBeenCalled();
    });

    it('asks once more about the first payment, then only about the newest', async () => {
      await page.pay();
      wallet().onCancelled();
      await tick();
      await press(/Pay .* sats/);
      await tick(9000);
      expect(m.asked.map((a: { body: object }) => Object.values(a.body)[1])).toEqual([
        'rr1',
        'rr2',
        'rr2',
        'rr2'
      ]);
    });

    for (const [slower, invoiceTakes, askTakes] of [
      ['invoice', 2000, 0],
      ['answer', 0, 2000]
    ] as const) {
      it(`shows success and opens no second window when the first was paid (slower ${slower})`, async () => {
        await page.pay();
        wallet().onCancelled();
        await tick();
        m.answers = [200];
        m.invoiceTakes = invoiceTakes;
        m.askTakes = askTakes;
        await press(/Pay .* sats/);
        await tick(60_000);
        expect(m.invoices).toBe(2);
        expect(m.launchPayment).toHaveBeenCalledOnce();
        expect(times()).toEqual([0]);
        expect(text()).toContain(page.done);
      });
    }

    /** The first payment window is closed, then Pay is pressed again while that check hangs. */
    async function payAgainWithSlowCheck(answer: number, takes: number) {
      await page.pay();
      wallet().onCancelled();
      await tick();
      m.answers = [answer];
      m.askTakes = takes;
      await press(/Pay .* sats/);
      m.askTakes = 0;
      m.close.mockImplementation(() => wallet().onCancelled()); // as the real window does
    }

    it('waits at most 10 seconds for the check of the first payment', async () => {
      await payAgainWithSlowCheck(402, 3_600_000);
      await tick(9_999);
      expect(m.launchPayment).toHaveBeenCalledOnce();
      await tick(1);
      expect(m.launchPayment).toHaveBeenCalledTimes(2);
      m.answers = [200];
      await tick(3000);
      expect(m.asked.at(-1)!.body).toMatchObject({ receiveRequestId: 'rr2' });
      expect(text()).toContain(page.done);
      expect(m.setPaid).toHaveBeenCalledOnce();
      expect(m.close).not.toHaveBeenCalled();
    });

    it('asks no more about the first payment once the second window is open', async () => {
      await payAgainWithSlowCheck(402, 1000);
      await tick(120_000);
      const about = m.asked.map((a: { body: object }) => Object.values(a.body)[1]);
      expect(about.filter((id: unknown) => id === 'rr1')).toHaveLength(1);
      expect(about.length).toBeGreaterThan(30);
    });

    it('shows success but closes nothing when the buyer already closed the second window', async () => {
      await payAgainWithSlowCheck(200, 15_000);
      await tick(12_000);
      wallet().onCancelled();
      await tick(3000);
      expect(text()).toContain(page.done);
      expect(m.close).not.toHaveBeenCalled();
    });

    it('does not wait the 10 seconds when the check answers sooner', async () => {
      await payAgainWithSlowCheck(402, 2000);
      await tick(2000);
      expect(m.launchPayment).toHaveBeenCalledTimes(2);
    });

    it('shows success and closes the second window when the late check says paid', async () => {
      await payAgainWithSlowCheck(200, 15_000);
      await tick(14_999);
      expect(m.launchPayment).toHaveBeenCalledTimes(2);
      expect(text()).not.toContain(page.done);
      await tick(1);
      expect(text()).toContain(page.done);
      expect(text()).not.toContain('Payment cancelled.');
      expect(m.close).toHaveBeenCalledOnce();
      expect(m.setPaid).not.toHaveBeenCalled();
    });

    it('closes the second window as it opens when the late check came just before', async () => {
      await payAgainWithSlowCheck(200, 11_000);
      let opened = (_: unknown) => {};
      m.launchPayment.mockReturnValue(new Promise((done) => (opened = done)));
      await tick(11_000);
      expect(m.launchPayment).toHaveBeenCalledTimes(2);
      expect(text()).toContain(page.done);
      opened({ setPaid: m.setPaid, close: m.close });
      await tick();
      expect(m.close).toHaveBeenCalledOnce();
      expect(text()).toContain(page.done);
      expect(text()).not.toContain('Payment cancelled.');
    });

    it('opens no window and touches nothing when the page is left during the wait', async () => {
      await payAgainWithSlowCheck(200, 15_000);
      await tick(5000);
      open!.$destroy();
      open = null;
      await tick(60_000);
      expect(m.launchPayment).toHaveBeenCalledOnce();
      expect(times()).toHaveLength(1);
    });

    it('closes no window after the page is left with a check still on its way', async () => {
      await payAgainWithSlowCheck(200, 15_000);
      await tick(12_000);
      expect(m.launchPayment).toHaveBeenCalledTimes(2);
      open!.$destroy();
      open = null;
      await tick(60_000);
      expect(m.close).not.toHaveBeenCalled();
    });

    it('does not show an earlier payment as the success of a new placement', async () => {
      await page.pay();
      wallet().onCancelled();
      await tick();
      await page.clear();
      m.answers = [200];
      m.askTakes = 15_000;
      await page.fill();
      await press(/Pay .* sats/);
      m.askTakes = 0;
      await tick(15_000);
      expect(m.launchPayment).toHaveBeenCalledTimes(2);
      expect(text()).not.toContain(page.done);
      expect(m.close).not.toHaveBeenCalled();
      m.answers = [200];
      await tick(3000);
      expect(text()).toContain(page.done);
    });

    it('opens no window and asks nothing when the page is left while the invoice is made', async () => {
      m.invoiceTakes = 2000;
      await page.pay();
      await tick(1000);
      open!.$destroy();
      open = null;
      await tick(60_000);
      expect(m.invoices).toBe(1);
      expect(m.launchPayment).not.toHaveBeenCalled();
      expect(m.asked).toEqual([]);
    });

    it('closes the window when the page is left while the window is opening', async () => {
      let opened = (_: unknown) => {};
      m.launchPayment.mockReturnValue(new Promise((done) => (opened = done)));
      await page.pay();
      open!.$destroy();
      open = null;
      opened({ setPaid: m.setPaid, close: m.close });
      await tick(60_000);
      expect(m.close).toHaveBeenCalledOnce();
      expect(m.asked).toEqual([]);
    });

    it('asks a last time 10 minutes after the invoice ends, also right after an error', async () => {
      await page.pay();
      await tick(4_197_000);
      m.answers = [500, 200];
      await tick(3000);
      expect(times().at(-1)).toBe(4200);
      m.answers = [];
      await tick(3_600_000);
      expect(times().at(-1)).toBe(4200);
      expect(times()).toHaveLength(1400);
    });

    it('still accepts a payment at the last ask', async () => {
      await page.pay();
      wallet().onCancelled();
      await tick(4_199_000);
      expect(text()).not.toContain(page.done);
      m.answers = [200];
      await tick(1000);
      expect(text()).toContain(page.done);
    });

    it('goes by the server’s clock when the device’s clock is wrong', async () => {
      m.expiresAt = START / 1000 - 7200 + 3600;
      m.serverAhead = -7_200_000;
      await page.pay();
      await tick(8_000_000);
      expect(times().at(-1)).toBe(4200);
    });

    it('stops after 24 hours when the end of the invoice is unknown', async () => {
      for (const unknown of [undefined, null, 'soon', 0]) {
        m.expiresAt = unknown;
        m.asked = [];
        const from = Date.now();
        await page.pay();
        wallet().onCancelled();
        await tick(90_000_000);
        expect(m.asked.at(-1)!.at + START - from).toBe(86_400_000);
        open!.$destroy();
        document.body.innerHTML = '';
      }
      open = null;
    });

    it('does not start asking when the payment window can’t open', async () => {
      m.launchPayment.mockRejectedValue(new Error('made-up window error'));
      await page.pay();
      await tick(60_000);
      expect(m.asked).toEqual([]);
      expect(text()).toContain('made-up window error');
    });
  });
}

describe('sponsor prices', () => {
  it('offers the Headline Banner by email only, without a price', async () => {
    open = new SponsorPage({ target: document.body });
    await tick();
    await press(/Sponsor Zap.Cooking/);
    const card = [...document.querySelectorAll('a')].find((a) =>
      a.textContent!.includes('Headline Banner')
    )!;
    expect(card.getAttribute('href')).toMatch(/^mailto:support@zap\.cooking\?/);
    expect(card.textContent).toContain('Contact us');
    expect(card.textContent).not.toMatch(/sats|\d/);
    card.addEventListener('click', (e) => e.preventDefault()); // jsdom can't open an email
    card.click();
    await tick();
    expect(text()).not.toContain('2. Create your ad');
  });

  it('shows and charges the listed Kitchen Card prices, with no sale', async () => {
    await pages.sponsor.pay();
    for (const [length, price] of [
      ['24 Hours', '2,500'],
      ['3 Days', '6,000'],
      ['7 Days', '12,500'],
      ['14 Days', '21,000'],
      ['30 Days', '37,500']
    ]) {
      const row = [...document.querySelectorAll('.pricing-row')].find((r) =>
        r.textContent!.startsWith(length)
      )!;
      expect(row.textContent!.match(/[\d,]{3,}/g)).toEqual([price]);
      const choice = [...document.querySelectorAll<HTMLElement>('.duration-card')].find((c) =>
        c.textContent!.trim().startsWith(length)
      )!;
      expect(choice.textContent!.match(/[\d,]{3,}/g)).toEqual([price]);
    }
    expect(text()).toContain('From ⚡ 2,500 sats');
    expect(text()).not.toMatch(/69%|Launch pricing/);
  });

  for (const [length, price] of [
    ['24 Hours', '2,500'],
    ['30 Days', '37,500']
  ]) {
    it(`asks for ${price} sats on the pay button for ${length}`, async () => {
      await pages.sponsor.pay();
      wallet().onCancelled();
      await tick();
      await press(new RegExp(`^${length}`));
      const pay = [...document.querySelectorAll('button')].find((b) =>
        /Pay .* sats/.test(b.textContent!)
      )!;
      expect(pay.textContent).toContain(`Pay ${price} sats`);
    });
  }
});
