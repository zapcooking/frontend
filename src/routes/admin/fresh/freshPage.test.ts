// @vitest-environment jsdom

/** The page itself, with made-up accounts and a made-up relay. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Writable } from 'svelte/store';
import { nip19 } from 'nostr-tools';
import { ADMIN_PUBKEY, BACKUP_ADMIN_PUBKEY } from '$lib/adminAuth';

const auth = vi.hoisted(() => ({ ready: () => {}, restored: Promise.resolve() }));
// Tests get Svelte's server build, where onMount does nothing.
// @ts-expect-error it has no types
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('') };
});
vi.mock('$lib/authManager', () => ({
  whenAuthManagerCreated: async () => ({ whenRestored: () => auth.restored })
}));
vi.mock('$lib/nip98', () => ({ signNip98AuthHeader: vi.fn(async () => 'Nostr made-up') }));
vi.mock('$lib/relayCollect', () => ({ unionKeyed: vi.fn() }));

import { signNip98AuthHeader } from '$lib/nip98';
import { userPublickey } from '$lib/nostr';
import { unionKeyed } from '$lib/relayCollect';
import Page from './+page.svelte';

const [PICKED, BAD, NEW, MEMBER] = ['1', '2', '3', '4'].map((c) => c.repeat(64));
const account = userPublickey as Writable<string>;
const sign = vi.mocked(signNip98AuthHeader);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

let page: Page;
let down: Set<string>;
let inFresh: Set<string>;
let picked: { pubkey: string; reason: string }[];
let blocked: { pubkey: string; reason: string }[];
const calls: { method: string; params: string[] }[] = [];

const text = () => document.body.textContent!.replace(/\s+/g, ' ');
const says = (words: string) => vi.waitFor(() => expect(text()).toContain(words));
const button = (name: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent!.trim() === name);
const settle = () => new Promise((done) => setTimeout(done, 20));
function type(id: string, value: string) {
  const input = document.querySelector<HTMLInputElement>(`#${id}`)!;
  input.value = value;
  input.dispatchEvent(new Event('input'));
}
async function lookUp(pubkey: string) {
  type('fresh-person', nip19.npubEncode(pubkey));
  await vi.waitFor(() => expect(button('Look up')!.disabled).toBe(false));
  button('Look up')!.click();
}
async function writeNote() {
  type('fresh-note', 'Great bread');
  await settle();
}
const adds = () => calls.filter((c) => c.method === 'allowpubkey');
const askedProfiles = () =>
  vi
    .mocked(unionKeyed)
    .mock.calls.flatMap(([, subs]: unknown[]) =>
      Object.values(subs as object).flatMap((f) => (f as { authors: string[] }).authors)
    );

beforeEach(() => {
  calls.length = 0;
  down = new Set();
  inFresh = new Set([PICKED, MEMBER]);
  picked = [{ pubkey: PICKED, reason: 'seed:cooks (seed file)' }];
  blocked = [{ pubkey: BAD, reason: `nip86:${ADMIN_PUBKEY} (spam)` }];
  sign.mockClear();
  vi.mocked(unionKeyed)
    .mockReset()
    .mockResolvedValue({ events: {}, anyDone: {} } as never);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const { method = 'trust', params, pubkeys } = JSON.parse(init.body as string);
      if (down.has(method)) throw new TypeError('Failed to fetch');
      if (method === 'trust') {
        return json({ trusted: pubkeys.filter((pk: string) => inFresh.has(pk)) });
      }
      calls.push({ method, params });
      if (method === 'listallowedpubkeys') return json({ result: picked });
      if (method === 'listbannedpubkeys') return json({ result: blocked });
      const [pubkey, reason] = params;
      picked = [...picked, { pubkey, reason: `nip86:${ADMIN_PUBKEY} (${reason})` }];
      inFresh.add(pubkey);
      return json({ result: true });
    })
  );
  auth.restored = new Promise((done) => (auth.ready = done));
  account.set(ADMIN_PUBKEY);
  page = new Page({ target: document.body });
});
afterEach(() => {
  page.$destroy();
  vi.unstubAllGlobals();
});

it('asks nothing until the sign-in is ready, and nothing for other accounts', async () => {
  await settle();
  expect(sign).not.toHaveBeenCalled();
  account.set(BACKUP_ADMIN_PUBKEY);
  auth.ready();
  await says('This account can’t change Fresh.');
  account.set(MEMBER);
  await says('Sign in with the main admin account to use this page.');
  account.set('');
  await settle();
  expect(sign).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('drops everything it showed when the account changes', async () => {
  auth.ready();
  await says('Picked cooks (1)');
  account.set(BACKUP_ADMIN_PUBKEY);
  await says('This account can’t change Fresh.');
  expect(text()).not.toContain('npub1');
});

it('says where a person stands, and why when it knows', async () => {
  auth.ready();
  await says('Blocked (1)');
  await lookUp(PICKED);
  await says('In Fresh Picked cook On the built-in list.');
  expect(button('Add to Fresh')).toBeUndefined();
  await lookUp(MEMBER);
  await says('so they’re in for another reason');
  await lookUp(NEW);
  await says('Not in Fresh');
});

it('adds, and saves that they weren’t in Fresh before', async () => {
  auth.ready();
  await says('Picked cooks (1)');
  await lookUp(NEW);
  await says('Not in Fresh');
  expect(button('Add to Fresh')!.disabled).toBe(true);
  await writeNote();
  button('Add to Fresh')!.click();
  await says('Added.');
  await says('Picked cooks (2)');
  expect(adds()).toEqual([
    { method: 'allowpubkey', params: [NEW, '[already in Fresh: no] Great bread'] }
  ]);
  await says('Set by the main admin. Wasn’t in Fresh before. Note: Great bread');
});

it('has no Add for a blocked person, and loads nothing about them', async () => {
  auth.ready();
  await says('Blocked (1)');
  await lookUp(BAD);
  await says('You can’t add someone who is blocked');
  await says('Set by the main admin. Note: spam');
  expect(button('Add to Fresh')).toBeUndefined();
  await settle();
  expect(askedProfiles()).toContain(PICKED);
  expect(askedProfiles()).not.toContain(BAD);
});

it('keeps Add off, and loads no pictures, while the blocked list is unknown', async () => {
  down.add('listbannedpubkeys');
  auth.ready();
  await says('The lists couldn’t be loaded.');
  await lookUp(BAD);
  await says('Add is off until the lists below have loaded.');
  await writeNote();
  expect(button('Add to Fresh')!.disabled).toBe(true);
  expect(unionKeyed).not.toHaveBeenCalled();
  down.clear();
  button('Try again')!.click();
  await says('You can’t add someone who is blocked');
});

it('doesn’t add someone who was blocked after the page opened', async () => {
  auth.ready();
  await says('Blocked (1)');
  await lookUp(NEW);
  await writeNote();
  blocked = [...blocked, { pubkey: NEW, reason: 'nip86:x' }];
  await vi.waitFor(() => expect(button('Add to Fresh')!.disabled).toBe(false));
  button('Add to Fresh')!.click();
  await says('Not added: this person was blocked since you opened this page.');
  expect(adds()).toEqual([]);
  expect(button('Add to Fresh')).toBeUndefined();
});

it('says it couldn’t check, never "not in Fresh"', async () => {
  down.add('trust');
  auth.ready();
  await says('Picked cooks (1)');
  await lookUp(NEW);
  await says('We don’t know if they’re in Fresh.');
  await writeNote();
  expect(text()).not.toContain('Not in Fresh');
  expect(button('Add to Fresh')!.disabled).toBe(true);
});

it('never says "Added" after a refusal, and wants a new look before another try', async () => {
  auth.ready();
  await says('Picked cooks (1)');
  await lookUp(NEW);
  await says('Not in Fresh');
  await writeNote();
  down.add('allowpubkey');
  button('Add to Fresh')!.click();
  await says(
    'Couldn’t reach the relay, or this account isn’t allowed. It may not have been saved.'
  );
  expect(text()).not.toContain('Added');
  expect(button('Add to Fresh')!.disabled).toBe(true);
  // The picked list can't be read again yet, so it's still unclear.
  down.add('listallowedpubkeys');
  await lookUp(NEW);
  await says('The lists couldn’t be loaded.');
  await writeNote();
  expect(button('Add to Fresh')!.disabled).toBe(true);
  down.clear();
  await lookUp(NEW);
  await writeNote();
  await vi.waitFor(() => expect(button('Add to Fresh')!.disabled).toBe(false));
});

it('keeps Add off until the lists are read again, however often "Look up" is pressed', async () => {
  auth.ready();
  await says('Picked cooks (1)');
  await lookUp(NEW);
  await says('Not in Fresh');
  await writeNote();
  // This add is saved, but its answer never arrives. After that, the lists wait for `release`.
  const answer = vi.mocked(fetch).getMockImplementation()!;
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  let lost = false;
  vi.mocked(fetch).mockImplementation(async (...args: Parameters<typeof fetch>) => {
    const { method } = JSON.parse(args[1]!.body as string);
    if (lost && method) await held;
    const res = await answer(...args);
    if (method !== 'allowpubkey') return res;
    lost = true;
    throw new TypeError('Failed to fetch');
  });
  button('Add to Fresh')!.click();
  await says('It may not have been saved.');
  const before = sign.mock.calls.length;
  for (let press = 0; press < 3; press++) {
    await lookUp(NEW);
    await writeNote();
    expect(button('Add to Fresh')!.disabled).toBe(true);
  }
  // The presses share one read.
  expect(sign.mock.calls.length).toBe(before + 1);
  release();
  await says('Picked cooks (2)');
  await says('Wasn’t in Fresh before. Note: Great bread');
  expect(button('Add to Fresh')).toBeUndefined();
  expect(adds()).toHaveLength(1);
});

it('ignores a slow answer about someone looked up before', async () => {
  auth.ready();
  await says('Picked cooks (1)');
  const answer = vi.mocked(fetch).getMockImplementation()!;
  let release = () => {};
  vi.mocked(fetch).mockImplementationOnce(async (...args: Parameters<typeof fetch>) => {
    await new Promise<void>((done) => (release = done));
    return answer(...args);
  });
  await lookUp(MEMBER);
  await says('Checking…');
  await lookUp(NEW);
  await says('Not in Fresh');
  release();
  await settle();
  expect(text()).toContain('Not in Fresh');
});
