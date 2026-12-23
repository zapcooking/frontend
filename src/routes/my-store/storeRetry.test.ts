// @vitest-environment jsdom
/**
 * "We couldn't load your store right now." for a member with listings and no
 * store: "Try again" also asks again whether they have one. These are the real
 * pages and the real check, with made-up relays.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SvelteComponent } from 'svelte';

const ME = 'a'.repeat(64);

// Tests get Svelte's server build, where onMount does nothing.
// @ts-expect-error it has no types
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('a'.repeat(64)) };
});
vi.mock('$lib/membership/ownStatus', () => ({
  fetchOwnMembership: async () => ({ state: 'active' })
}));
vi.mock('$lib/marketplace/kitchens', async () => ({
  parseKitchenEvent: (e: { content: string }) => JSON.parse(e.content),
  fetchKitchenByPubkey: vi.fn(async () => null)
}));
vi.mock('$lib/marketplace/products', () => ({
  MARKETPLACE_RELAYS: ['wss://one', 'wss://two'],
  fetchSellerProducts: vi.fn(async () => [{ event: { id: 'salt' } }]),
  deleteProduct: vi.fn(),
  relistProduct: vi.fn(),
  getRelistCooldownRemaining: () => 0
}));
vi.mock('../../components/marketplace/ProductCard.svelte', async () => ({
  default: (await import('../../components/PanLoader.svelte')).default
}));

import { fetchKitchenByPubkey } from '$lib/marketplace/kitchens';
import { fetchSellerProducts } from '$lib/marketplace/products';
import MyStore from './+page.svelte';
import Kitchen from './kitchen/+page.svelte';

const FAILED = "We couldn't load your store right now.";
const made = (kind: number) => ({
  id: String(kind).padStart(64, '0'),
  pubkey: ME,
  created_at: 1_600_000_000,
  kind,
  tags: [['d', 'x']],
  content: '{"name":"My shop"}',
  sig: 's'
});

let secondRelay: 'down' | 'waits' | 'up';
let has: ReturnType<typeof made>[];
let asked: number;
/** Finishes the answers held back while the second relay "waits". */
let answerNow: (() => void)[];

class Relay {
  onopen?: () => void;
  onmessage?: (m: { data: string }) => void;
  onerror?: () => void;
  constructor(private url: string) {
    const down = url.includes('two') && secondRelay === 'down';
    queueMicrotask(() => (down ? this.onerror?.() : this.onopen?.()));
  }
  send(raw: string) {
    const [type, id] = JSON.parse(raw);
    if (type !== 'REQ') return;
    asked++;
    const answer = () => {
      for (const e of has) this.onmessage?.({ data: JSON.stringify(['EVENT', id, e]) });
      this.onmessage?.({ data: JSON.stringify(['EOSE', id]) });
    };
    if (this.url.includes('two') && secondRelay === 'waits') answerNow.push(answer);
    else answer();
  }
  close() {}
}

const text = () => document.body.textContent!.replace(/\s+/g, ' ');
const tryAgain = () =>
  [...document.querySelectorAll('button')].find((b) => b.textContent!.trim() === 'Try again');
const failedShown = () =>
  vi.waitFor(() => {
    expect(text()).toContain(FAILED);
    expect(tryAgain()).toBeTruthy();
  });

let page: SvelteComponent;
beforeEach(() => {
  document.body.innerHTML = '';
  localStorage.clear();
  localStorage.setItem('zc_seller_ack', '1');
  vi.clearAllMocks();
  vi.mocked(fetchKitchenByPubkey).mockResolvedValue(null);
  secondRelay = 'down';
  has = [made(30402)];
  asked = 0;
  answerNow = [];
  vi.stubGlobal('WebSocket', Relay);
});
afterEach(() => {
  page.$destroy();
  vi.unstubAllGlobals();
});

for (const [name, Page] of [
  ['/my-store', MyStore],
  ['/my-store/kitchen', Kitchen]
] as const) {
  it(`${name}: Try again clears the message once both relays say there's no store`, async () => {
    page = new Page({ target: document.body });
    await failedShown();

    // Still down: the message and the button stay.
    const before = asked;
    tryAgain()!.click();
    await vi.waitFor(() => expect(asked).toBeGreaterThan(before));
    await failedShown();

    secondRelay = 'up';
    tryAgain()!.click();
    await vi.waitFor(() => expect(text()).toContain('Create Store'));
    expect(text()).not.toContain(FAILED);
  });

  it(`${name}: a store we know they have never turns into "Create Store"`, async () => {
    has = [made(30017)];
    page = new Page({ target: document.body });
    await failedShown();
    has = [];
    secondRelay = 'up';
    tryAgain()!.click();
    await vi.waitFor(() => expect(fetchKitchenByPubkey).toHaveBeenCalledTimes(2));
    await failedShown();
    expect(text()).not.toContain('Create Store');
  });
}

it('/my-store keeps the listings on screen while the check repeats', async () => {
  page = new MyStore({ target: document.body });
  await failedShown();
  await vi.waitFor(() => expect(text()).toContain('1 product listed'));

  secondRelay = 'waits';
  const before = asked;
  tryAgain()!.click();
  await vi.waitFor(() => expect(answerNow.length).toBe(1));
  expect(asked).toBe(before + 2);
  expect(text()).not.toContain(FAILED);
  expect(text()).toContain('1 product listed');
  expect(fetchSellerProducts).toHaveBeenCalledTimes(1);

  answerNow[0]();
  await vi.waitFor(() => expect(text()).toContain('Create Store'));
  expect(text()).toContain('1 product listed');
});
