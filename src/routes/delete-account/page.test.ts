// @vitest-environment jsdom
/** The request box: it waits for the signer, and never shows one account's answer to another. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { get, type Writable } from 'svelte/store';

const ME = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);

const h = vi.hoisted(() => ({ sign: undefined as unknown as () => Promise<string> }));
// Tests get Svelte's server build, where onMount does nothing.
// @ts-expect-error it has no types
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('') };
});
vi.mock('$lib/nip98', () => ({ signNip98AuthHeader: () => h.sign() }));

import { ndk, userPublickey } from '$lib/nostr';
import Page from './+page.svelte';

const account = userPublickey as Writable<string>;
/** As authManager does it: on the object, with no store update. */
const setSigner = (on: boolean) => {
  (get(ndk) as unknown as { signer?: object }).signer = on ? {} : undefined;
};
const text = () => document.body.textContent ?? '';
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const CHECKING = 'Checking your sign-in…';
const KEY_ONLY = 'signed in with a public key only';
const DELETE = 'Delete my account';
const YES = 'Yes, delete my account';

let page: { $destroy(): void } | undefined;
const fetched = vi.fn();
async function open(pubkey = ME) {
  account.set(pubkey);
  page = new Page({ target: document.body });
  await wait(0);
}
async function press(label: string) {
  button(label)!.click();
  await wait(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = '';
  setSigner(false);
  h.sign = async () => 'Nostr made-up';
  fetched.mockReset();
  fetched.mockResolvedValue({ status: 202, json: async () => ({ billing: 'cancelled' }) });
  vi.stubGlobal('fetch', fetched);
});
afterEach(() => {
  page?.$destroy();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('shows the button at once when the signer is there', async () => {
  setSigner(true);
  await open();
  expect(button(DELETE)).toBeTruthy();
  expect(text()).not.toContain(CHECKING);
});

it('shows the button when the signer arrives late, and says nothing wrong before', async () => {
  await open();
  await wait(11_000);
  expect(text()).toContain(CHECKING);
  expect(text()).not.toContain(KEY_ONLY);
  setSigner(true);
  await wait(250);
  expect(button(DELETE)).toBeTruthy();
  expect(text()).not.toContain(CHECKING);
});

it('says "public key only" after the wait, and still takes a signer that comes later', async () => {
  await open();
  await wait(12_250);
  expect(text()).toContain(KEY_ONLY);
  expect(button(DELETE)).toBeUndefined();
  setSigner(true);
  await wait(250);
  expect(button(DELETE)).toBeTruthy();
  expect(text()).not.toContain(KEY_ONLY);
});

it('asks to sign in when nobody is signed in', async () => {
  await open('');
  await wait(13_000);
  expect(text()).toContain('to request deletion of this account');
  expect(text()).not.toContain(CHECKING);
  expect(text()).not.toContain(KEY_ONLY);
});

it('starts the wait again for another account', async () => {
  await open();
  await wait(12_250);
  expect(text()).toContain(KEY_ONLY);
  account.set(OTHER);
  await wait(0);
  expect(text()).toContain(CHECKING);
  await wait(11_000);
  expect(text()).not.toContain(KEY_ONLY);
  await wait(1_250);
  expect(text()).toContain(KEY_ONLY);
});

it('does not keep the button of an account that had a signer', async () => {
  setSigner(true);
  await open();
  setSigner(false);
  account.set(OTHER);
  await wait(0);
  expect(button(DELETE)).toBeUndefined();
  expect(text()).toContain(CHECKING);
});

it('waits again when the signer goes away', async () => {
  setSigner(true);
  await open();
  await wait(20_000);
  setSigner(false);
  await wait(250);
  expect(text()).toContain(CHECKING);
  expect(button(DELETE)).toBeUndefined();
  await wait(11_000);
  expect(text()).toContain(CHECKING);
  await wait(1_250);
  expect(text()).toContain(KEY_ONLY);
});

it('does not carry a question or an answer over to another account', async () => {
  setSigner(true);
  await open();
  await press(DELETE);
  expect(button(YES)).toBeTruthy();
  account.set(OTHER);
  await wait(0);
  expect(button(YES)).toBeUndefined();
  await press(DELETE);
  await press(YES);
  expect(text()).toContain('Your deletion request has been received');
  account.set('');
  await wait(0);
  expect(text()).not.toContain('has been received');
  account.set(ME);
  await wait(0);
  expect(text()).not.toContain('has been received');
  expect(button(DELETE)).toBeTruthy();
});

it('sends nothing when the account changed before the signature came', async () => {
  let sign = (_: string) => {};
  h.sign = () => new Promise((resolve) => (sign = resolve));
  setSigner(true);
  await open();
  await press(DELETE);
  await press(YES);
  account.set(OTHER);
  sign('Nostr made-up');
  await wait(0);
  expect(fetched).not.toHaveBeenCalled();
  expect(button(DELETE)).toBeTruthy();
});

it('drops an answer that comes after the account changed', async () => {
  let answer = (_: unknown) => {};
  fetched.mockReturnValue(new Promise((resolve) => (answer = resolve)));
  setSigner(true);
  await open();
  await press(DELETE);
  await press(YES);
  account.set(OTHER);
  answer({ status: 202, json: async () => ({ billing: 'cancelled' }) });
  await wait(0);
  expect(text()).not.toContain('has been received');
});

it('drops a failure that comes after the account changed', async () => {
  let refuse = (_: Error) => {};
  h.sign = () => new Promise((_, reject) => (refuse = reject));
  setSigner(true);
  await open();
  await press(DELETE);
  await press(YES);
  account.set(OTHER);
  refuse(new Error('refused'));
  await wait(0);
  expect(text()).not.toContain('did not go through');
});

it('says so when it fails, and can be tried again', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fetched.mockResolvedValue({ status: 500 });
  setSigner(true);
  await open();
  await press(DELETE);
  await press(YES);
  expect(text()).toContain('did not go through');
  expect(button(DELETE)).toBeTruthy();
});

it('sends one request and shows the answer', async () => {
  setSigner(true);
  await open();
  await press(DELETE);
  await press(YES);
  expect(fetched).toHaveBeenCalledTimes(1);
  expect(fetched.mock.calls[0][0]).toBe('/api/account/deletion-request');
  expect(fetched.mock.calls[0][1].headers.Authorization).toBe('Nostr made-up');
  expect(text()).toContain('Your deletion request has been received');
  setSigner(false);
  await wait(13_000);
  expect(text()).toContain('Your deletion request has been received');
});
