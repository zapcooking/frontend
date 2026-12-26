// @vitest-environment jsdom

/** An open pack follows the "hide everywhere" list: what comes back is loaded. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { get, type Writable } from 'svelte/store';

type Recipe = ReturnType<typeof recipe>;
const relay = vi.hoisted(() => ({ recipes: [] as unknown[], asked: [] as string[] }));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$app/stores', async () => {
  const { writable } = await import('svelte/store');
  return { page: writable({ params: {} }) };
});
// The real one connects to relays.
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('') };
});
vi.mock('$lib/connectionMonitor', async () => {
  const { writable } = await import('svelte/store');
  return { isOnline: writable(true) };
});
vi.mock('$lib/offlineStorage', () => ({
  offlineStorage: { getRecipes: async () => [], saveRecipeFromEvent: async () => {} }
}));
vi.mock('$lib/stores/cookbookStore', async () => {
  const { writable } = await import('svelte/store');
  return { cookbookStore: writable({ initialized: true }), cookbookLists: writable([]) };
});
vi.mock('../../../components/NoteActionBar.svelte', () => import('../../../test/Nothing.svelte'));
vi.mock('../../../components/Avatar.svelte', () => import('../../../test/Nothing.svelte'));
vi.mock('../../../components/CustomName.svelte', () => import('../../../test/Nothing.svelte'));
vi.mock('../../../components/ShareModal.svelte', () => import('../../../test/Nothing.svelte'));
vi.mock(
  '../../../components/ExportCookbookModal.svelte',
  () => import('../../../test/Nothing.svelte')
);
vi.mock('../../../components/DeletePackModal.svelte', () => import('../../../test/Nothing.svelte'));

import { page as pageStore } from '$app/stores';
import { nip19 } from 'nostr-tools';
import { ndk } from '$lib/nostr';
import { isBlockedEvent, rememberBlocked, setHiddenList } from '$lib/blockedAccounts';
import { addressOf, hashOf } from '$lib/hiddenList';
import Page from './+page.svelte';

const COOK = 'a'.repeat(64);
const nothing = { accounts: [], posts: [], addresses: [] };
const recipe = (id: string, d: string) => ({
  id: id.repeat(64),
  pubkey: COOK,
  kind: 30023,
  content: 'Stir.',
  tags: [
    ['d', d],
    ['title', d]
  ]
});
const cake = recipe('1', 'Cake');
const bread = recipe('2', 'Bread');
const pack = (...names: string[]) => ({
  id: '9'.repeat(64),
  pubkey: COOK,
  kind: 30004,
  content: '',
  tags: [['d', 'baking'], ['title', 'Baking'], ...names.map((n) => ['a', `30023:${COOK}:${n}`])]
});
const cakeAddress = hashOf(addressOf(30023, COOK, 'Cake'));

let thePack: ReturnType<typeof pack>;
let shown: Page;
const text = () => document.body.textContent!.replace(/\s+/g, ' ');
const cards = () => [...document.querySelectorAll('h3')].map((h) => h.textContent!.trim()).sort();
const settled = () =>
  vi.waitFor(() => expect(text()).not.toMatch(/Loading \d+ more|still loading/));
const open = (identifier: string) => {
  const naddr = nip19.naddrEncode({ kind: 30004, pubkey: COOK, identifier });
  (pageStore as unknown as Writable<unknown>).set({ params: { naddr } });
};
const has = (...names: string[]) => vi.waitFor(() => expect(cards()).toEqual(names));

beforeEach(() => {
  relay.recipes = [cake, bread];
  relay.asked = [];
  // As the site's own does: a hidden event is dropped before anyone gets it.
  const fetchEvent = async (filter: { kinds: number[]; '#d': string[] }) => {
    if (filter.kinds[0] === 30004) return thePack;
    const [d] = filter['#d'];
    relay.asked.push(d);
    const found = (relay.recipes as Recipe[]).find((r) => r.tags[0][1] === d) ?? null;
    if (!isBlockedEvent(found)) return found;
    rememberBlocked(found!);
    return null;
  };
  (ndk as unknown as Writable<unknown>).set({ fetchEvent });
  open('baking');
  thePack = pack('Cake', 'Bread');
});
afterEach(() => {
  shown.$destroy();
  setHiddenList(nothing);
});

it('loads a recipe that was hidden when the pack was opened, once it is back', async () => {
  setHiddenList({ ...nothing, addresses: [cakeAddress] });
  shown = new Page({ target: document.body });
  await has('Bread');
  await settled();
  expect(text()).toContain('1 recipe included');
  expect(relay.asked).toEqual(['Bread']);

  setHiddenList(nothing);
  await has('Bread', 'Cake');
  await settled();
  expect(text()).toContain('2 recipes included');
  // Only what was missing.
  expect(relay.asked).toEqual(['Bread', 'Cake']);
});

it('takes a recipe off and puts it back without loading it again', async () => {
  shown = new Page({ target: document.body });
  await has('Bread', 'Cake');
  setHiddenList({ ...nothing, addresses: [cakeAddress] });
  await has('Bread');
  await settled();
  setHiddenList(nothing);
  await has('Bread', 'Cake');
  await settled();
  expect(relay.asked.sort()).toEqual(['Bread', 'Cake']);
});

it('stops waiting for a recipe hidden by its id, asks for it once, and loads it once it is back', async () => {
  setHiddenList({ ...nothing, posts: [hashOf(cake.id)] });
  shown = new Page({ target: document.body });
  await has('Bread');
  await settled();
  expect(relay.asked.sort()).toEqual(['Bread', 'Cake']);
  setHiddenList(nothing);
  await has('Bread', 'Cake');
});

it('stops waiting for a recipe that no relay has', async () => {
  relay.recipes = [bread];
  shown = new Page({ target: document.body });
  await has('Bread');
  await settled();
});

it('loads the other recipes when a tag in the pack is not an address', async () => {
  thePack.tags.splice(2, 0, ['a'], ['a', ''], ['a', 'not an address']);
  shown = new Page({ target: document.body });
  await has('Bread', 'Cake');
  await settled();
  expect(text()).toContain('2 recipes included');
});

it('keeps a recipe that arrives late out of the pack opened after it', async () => {
  const { fetchEvent } = get(ndk) as unknown as {
    fetchEvent: (f: { kinds: number[]; '#d': string[] }) => Promise<unknown>;
  };
  let arrive = () => {};
  const late = new Promise<void>((resolve) => (arrive = resolve));
  const slowCake = async (filter: { kinds: number[]; '#d': string[] }) => {
    const found = await fetchEvent(filter);
    if (filter['#d'][0] === 'Cake') await late;
    return found;
  };
  (ndk as unknown as Writable<unknown>).set({ fetchEvent: slowCake });

  thePack = pack('Cake');
  shown = new Page({ target: document.body });
  await vi.waitFor(() => expect(relay.asked).toEqual(['Cake']));

  thePack = pack('Bread');
  open('bread-only');
  await has('Bread');
  arrive();
  await settled();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(cards()).toEqual(['Bread']);
});
