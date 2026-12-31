// @vitest-environment jsdom
/** Paying an invoice in a note: one that may still go through isn't offered again. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SvelteComponent } from 'svelte';
import { completed, pending } from '$lib/wallet/paymentOutcome';

const m = vi.hoisted(() => ({
  sendPayment: vi.fn(),
  launchPayment: vi.fn(),
  notice: null as string | null,
  payer: null as unknown as import('svelte/store').Writable<string | null>,
  paysInApp: null as unknown as import('svelte/store').Writable<boolean>
}));

// @ts-expect-error Svelte ships no types for this path.
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('@gandlaf21/bolt11-decode', () => ({
  decode: () => ({
    sections: [
      { name: 'amount', value: '21000' },
      { name: 'timestamp', value: Math.floor(Date.now() / 1000) },
      { name: 'expiry', value: 3600 }
    ]
  })
}));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('a'.repeat(64)) };
});
vi.mock('$lib/wallet', () => ({ sendPayment: m.sendPayment }));
vi.mock('$lib/wallet/payer', async () => {
  const { writable } = await import('svelte/store');
  m.payer = writable<string | null>(null);
  m.paysInApp = writable(false);
  return { payer: m.payer, paysInApp: m.paysInApp, standInNotice: () => m.notice };
});
vi.mock('$lib/lightningService', () => ({ lightningService: { launchPayment: m.launchPayment } }));
vi.mock('$lib/profileStore', async () => {
  const { writable } = await import('svelte/store');
  return { profileFor: () => writable({}) };
});
vi.mock('$lib/zapOffer', () => ({ canOfferZapToProfile: () => true }));
vi.mock('$lib/auth/requireAuth', () => ({ requireAuth: async () => true }));
vi.mock('$lib/engagementCache', () => ({ fetchEngagement: vi.fn() }));
vi.mock('$lib/oneTapZap', () => ({ sendZapAmount: vi.fn() }));

import { get } from 'svelte/store';
import { toasts } from '$lib/toast';
import LightningInvoiceCard from './LightningInvoiceCard.svelte';

let card: SvelteComponent;
const wait = () => new Promise((r) => setTimeout(r, 10));
const payButton = () => document.querySelector<HTMLButtonElement>('.ln-pay-btn')!;
const says = () => payButton().textContent?.trim();

beforeEach(() => {
  m.sendPayment.mockReset();
  m.launchPayment.mockReset();
  m.notice = null;
  toasts.set([]);
  m.payer.set('spark');
  m.paysInApp.set(true);
  card = new LightningInvoiceCard({
    target: document.body,
    props: { invoice: 'lnbc-made-up', event: { id: '1', pubkey: 'b'.repeat(64) } as never }
  });
});
afterEach(() => {
  card.$destroy();
  document.body.innerHTML = '';
});

it('a payment that may still go through is not offered again, nor a zap instead', async () => {
  m.sendPayment.mockResolvedValue(pending());
  payButton().click();
  await wait();
  expect(says()).toBe('Pending');
  expect(payButton().disabled).toBe(true);
  payButton().click();
  await wait();
  expect(m.sendPayment).toHaveBeenCalledTimes(1);
  expect(document.querySelector('.ln-zap-fallback')).toBeNull();
});

it('one that went through says so', async () => {
  m.sendPayment.mockResolvedValue(completed('made-up'));
  payButton().click();
  await wait();
  expect(says()).toBe('✓ Paid');
});

it('Bitcoin Connect pays in its own window, and closing that is not a payment', async () => {
  m.payer.set('bitcoin-connect');
  m.paysInApp.set(false);
  await wait();
  m.launchPayment.mockImplementationOnce(async (o: any) => o.onCancelled());
  payButton().click();
  await wait();
  expect(says()).toBe('Pay');
  m.launchPayment.mockImplementationOnce(async (o: any) => o.onPaid({ preimage: 'made-up' }));
  payButton().click();
  await wait();
  expect(says()).toBe('✓ Paid');
  expect(m.sendPayment).not.toHaveBeenCalled();
});

it('with no wallet it cannot be pressed', async () => {
  m.payer.set(null);
  await wait();
  expect(payButton().disabled).toBe(true);
});

it('says so before another wallet pays than the one they picked', async () => {
  const said = () => get(toasts).map((t) => t.message);
  m.notice = "Sidecar isn't available, so your Spark wallet is paying.";
  let before: string[] = [];
  m.sendPayment.mockImplementation(async () => {
    before = said();
    return completed('made-up');
  });
  payButton().click();
  await wait();
  expect(before).toEqual([m.notice]);
});

it('says nothing when the one they picked pays', async () => {
  m.sendPayment.mockResolvedValue(completed('made-up'));
  payButton().click();
  await wait();
  expect(m.sendPayment).toHaveBeenCalledTimes(1);
  expect(get(toasts)).toEqual([]);
});
