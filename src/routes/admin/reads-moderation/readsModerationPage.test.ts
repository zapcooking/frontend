// @vitest-environment jsdom

/** Opened straight from the link in an admin message, before the sign-in is ready. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Writable } from 'svelte/store';
import { nip19 } from 'nostr-tools';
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
const queue = { open: [] as object[], handled: [], openTotal: 0, handledTotal: 0, hits: [], incomplete: false };
const says = (text: string) =>
  vi.waitFor(() => expect(document.body.textContent).toContain(text));
const button = (name: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent!.trim() === name)!;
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
  button('Try again').click();
  await says('Open reports');
});

it('hides a post by its address only when that was checked, and says when it was not', async () => {
  const [id, author] = ['1'.repeat(64), 'a'.repeat(64)];
  const naddr = nip19.naddrEncode({ kind: 30023, pubkey: author, identifier: 'pie' });
  const at = '2026-12-24T15:00:00.000Z';
  const item = {
    ...{ id: 'other:1', urgent: false, eventId: id, pubkey: author, naddr, count: 1 },
    ...{ reasons: { spam: 3 }, apps: { web: 2, ios: 1 }, first: at, last: at, notes: [], moreNotes: 0, open: true }
  };
  const cases = [
    [{ ...item, addressChecked: false }, 'Address, not checked:', nip19.noteEncode(id)],
    [{ ...item, addressChecked: true }, 'Address:', naddr],
    [{ ...item, eventId: '', addressChecked: false }, 'Address:', naddr]
  ] as const;
  auth.ready();
  await says('Open reports');
  for (const [report, label, hides] of cases) {
    queue.open = [report];
    queue.openTotal = 1;
    page.$destroy();
    page = new Page({ target: document.body });
    await says(label);
    await says('Sent from: website (2), iPhone app');
    button('Hide post everywhere').click();
    await says('from everyone?');
    expect(document.querySelector('.ask .mono')!.textContent).toBe(hides);
  }
});
