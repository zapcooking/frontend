// @vitest-environment jsdom
/** The real sponsor and boost pages keep asking until a payment is saved. Nothing here opens a connection. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SvelteComponent } from 'svelte';

const m = vi.hoisted(() => ({
  launchPayment: vi.fn(),
  setPaid: vi.fn(),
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
      type(
        0,
        nip19.naddrEncode({ kind: 30023, pubkey: 'c'.repeat(64), identifier: 'soup', relays: [] })
      );
      await tick();
      await press(/^(Fetch|Load|Find|Go)/);
      await press(/Pay .* sats/);
    },
    done: "You're boosted!",
    body: { boostId: 'id1', receiveRequestId: 'rr1' }
  },
  sponsor: {
    async pay() {
      open = new SponsorPage({ target: document.body });
      await tick();
      await press(/Sponsor Zap.Cooking/);
      await press(/Headline/);
      type(0, 'Jam');
      type(1, 'Good jam');
      type(2, 'https://shop.example');
      await tick();
      await press(/Pay .* sats/);
    },
    done: "You're live!",
    body: { sponsorId: 'id1', receiveRequestId: 'rr1' }
  }
};

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000 });
  m.answers = [];
  m.asked = [];
  m.invoices = 0;
  m.setPaid.mockReset();
  m.launchPayment.mockReset().mockResolvedValue({ setPaid: m.setPaid });
  vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
    if (String(url).endsWith('/create-invoice')) {
      const n = ++m.invoices;
      return Response.json({
        invoice: 'lnbc-made-up',
        boostId: `id${n}`,
        sponsorId: `id${n}`,
        receiveRequestId: `rr${n}`
      });
    }
    if (String(url).endsWith('/verify-payment')) {
      m.asked.push({ at: Date.now() - 1_800_000_000_000, body: JSON.parse(String(init!.body)) });
      const status = m.answers.shift() ?? 402;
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

    it('asks only about the newest payment', async () => {
      await page.pay();
      wallet().onCancelled();
      await tick();
      await press(/Pay .* sats/);
      await tick(9000);
      expect(m.asked).toHaveLength(3);
      expect(JSON.stringify(m.asked)).not.toContain('rr1');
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
