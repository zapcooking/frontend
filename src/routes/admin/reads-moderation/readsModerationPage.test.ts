// @vitest-environment jsdom

/** Opened straight from the link in an admin message, before the sign-in is ready. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Writable } from 'svelte/store';
import { ADMIN_PUBKEY } from '$lib/adminAuth';

const auth = vi.hoisted(() => ({ ready: () => {}, restored: Promise.resolve() }));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('') };
});
vi.mock('$lib/authManager', () => ({
  whenAuthManagerCreated: async () => ({ whenRestored: () => auth.restored })
}));
vi.mock('$lib/nip98', () => ({ signNip98AuthHeader: vi.fn() }));

import { userPublickey } from '$lib/nostr';
import { signNip98AuthHeader } from '$lib/nip98';
import Page from './+page.svelte';

const account = userPublickey as Writable<string>;
const sign = vi.mocked(signNip98AuthHeader);
const lists = { blockedPubkeys: [], blockedEventIds: [], blockedNaddrs: [], denylist: [] };
const queue = { open: [], handled: [], openTotal: 0, handledTotal: 0, hits: [], incomplete: false };
const says = (text: string) =>
  vi.waitFor(() => expect(document.body.textContent).toContain(text));
const settle = () => new Promise((done) => setTimeout(done, 20));

let page: Page;
beforeEach(() => {
  auth.restored = new Promise((done) => (auth.ready = done));
  sign.mockReset().mockResolvedValue('Nostr made-up');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify({ lists, queue })))
  );
  account.set(ADMIN_PUBKEY);
  page = new Page({ target: document.body });
});
afterEach(() => {
  page.$destroy();
  vi.unstubAllGlobals();
});

it('waits for the sign-in, then shows the reports', async () => {
  await settle();
  expect(sign).not.toHaveBeenCalled();
  await says('Loading…');
  auth.ready();
  await says('Open reports');
});

it('asks to sign in when the sign-in is gone, and loads once it is back', async () => {
  account.set('');
  auth.ready();
  await says('Sign in with the admin account');
  await settle();
  expect(sign).not.toHaveBeenCalled();
  account.set(ADMIN_PUBKEY);
  await says('Open reports');
});

it('can be tried again after it fails', async () => {
  sign.mockRejectedValueOnce(new Error('locked'));
  auth.ready();
  await says('locked');
  [...document.querySelectorAll('button')].find((b) => b.textContent === 'Try again')!.click();
  await says('Open reports');
});
