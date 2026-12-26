// @vitest-environment jsdom
/**
 * "Manage or cancel membership" on the real Membership page. Someone whose passkey is
 * locked, or whose signer doesn't approve, is told what to do and can still get to
 * billing; support by email stays the second way. Billing is made up.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SvelteComponent } from 'svelte';
import type { Writable } from 'svelte/store';

const ME = 'a'.repeat(64);
const m = vi.hoisted(() => ({
  session: 'ready' as 'ready' | 'signed-out',
  sign: vi.fn(),
  portal: vi.fn()
}));

// Under Node, `svelte` is its server build, whose onMount does nothing.
// @ts-expect-error Svelte ships no types for this path.
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/stores', async () => {
  const { readable } = await import('svelte/store');
  return { page: readable({ url: new URL('https://zap.cooking/membership') }) };
});
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('') };
});
vi.mock('$lib/stores/membershipStatus', async (original: () => Promise<object>) => {
  const { writable } = await import('svelte/store');
  return {
    ...(await original()),
    membershipStatusMap: writable({ ['a'.repeat(64)]: { active: true, tier: 'cook_plus' } }),
    queueMembershipLookup: vi.fn()
  };
});
vi.mock('$lib/auth/sessionReady', () => ({ sessionReadyFor: async () => m.session }));
vi.mock('$lib/nip98', () => ({ signNip98AuthHeader: m.sign }));
vi.mock('../../components/CustomAvatar.svelte', () => import('../../test/Nothing.svelte'));
vi.mock('../../components/CustomName.svelte', () => import('../../test/Nothing.svelte'));
vi.mock('../../components/ContinueAsChip.svelte', () => import('../../test/ContinueStub.svelte'));

import { userPublickey } from '$lib/nostr';
import { lockedVaultPubkey } from '$lib/auth/lockedVault';
import MembershipPage from './+page.svelte';

const account = userPublickey as Writable<string>;
const text = () => document.body.textContent?.replace(/\s+/g, ' ') ?? '';
const manage = () =>
  [...document.querySelectorAll('button')].find((b) =>
    b.textContent?.includes('Manage or cancel membership')
  );
const emailLink = () =>
  document.querySelector<HTMLAnchorElement>('.manage a[href^="mailto:support@zap.cooking"]');
const chip = () => document.querySelector('[data-testid=continue]');
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r));
};
async function pressManage() {
  manage()!.click();
  await settle();
}

let page: SvelteComponent;
beforeEach(() => {
  location.hash = '';
  m.session = 'ready';
  m.sign.mockReset().mockResolvedValue('Nostr made-up');
  m.portal.mockReset().mockReturnValue(Response.json({ url: '#billing' }));
  vi.stubGlobal('fetch', async (url: unknown) =>
    String(url) === '/api/stripe/create-portal-session'
      ? m.portal()
      : new Response('{}', { status: 404 })
  );
  const observer = class {
    observe() {}
    disconnect() {}
  };
  vi.stubGlobal('ResizeObserver', observer);
  vi.stubGlobal('IntersectionObserver', observer);
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {}
  }));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  account.set(ME);
  lockedVaultPubkey.set(null);
  page = new MembershipPage({ target: document.body, props: { data: {} as never } });
});
afterEach(() => {
  vi.useRealTimers();
  page.$destroy();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a locked passkey login', () => {
  beforeEach(() => {
    m.session = 'signed-out';
    m.sign.mockRejectedValue(new Error('no signer'));
    lockedVaultPubkey.set(ME);
  });

  it('says to unlock, with the button for it and support as the second way', async () => {
    await pressManage();
    expect(text()).toContain('Unlock with your passkey');
    expect(chip()).not.toBeNull();
    expect(emailLink()?.href).toContain(ME);
    expect(m.portal).not.toHaveBeenCalled();
  });

  it('opens billing once it is unlocked', async () => {
    await pressManage();
    m.session = 'ready';
    m.sign.mockResolvedValue('Nostr made-up');
    lockedVaultPubkey.set(null);
    account.set(ME);
    await settle();
    expect(text()).not.toContain('Unlock with your passkey');
    await pressManage();
    expect(location.hash).toBe('#billing');
  });

  it('stays on the page, still able to unlock, when the unlock is cancelled', async () => {
    await pressManage();
    account.set(''); // what a cancelled unlock does
    await settle();
    expect(manage()).toBeTruthy();
    expect(chip()).not.toBeNull();
  });

  it('is gone after "Forget this login"', async () => {
    account.set('');
    lockedVaultPubkey.set(null);
    await settle();
    expect(manage()).toBeUndefined();
  });
});

it('does not show the member page to someone who signed out and left a locked login', async () => {
  page.$destroy();
  account.set('');
  lockedVaultPubkey.set(ME);
  page = new MembershipPage({ target: document.body, props: { data: {} as never } });
  await settle();
  expect(manage()).toBeUndefined();
});

describe('a signer', () => {
  it('that refuses: says to check it, and trying again opens billing', async () => {
    m.sign.mockRejectedValueOnce(new Error('denied'));
    await pressManage();
    expect(text()).toContain(
      'We didn’t get approval from your signer. Check your signer and try again'
    );
    expect(emailLink()?.href).toContain(ME);
    expect(m.portal).not.toHaveBeenCalled();
    await pressManage();
    expect(location.hash).toBe('#billing');
  });

  it('that never answers: gives up after a minute, so the button works again', async () => {
    vi.useFakeTimers();
    m.sign.mockReturnValueOnce(new Promise(() => {}));
    manage()!.click();
    await vi.advanceTimersByTimeAsync(59_000);
    expect(manage()!.disabled).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(manage()!.disabled).toBe(false);
    expect(text()).toContain(
      'We didn’t get approval from your signer. Check your signer and try again'
    );
  });
});

it('a member without a card subscription still gets support', async () => {
  m.portal.mockReturnValue(Response.json({ error: 'none' }, { status: 404 }));
  await pressManage();
  expect(text()).toContain('Contact support to cancel your membership.');
});
