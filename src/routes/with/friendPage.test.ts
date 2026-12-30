// @vitest-environment jsdom
/** Opening a friend's link: who sees which button, and what pressing it does. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { get, writable } from 'svelte/store';
import { nip19 } from 'nostr-tools';

const SENDER = 'ab'.repeat(32);
const OTHER = 'cd'.repeat(32);
const ME = 'ef'.repeat(32);
const h = vi.hoisted(() => ({
  goto: vi.fn(async () => {}),
  updateFollows: vi.fn(),
  requireAuth: vi.fn(),
  follows: [] as string[]
}));
// @ts-expect-error Svelte ships no types for this path.
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$app/navigation', () => ({ goto: h.goto }));
vi.mock('$app/stores', () => ({ page: writable({ params: { who: '' } }) }));
vi.mock('$lib/nostr', () => ({
  ndk: writable({ fetchEvent: async () => ({ tags: h.follows.map((p: string) => ['p', p]) }) }),
  userPublickey: writable('')
}));
vi.mock('$lib/auth/requireAuth', () => ({ requireAuth: h.requireAuth }));
vi.mock('$lib/followUpdate', () => ({ updateFollows: h.updateFollows, followErrorMessage: () => 'It did not save.' }));
vi.mock('$lib/profileSearchService', () => ({ formatNpub: () => 'npub1ab...cd' }));
vi.mock('$lib/profileStore', () => ({
  profileFor: (pubkey: string) =>
    writable({ status: 'found', profile: pubkey === OTHER ? {} : { name: 'Daniel' } })
}));
vi.mock('../../components/Avatar.svelte', () => import('../../components/icons/BitcoinConnectLogo.svelte'));

import { page } from '$app/stores';
import { userPublickey } from '$lib/nostr';
import FriendPage from './[who]/+page.svelte';

const open = (pubkey: string) =>
  (page as unknown as ReturnType<typeof writable<object>>).set({ params: { who: nip19.npubEncode(pubkey) } });
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
const buttons = () => [...document.querySelectorAll('button')].map((b) => b.textContent!.trim());
async function press(name: string) {
  [...document.querySelectorAll('button')].find((b) => b.textContent!.trim() === name)!.click();
  await settle();
}
const PROFILE = [`/user/${nip19.npubEncode(SENDER)}`];

let view: FriendPage | null = null;
async function show(me = '') {
  userPublickey.set(me);
  open(SENDER);
  view = new FriendPage({ target: document.body });
  await settle();
}
beforeEach(() => {
  h.follows = [];
  h.goto.mockClear();
  h.updateFollows.mockReset().mockResolvedValue(new Set());
  h.requireAuth.mockReset().mockResolvedValue(true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  view?.$destroy();
  view = null;
});

it('follows after joining, as the account that just signed in', async () => {
  await show();
  expect(buttons()).toEqual(['Join free', 'Sign in']);
  h.requireAuth.mockImplementation(async () => {
    userPublickey.set(ME);
    return true;
  });
  await press('Join free');
  expect(h.requireAuth.mock.calls[0][0]).toEqual({ kind: 'follow', reason: 'Sign in to follow Daniel', signup: true });
  expect(h.updateFollows.mock.calls.map((c: unknown[]) => c.slice(1))).toEqual([[ME, { add: [SENDER] }]]);
  expect(h.goto.mock.calls).toEqual([PROFILE]);
});

it('does nothing when sign-in is closed, and never follows just by opening', async () => {
  await show();
  h.requireAuth.mockResolvedValue(false);
  await press('Sign in');
  expect(h.requireAuth.mock.calls[0][0].signup).toBe(false);
  expect(h.updateFollows).not.toHaveBeenCalled();
  expect(h.goto).not.toHaveBeenCalled();
});

it('offers the profile to someone who already follows them', async () => {
  h.follows = [OTHER, SENDER];
  await show(ME);
  expect(buttons()).toEqual(['See their recipes']);
  await press('See their recipes');
  expect(h.updateFollows).not.toHaveBeenCalled();
  expect(h.goto.mock.calls).toEqual([PROFILE]);
});

it('sends the sender to their own link, also when they sign in from it', async () => {
  await show();
  h.requireAuth.mockImplementation(async () => {
    userPublickey.set(SENDER);
    return true;
  });
  await press('Sign in');
  expect(h.updateFollows).not.toHaveBeenCalled();
  expect(h.goto.mock.calls).toEqual([['/with', { replaceState: true }]]);
});

it('says so when it did not save, and can be tried again', async () => {
  await show(ME);
  h.updateFollows.mockRejectedValueOnce(new Error('no'));
  await press('Follow');
  expect(document.querySelector('[role=alert]')!.textContent).toBe('It did not save.');
  expect(h.goto).not.toHaveBeenCalled();
  await press('Follow');
  expect(document.querySelector('[role=alert]')).toBeNull();
  expect(h.goto.mock.calls).toEqual([PROFILE]);
});

it('leaves them alone once they went to another page', async () => {
  await show(ME);
  let saved = () => {};
  h.updateFollows.mockReturnValue(new Promise<void>((resolve) => (saved = resolve)));
  await press('Follow');
  view!.$destroy();
  view = null;
  saved();
  await settle();
  expect(h.goto).not.toHaveBeenCalled();

  await show();
  let signedIn = (_: boolean) => {};
  h.requireAuth.mockReturnValue(new Promise<boolean>((resolve) => (signedIn = resolve)));
  await press('Join free');
  view!.$destroy();
  view = null;
  userPublickey.set(ME);
  signedIn(true);
  await settle();
  expect(h.updateFollows).toHaveBeenCalledTimes(1);
});

it("keeps one invite's error off the next one", async () => {
  await show(ME);
  let fail = () => {};
  h.updateFollows.mockReturnValue(new Promise<void>((_, reject) => (fail = () => reject(new Error('no')))));
  await press('Follow');
  expect(buttons()).toEqual(['Following…']);
  open(OTHER);
  await settle();
  expect(buttons()).toEqual(['Follow']);
  expect(document.querySelector('h1')!.textContent!.trim()).toBe('npub1ab...cd');
  fail();
  await settle();
  expect(document.querySelector('[role=alert]')).toBeNull();
  expect(get(userPublickey)).toBe(ME);
});
