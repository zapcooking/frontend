// @vitest-environment jsdom
/** What the top of the wallet shows, big and small. */
import { afterEach, expect, it, vi } from 'vitest';
import { tick } from 'svelte';

vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));

import { displayCurrency } from '$lib/currencyStore';
import WalletHeader from './WalletHeader.svelte';

let header: WalletHeader | null = null;
afterEach(() => {
  header?.$destroy();
  header = null;
  vi.useRealTimers();
});

function show(props: Record<string, unknown> = {}) {
  header = new WalletHeader({
    target: document.body,
    props: { kind: 'nwc', name: 'Hub', sats: 49056, address: 'cook@example.com', actions: true, ...props }
  });
  return header;
}
const labels = () =>
  [...document.querySelectorAll('button')].map((b) => (b.getAttribute('aria-label') ?? b.textContent ?? '').replace(/\s+/g, ' ').trim());

it('puts the balance and its buttons first, then the wallet and its address', () => {
  show();
  expect(labels()).toEqual([
    '49,056',
    'Hide balance',
    'Refresh wallet',
    'Wallet settings',
    'Close',
    'Hub, change wallet',
    'Copy Lightning address cook@example.com',
    'Receive',
    'Send'
  ]);
});

it('keeps the balance and its buttons when small', () => {
  show({ compact: true });
  expect(labels()).toEqual(['49,056 sats', 'Hide balance', 'Refresh wallet', 'Wallet settings', 'Close']);
});

it('says so for a moment once the address is copied', async () => {
  vi.useFakeTimers();
  const copied: string[] = [];
  show().$on('copyAddress', (e: CustomEvent<string>) => copied.push(e.detail));
  document.querySelector<HTMLButtonElement>('.address')!.click();
  expect(copied).toEqual(['cook@example.com']);
  header!.showCopied();
  await tick();
  expect(labels()).toContain('Lightning address copied');
  vi.advanceTimersByTime(2000);
  await tick();
  expect(labels()).toContain('Copy Lightning address cook@example.com');
});

it('has no address to copy where the wallet gives none', () => {
  show({ address: null });
  expect(document.querySelector('.address')).toBeNull();
});

const under = () => document.querySelector('.under .unit')?.textContent;
const currency = () => document.querySelector<HTMLSelectElement>('.currency select');

it('names the dollars it holds, also while they are hidden, and offers no other currency', async () => {
  show({ kind: 'spark', sats: 0, stable: '$62.34', stableUnit: 'USDB', note: 'Held in dollars' });
  expect(labels()[0]).toBe('$62.34');
  expect(under()).toBe('USDB · Held in dollars');
  expect(currency()).toBeNull();
  header!.$set({ visible: false });
  await tick();
  expect(labels()[0]).toBe('$•••');
  header!.$set({ compact: true });
  await tick();
  expect(labels()[0]).toBe('$••• USDB');
});

it('shows the sats under an amount in another currency, unless the balance is hidden', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ BTC: { EUR: 50000 } }));
  try {
    show();
    expect(under()).toBe('sats');
    currency()!.value = 'EUR';
    currency()!.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(document.querySelector('.amount')!.textContent).toContain('24,53'));
    expect(under()).toBe('49,056 sats');
    header!.$set({ visible: false });
    await tick();
    expect(under()).toBe('••• sats');
  } finally {
    displayCurrency.setCurrency('SATS');
    vi.unstubAllGlobals();
  }
});

it('has no currency to pick while the balance is not known', () => {
  show({ sats: null });
  expect(currency()).toBeNull();
});

it('says so in words when the address comes from their profile', async () => {
  show({ kind: 'webln', name: 'Sidecar', fromProfile: true });
  expect(labels()).toContain('Copy Lightning address cook@example.com, from your profile');
  expect(document.querySelector<HTMLElement>('.address')!.title).toBe('From your profile: cook@example.com');
  const words = () => document.querySelector('.address')!.textContent!.replace(/\s+/g, ' ').trim();
  expect(words()).toBe('cook@example.com From your profile');
  header!.$set({ fromProfile: false });
  await tick();
  expect(words()).toBe('cook@example.com');
});
