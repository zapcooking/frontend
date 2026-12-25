// @vitest-environment jsdom
/** ZC-SEC-009: what the page after payment says when a payment doesn't name this account. */
import { nip19 } from 'nostr-tools';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const ME = 'a'.repeat(64);

// Tests get Svelte's server build, where onMount does nothing.
// @ts-expect-error it has no types
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/stores', async () => {
  const { readable } = await import('svelte/store');
  const url = new URL('https://zap.cooking/membership/confirmation?tier=cook&session_id=cs_1');
  return { page: readable({ url }) };
});
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('a'.repeat(64)) };
});
vi.mock('$lib/nip05Service', () => ({}));
vi.mock('$lib/membership/cardCheckout', () => ({}));
vi.mock('$lib/stores/membershipStatus', () => ({ refreshMembership: vi.fn() }));

import { unmatchedAnswer } from '$lib/paymentAnswers.server';
import Confirmation from './confirmation/+page.svelte';

let open: { $destroy(): void };
beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('fetch', async () => unmatchedAnswer());
  open = new Confirmation({ target: document.body });
});
afterEach(() => {
  open.$destroy();
  vi.unstubAllGlobals();
});

it("says we couldn't match it, not to pay again, and what to do instead", async () => {
  await vi.waitFor(() => expect(document.querySelector('.checkout-notice h1')).not.toBeNull());
  const text = document.body.textContent!.replace(/\s+/g, ' ');
  expect(text).toContain("We couldn't match this payment to your account");
  expect(text).toContain(
    "Please don't pay again. If you paid with another account, sign in with that one and open this page again. Otherwise, email us and we'll sort it out with you."
  );
  expect(text).not.toContain('Welcome to');
  const link = document.querySelector<HTMLAnchorElement>('.checkout-notice a')!;
  expect(link.textContent!.trim()).toBe('Email support@zap.cooking');
  expect(decodeURIComponent(link.href)).toContain(`My account: ${nip19.npubEncode(ME)}`);
});
