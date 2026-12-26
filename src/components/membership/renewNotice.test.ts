// @vitest-environment jsdom
/** The bar itself: it follows what's saved, and shares the bottom of the screen. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { get, type Writable } from 'svelte/store';

const ME = 'a'.repeat(64);
const DAY = 24 * 60 * 60 * 1000;

const app = vi.hoisted(() => ({
  page: undefined as any,
  pubkey: undefined as any,
  statuses: undefined as any,
  asked: [] as string[]
}));
// Tests get Svelte's server build, where onMount does nothing.
// @ts-expect-error it has no types
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$app/stores', async () => {
  const { writable } = await import('svelte/store');
  app.page = writable({ url: new URL('https://zap.cooking/feed') });
  return { page: app.page };
});
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  app.pubkey = writable('a'.repeat(64));
  return { ndk: writable({}), userPublickey: app.pubkey };
});
vi.mock('$lib/stores/membershipStatus', async () => {
  const { writable } = await import('svelte/store');
  app.statuses = writable({});
  return {
    membershipStatusMap: app.statuses,
    queueMembershipLookup: (pubkey: string) => void app.asked.push(pubkey)
  };
});
vi.mock('$lib/wallet/walletModalStore', async () => {
  const { writable } = await import('svelte/store');
  return { walletModalOpen: writable(false) };
});
vi.mock('$lib/stores/streamPlayer', async () => {
  const { writable } = await import('svelte/store');
  return { streamPlayer: writable({ item: null, surface: null }) };
});

import { APP_BANNER_DOCK_OWNER } from '$lib/appBanner';
import { PROMO_BAR_DOCK_OWNER } from '$lib/cookPlusPromoBar';
import { INBOX_NOTICE_DOCK_OWNER, LESS_URGENT_BARS } from '$lib/inboxNotice';
import {
  LIGHTNING_TERM_PREFIX,
  RENEW_NOTICE_DOCK_OWNER,
  rememberPayment
} from '$lib/membership/renewNotice';
import {
  bottomDockHeldBy,
  bottomDockOccupiedByOther,
  setBottomDockClaim
} from '$lib/stores/bottomDock';
import { closeMonoComposer, openMonoComposer } from '$lib/monoComposerStore';
import { loginOverlayOpen } from '$lib/stores/loginOverlay';
import RenewNotice from './RenewNotice.svelte';

let bar: { $destroy(): void } | undefined;
const held = bottomDockHeldBy(RENEW_NOTICE_DOCK_OWNER);
const tick = () => new Promise((r) => setTimeout(r, 5));
const shown = () => document.querySelector('[data-testid="renew-notice"]');
const goTo = (path: string) => app.page.set({ url: new URL(path, 'https://zap.cooking') });

function saveEnd(fromNow: number, active = true) {
  const end = new Date(Date.now() + fromNow).toISOString();
  rememberPayment({ pubkey: ME, product: 'cook', period: 'monthly' }, end);
  const state = active ? 'active' : 'inactive';
  app.statuses.set({ [ME]: { active, state, tier: 'standard', expiresAt: end } });
}
function mount() {
  bar = new RenewNotice({ target: document.body });
  return tick();
}

beforeEach(() => {
  document.body.innerHTML = '';
  localStorage.clear();
  localStorage.setItem('nostrcooking_loggedInPublicKey', ME);
  app.asked = [];
  app.pubkey.set(ME);
  app.statuses.set({});
  goTo('/feed');
});
afterEach(() => {
  bar?.$destroy();
  bar = undefined;
  for (const owner of ['page', INBOX_NOTICE_DOCK_OWNER, PROMO_BAR_DOCK_OWNER])
    setBottomDockClaim(owner, false);
});

it('shows near the end, with Renew opening their plan, and closes', async () => {
  saveEnd(3 * DAY);
  await mount();
  expect(shown()!.textContent).toMatch(/Your Cook\+ ends on .+\. It won't renew by itself\./);
  expect(shown()!.querySelector('a')!.textContent).toBe('Renew');
  expect(shown()!.querySelector('a')!.getAttribute('href')).toBe(
    '/membership/cook-plus-checkout?period=monthly'
  );
  expect(get(held)).toBe(true);
  shown()!.querySelector('button')!.click();
  await tick();
  expect(shown()).toBeNull();
  expect(get(held)).toBe(false);
});

it('in an old tab: closing it takes it away without closing the next one', async () => {
  saveEnd(3 * DAY);
  await mount();
  const key = LIGHTNING_TERM_PREFIX + ME;
  const next = { ...JSON.parse(localStorage.getItem(key)!), end: Date.now() + 33 * DAY };
  localStorage.setItem(key, JSON.stringify(next));
  shown()!.querySelector('button')!.click();
  await tick();
  expect(shown()).toBeNull();
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual(next);
});

it('says it ended, once it has', async () => {
  saveEnd(-DAY, false);
  await mount();
  expect(shown()!.textContent).toMatch(/Your Cook\+ ended on .+\./);
});

it('asks the server only for a member near the end', async () => {
  await mount();
  expect(app.asked).toEqual([]);
  saveEnd(30 * DAY);
  await tick();
  expect(app.asked).toEqual([]);
  saveEnd(3 * DAY);
  await tick();
  expect(app.asked).toContain(ME);
  expect(shown()).not.toBeNull();
});

it('goes when they renew, sign out or switch account', async () => {
  saveEnd(3 * DAY);
  await mount();
  rememberPayment(
    { pubkey: ME, product: 'cook', period: 'monthly' },
    new Date(Date.now() + 33 * DAY).toISOString()
  );
  await tick();
  expect(shown()).toBeNull();
  saveEnd(3 * DAY);
  await tick();
  expect(shown()).not.toBeNull();
  for (const other of ['', 'b'.repeat(64)]) {
    app.pubkey.set(other);
    await tick();
    expect(shown()).toBeNull();
  }
});

it('stays off checkout and waits for overlays', async () => {
  saveEnd(3 * DAY);
  await mount();
  goTo('/membership/cook-plus-checkout');
  await tick();
  expect(shown()).toBeNull();
  goTo('/membership');
  await tick();
  expect(shown()).not.toBeNull();
  loginOverlayOpen.set(true as never);
  await tick();
  expect(shown()).toBeNull();
  loginOverlayOpen.set(false as never);
  await tick();
  expect(shown()).not.toBeNull();
  openMonoComposer('notes');
  await tick();
  expect(shown()).toBeNull();
  closeMonoComposer();
  await tick();
  expect(shown()).not.toBeNull();
});

it('gives way to a page bar and the inbox notice, but not to the Cook+ and app bars', async () => {
  saveEnd(3 * DAY);
  await mount();
  for (const owner of ['page', INBOX_NOTICE_DOCK_OWNER]) {
    setBottomDockClaim(owner, true);
    await tick();
    expect(shown(), owner).toBeNull();
    setBottomDockClaim(owner, false);
    await tick();
    expect(shown(), owner).not.toBeNull();
  }
  for (const owner of [PROMO_BAR_DOCK_OWNER, APP_BANNER_DOCK_OWNER]) {
    setBottomDockClaim(owner, true);
    await tick();
    expect(shown(), owner).not.toBeNull();
    setBottomDockClaim(owner, false);
  }
  // The inbox notice doesn't wait for this one, or neither would show.
  const inboxWaits: Pick<Writable<boolean>, 'subscribe'> = bottomDockOccupiedByOther(
    INBOX_NOTICE_DOCK_OWNER,
    LESS_URGENT_BARS
  );
  expect(get(held)).toBe(true);
  expect(get(inboxWaits)).toBe(false);
});
