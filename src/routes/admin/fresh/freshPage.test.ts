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
/** The totals are there, and the last of the three first requests has been sent. */
const ready = () =>
  vi.waitFor(() => {
    expect(total('Picked cooks').textContent).toContain('1');
    expect(calls.map((c) => c.method)).toContain('listallowedpubkeys');
  });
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
/** The relay's POST /admin/people, over these made-up people. */
let tiers: { pubkey: string; list: string; name?: string; reasons: object[] }[];
let asked: { list: string; search: string; offset: number; limit: number }[];
let tiersDown: boolean;
function tierAnswer(q: { list: string; search: string; offset: number; limit: number }) {
  asked.push(q);
  if (tiersDown) return json({ error: 'admin keys only' }, 401);
  const totals = { t1: 0, t2: 0, t3: 0, blocked: 0 } as Record<string, number>;
  for (const p of tiers) totals[p.list]++;
  const match = tiers.filter(
    (p) => p.list === q.list && (p.name ?? '').toLowerCase().includes(q.search.toLowerCase())
  );
  const people = match.slice(q.offset, q.offset + q.limit);
  return json({ totals, found: match.length, people });
}
const total = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('.total')].find((b) =>
    b.textContent!.includes(name)
  )!;
async function openList(name: string) {
  await vi.waitFor(() => expect(total(name).disabled).toBe(false));
  total(name).click();
}

/** Add is off until the picked and blocked lists have been read. */
async function pressAdd() {
  await vi.waitFor(() => expect(button('Add to Fresh')!.disabled).toBe(false));
  button('Add to Fresh')!.click();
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
  asked = [];
  tiersDown = false;
  tiers = [
    { pubkey: MEMBER, list: 't1', name: 'Mona', reasons: [{ type: 'member' }] },
    {
      pubkey: PICKED,
      list: 't3',
      name: 'Pia',
      reasons: [{ type: 'picked', source: 'seed:cooks' }]
    },
    {
      pubkey: BAD,
      list: 'blocked',
      reasons: [
        { type: 'blocked', source: `nip86:${ADMIN_PUBKEY}`, note: 'spam', added_at: 1764936000 }
      ]
    }
  ];
  sign.mockClear();
  vi.mocked(unionKeyed)
    .mockReset()
    .mockResolvedValue({ events: {}, anyDone: {} } as never);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const { method = 'trust', params, pubkeys } = JSON.parse(init.body as string);
      if (url.endsWith('/admin/people')) return tierAnswer(JSON.parse(init.body as string));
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
/** Waits until the page has stopped asking, so nothing of it reaches the next test. */
async function quiet() {
  const all = () => [...sign.mock.results, ...vi.mocked(fetch).mock.results];
  let seen = -1;
  while (seen !== all().length) {
    seen = all().length;
    await Promise.allSettled(all().map((r) => r.value));
    await settle();
  }
}
afterEach(async () => {
  page.$destroy();
  await quiet();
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
  await ready();
  account.set(BACKUP_ADMIN_PUBKEY);
  await says('This account can’t change Fresh.');
  expect(text()).not.toContain('npub1');
});

it('says where a person stands, and why when it knows', async () => {
  auth.ready();
  await ready();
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
  await ready();
  await lookUp(NEW);
  await says('Not in Fresh');
  expect(button('Add to Fresh')!.disabled).toBe(true);
  await writeNote();
  await pressAdd();
  await says('Added.');
  expect(adds()).toEqual([
    { method: 'allowpubkey', params: [NEW, '[already in Fresh: no] Great bread'] }
  ]);
  await says('Set by the main admin. Wasn’t in Fresh before. Note: Great bread');
});

it('has no Add for a blocked person, and loads nothing about them', async () => {
  auth.ready();
  await ready();
  await lookUp(BAD);
  await says('You can’t add someone who is blocked');
  await says('Set by the main admin. Note: spam');
  expect(button('Add to Fresh')).toBeUndefined();
  await settle();
  expect(askedProfiles()).toEqual([]);
  await lookUp(PICKED);
  await vi.waitFor(() => expect(askedProfiles()).toEqual([PICKED]));
});

it('keeps Add off, and loads no pictures, while the blocked list is unknown', async () => {
  down.add('listbannedpubkeys');
  auth.ready();
  await says('The picked and blocked lists couldn’t be loaded.');
  await lookUp(BAD);
  await says('Add is off until the picked and blocked lists have loaded.');
  await writeNote();
  expect(button('Add to Fresh')!.disabled).toBe(true);
  expect(unionKeyed).not.toHaveBeenCalled();
  down.clear();
  button('Try again')!.click();
  await says('You can’t add someone who is blocked');
});

it('doesn’t add someone who was blocked after the page opened', async () => {
  auth.ready();
  await ready();
  await lookUp(NEW);
  await writeNote();
  blocked = [...blocked, { pubkey: NEW, reason: 'nip86:x' }];
  await pressAdd();
  await says('Not added: this person was blocked since you opened this page.');
  expect(adds()).toEqual([]);
  expect(button('Add to Fresh')).toBeUndefined();
});

it('says it couldn’t check, never "not in Fresh"', async () => {
  down.add('trust');
  auth.ready();
  await ready();
  await lookUp(NEW);
  await says('We don’t know if they’re in Fresh.');
  await writeNote();
  expect(text()).not.toContain('Not in Fresh');
  expect(button('Add to Fresh')!.disabled).toBe(true);
});

it('never says "Added" after a refusal, and wants a new look before another try', async () => {
  auth.ready();
  await ready();
  await lookUp(NEW);
  await says('Not in Fresh');
  await writeNote();
  down.add('allowpubkey');
  await pressAdd();
  await says(
    'Couldn’t reach the relay, or this account isn’t allowed. It may not have been saved.'
  );
  expect(text()).not.toContain('Added');
  expect(button('Add to Fresh')!.disabled).toBe(true);
  // The picked list can't be read again yet, so it's still unclear.
  down.add('listallowedpubkeys');
  await lookUp(NEW);
  await says('The picked and blocked lists couldn’t be loaded.');
  await writeNote();
  expect(button('Add to Fresh')!.disabled).toBe(true);
  down.clear();
  await lookUp(NEW);
  await writeNote();
  await vi.waitFor(() => expect(button('Add to Fresh')!.disabled).toBe(false));
});

it('keeps Add off until the lists are read again, however often "Look up" is pressed', async () => {
  auth.ready();
  await ready();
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
  await pressAdd();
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
  await says('Wasn’t in Fresh before. Note: Great bread');
  expect(button('Add to Fresh')).toBeUndefined();
  expect(adds()).toHaveLength(1);
});

it('ignores a slow answer about someone looked up before', async () => {
  auth.ready();
  await ready();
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

it('opens a list from its total, with every reason', async () => {
  tiers[0].reasons = [
    { type: 'member' },
    { type: 'recipe-author', added_at: 1764936000 },
    { type: 'followed', count: 14, by: [{ pubkey: PICKED, name: 'Pia' }, { pubkey: NEW }] }
  ];
  auth.ready();
  await says(
    'A picked cook who is also a member, or who has posted from Zap Cooking, is listed under T1.'
  );
  await openList('Admins, members');
  await says('Mona');
  const npub = nip19.npubEncode(NEW).slice(0, 12);
  await says(
    `Cook+ member.Approved recipe author since Dec 5, 2025.Followed by Pia, ${npub}… and 12 more.`
  );
  await openList('Picked cooks');
  await says('Picked cook. On the built-in list.');
  expect(text()).not.toContain('Mona');
  // Nobody's name goes to another relay.
  expect(unionKeyed).not.toHaveBeenCalled();
});

it('says why someone is blocked, and shows no name or picture even if one is sent', async () => {
  tiers[2].name = 'Bad name';
  auth.ready();
  await openList('Blocked');
  await says('Blocked since Dec 5, 2025. Set by the main admin. Note: spam');
  expect(text()).not.toContain('Bad name');
  expect(document.querySelector('li img')).toBeNull();
});

it('searches the whole list on the relay, and loads it in pages', async () => {
  tiers = Array.from({ length: 70 }, (_, i) => ({
    pubkey: (i + 16).toString(16).padStart(64, '0'),
    list: 't2',
    name: `Cook ${i}`,
    reasons: [{ type: 'followed', count: 1, by: [{ pubkey: MEMBER, name: 'Mona' }] }]
  }));
  auth.ready();
  await openList('Followed by a member');
  await says('Show more (20 left)');
  // Someone new at the top moves the pages by one.
  tiers = [{ ...tiers[0], pubkey: NEW, name: 'Cook new' }, ...tiers];
  button('Show more (20 left)')!.click();
  await vi.waitFor(() => expect(document.querySelectorAll('li')).toHaveLength(70));
  // The last page has only people who are shown already, so there's nothing more to load.
  button('Show more (1 left)')!.click();
  await vi.waitFor(() => {
    // While a page loads, this button is hidden and Search is off.
    expect(button('Search')!.disabled).toBe(false);
    expect(text()).not.toContain('Show more');
  });
  type('fresh-tier-search', ' cook 69 ');
  await settle();
  button('Search')!.click();
  await vi.waitFor(() => expect(document.querySelectorAll('li')).toHaveLength(1));
  expect(asked.at(-1)).toEqual({ list: 't2', search: 'cook 69', offset: 0, limit: 50 });
  type('fresh-tier-search', 'nobody');
  await settle();
  button('Search')!.click();
  await says('No match.');
});

it('never shows a failed list as an empty one, and can load it again', async () => {
  auth.ready();
  await ready();
  tiersDown = true;
  await openList('Admins, members');
  await says('The list couldn’t be loaded.');
  expect(text()).not.toContain('Nobody.');
  tiersDown = false;
  button('Load again')!.click();
  await says('Mona');
});

it('says so when the relay has no tier lists, and the rest still works', async () => {
  tiersDown = true;
  auth.ready();
  await says('The lists by tier aren’t available right now.');
  expect(total('Picked cooks').textContent).toContain('–');
  expect(total('Picked cooks').disabled).toBe(true);
  expect(text()).not.toContain('Nobody.');
  await lookUp(NEW);
  await says('Not in Fresh');
  await writeNote();
  await pressAdd();
  await says('Added.');
  // The totals are asked for again after an add, and fail again.
  await vi.waitFor(() => {
    expect(asked).toHaveLength(2);
    expect(button('Load again')).toBeDefined();
  });
  tiersDown = false;
  button('Load again')!.click();
  await vi.waitFor(() => expect(total('Picked cooks').disabled).toBe(false));
});

it('shows only the list opened last, whichever answer comes last', async () => {
  auth.ready();
  await ready();
  const answer = vi.mocked(fetch).getMockImplementation()!;
  let release = () => {};
  vi.mocked(fetch).mockImplementationOnce(async (...args: Parameters<typeof fetch>) => {
    await new Promise<void>((done) => (release = done));
    return answer(...args);
  });
  await openList('Admins, members');
  await vi.waitFor(() => expect(vi.mocked(fetch).mock.lastCall![1]!.body).toContain('t1'));
  await openList('Picked cooks');
  await says('Pia');
  release();
  await settle();
  expect(text()).toContain('Pia');
  expect(text()).not.toContain('Mona');
});

it('reads the open list again after an add', async () => {
  auth.ready();
  await openList('Picked cooks');
  await says('Pia');
  await lookUp(NEW);
  await says('Not in Fresh');
  await writeNote();
  tiers = [
    ...tiers,
    { pubkey: NEW, list: 't3', name: 'Nia', reasons: [{ type: 'picked', source: 'nip86:x' }] }
  ];
  await pressAdd();
  await says('Nia');
});

it('asks for one signature at a time', async () => {
  let open = 0;
  let most = 0;
  sign.mockImplementation(async () => {
    most = Math.max(most, ++open);
    await settle();
    open--;
    return 'Nostr made-up';
  });
  auth.ready();
  await ready();
  expect(sign.mock.calls.length).toBeGreaterThan(2);
  expect(most).toBe(1);
});
