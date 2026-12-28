// @vitest-environment jsdom

/** Choosing recipes on your blog, with a made-up list. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const ME = 'a'.repeat(64);

// Tests get Svelte's server build, where onMount does nothing.
// @ts-expect-error it has no types
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('a'.repeat(64)) };
});
vi.mock('$lib/kitchenPage/signedRequest', () => ({ signRequest: vi.fn(async () => 'Nostr x') }));

import { signRequest } from '$lib/kitchenPage/signedRequest';
import KitchenLinks from './KitchenLinks.svelte';

const recipe = (n: number, more: object = {}) => ({
  url: `https://made-up.blog/${n}/`,
  title: `Recipe ${n}`,
  image: `https://made-up.blog/${n}.jpg`,
  publishedAt: 1_700_000_000 - n,
  reasons: [],
  ...more
});
const link = (n: number, title = `Recipe ${n}`) => ({
  title,
  image: `https://made-up.blog/${n}.jpg`,
  url: `https://made-up.blog/${n}/`
});

let answer: object;
let asked: { method: string; auth: string }[];
const settled = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};
const text = () => document.body.textContent!.replace(/\s+/g, ' ');
const press = async (name: string) => {
  const found = [...document.querySelectorAll('button')].find(
    (b) => b.textContent!.trim() === name
  );
  if (!found) throw new Error(`no button ${name}`);
  found.click();
  await settled();
};

let component: KitchenLinks;
const now = (name: 'linked' | 'known') =>
  component.$$.ctx[component.$$.props[name] as unknown as number];
async function open(props: object = {}) {
  component = new KitchenLinks({
    target: document.body,
    props: {
      pubkey: ME,
      blog: 'www.made-up.blog',
      own: [],
      ownState: 'ready',
      linked: [],
      known: [],
      ...props
    }
  });
  await settled();
}

beforeEach(() => {
  asked = [];
  answer = { state: 'ready', recipes: [recipe(1), recipe(2), recipe(3)] };
  vi.stubGlobal(
    'fetch',
    async (_url: string, init: { method: string; headers: { Authorization: string } }) => {
      asked.push({ method: init.method, auth: init.headers.Authorization });
      return Response.json(answer);
    }
  );
  vi.stubGlobal('confirm', () => true);
});
afterEach(() => {
  component.$destroy();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

it('asks for nothing, and for no signature, until the cook opens the list', async () => {
  await open();
  expect(asked).toEqual([]);
  expect(signRequest).not.toHaveBeenCalled();
  await press('Open my list');
  expect(asked).toEqual([{ method: 'GET', auth: 'Nostr x' }]);
});

it('starts with the newest 50 that are ready, and says nothing is public yet', async () => {
  const recipes = Array.from({ length: 60 }, (_, i) => recipe(i));
  recipes[0] = recipe(0, { image: '' });
  recipes[2] = recipe(2, { title: '' });
  answer = { state: 'ready', recipes };
  await open({ own: [{ title: 'recipe 1' }, { title: 'x', original: 'http://made-up.blog/3' }] });
  await press('Open my list');
  expect(now('linked')).toEqual(
    Array.from({ length: 50 }, (_, i) => `https://made-up.blog/${i + 4}/`)
  );
  expect(text()).toContain('Nothing is public until you save.');
  // Before the long list, where a cook sees it.
  expect(text().indexOf('Nothing is public')).toBeLessThan(text().indexOf('Recipe 4'));
  expect(text()).toContain('Already on Zap Cooking');
  expect(text()).toContain('You have a recipe with this name on Zap Cooking');
  expect(text()).toContain('We couldn’t read 1 page of your blog.');
});

it('stops saying nothing is public once it’s being saved', async () => {
  await open();
  await press('Open my list');
  expect(text()).toContain('Nothing is public');
  component.saving();
  await settled();
  expect(text()).not.toContain('Nothing is public');
  answer = { state: 'none' };
  await press('Delete my list');
  component.saving();
  await settled();
  expect(text()).toContain('Your list is deleted.');
});

it('doesn’t choose a page without ingredients and steps, and says why', async () => {
  answer = {
    state: 'ready',
    recipes: [
      recipe(1, { reasons: ['no-ingredients', 'no-steps'] }),
      recipe(2, { reasons: ['no-steps', 'parts', 'no-date'] })
    ]
  };
  await open();
  await press('Open my list');
  expect(now('linked')).toEqual([link(2).url]);
  expect(text()).toContain('We didn’t find ingredients or steps on this page');
});

it('catches up when their own recipes load on a second try', async () => {
  await open({ ownState: 'failed' });
  await press('Open my list');
  component.$set({ ownState: 'loading' });
  await settled();
  expect(text()).toContain('we haven’t chosen any for you');
  component.$set({ own: [{ title: 'Recipe 1' }], ownState: 'ready' });
  await settled();
  expect(text()).not.toContain('we haven’t chosen any for you');
  expect(text()).toContain('You have a recipe with this name');
  expect(now('linked')).toEqual([link(2).url, link(3).url]);
  expect(text()).toContain('Nothing is public until you save.');
});

it('keeps what the cook chose before that second try', async () => {
  await open({ ownState: 'failed' });
  await press('Open my list');
  component.$set({ linked: [link(3).url] });
  component.$set({ ownState: 'ready' });
  await settled();
  expect(now('linked')).toEqual([link(3).url]);
  expect(text()).not.toContain('chosen any for you');
});

it('can delete a list from a blog that isn’t connected now', async () => {
  const lastAsked = () => asked.at(-1)?.method;
  // No blog and no links: there's nothing to choose, only a list to delete.
  await open({ blog: null });
  expect(text()).not.toContain('Open my list');
  answer = { state: 'none' };
  await press('Delete my list');
  expect(lastAsked()).toBe('DELETE');
  expect(text()).toContain('We don’t have a list of your recipes now.');
  expect(text()).not.toContain('Delete my list');
  for (const blog of [null, undefined]) {
    component.$destroy();
    document.body.innerHTML = '';
    asked = [];
    await open({ blog, linked: [link(1).url], known: [link(1)] });
    await press('Delete my list');
    expect(lastAsked()).toBe('DELETE');
    expect(now('linked')).toEqual([link(1).url]);
  }
  // Another blog is connected.
  component.$destroy();
  document.body.innerHTML = '';
  await open();
  expect(text()).not.toContain('Delete my list');
  answer = { state: 'disconnected' };
  await press('Open my list');
  answer = { state: 'none' };
  await press('Delete my list');
  expect(lastAsked()).toBe('DELETE');
});

it('chooses nothing when it can’t tell what’s already here', async () => {
  await open({ ownState: 'failed' });
  await press('Open my list');
  expect(now('linked')).toEqual([]);
  expect(text()).toContain('we haven’t chosen any for you');
});

it('leaves saved links exactly as they are', async () => {
  const saved = link(2, 'My own title');
  await open({ linked: [saved.url], known: [saved] });
  await press('Open my list');
  expect(now('linked')).toEqual([saved.url]);
  expect(now('known')).toContainEqual(saved);
  expect(now('known')).toHaveLength(3);
});

it('keeps saved links when the list is deleted, and forgets the rest', async () => {
  await open({ linked: [link(2).url], known: [link(2)] });
  await press('Open my list');
  answer = { state: 'none' };
  await press('Delete my list');
  expect(asked.at(-1)?.method).toBe('DELETE');
  expect(now('linked')).toEqual([link(2).url]);
  expect(now('known')).toEqual([link(2)]);
  expect(text()).toContain('Your list is deleted.');
});

it('says when saved links don’t show, and why', async () => {
  const saved = { linked: [link(1).url], known: [link(1)] };
  await open({ ...saved, blog: null });
  expect(text()).toContain('because your blog isn’t connected');
  component.$destroy();
  document.body.innerHTML = '';
  await open({ ...saved, blog: 'www.other.blog' });
  expect(text()).toContain('1 of these isn’t on other.blog, so your page doesn’t show it.');
  component.$destroy();
  document.body.innerHTML = '';
  await open({ ...saved, blog: undefined });
  expect(text()).not.toContain('doesn’t show');
});

it('says when it wasn’t signed, isn’t there, or couldn’t be opened', async () => {
  await open();
  vi.mocked(signRequest).mockResolvedValueOnce(null);
  await press('Open my list');
  expect(asked).toEqual([]);
  expect(text()).toContain('wasn’t signed');
  for (const [state, says] of [
    ['none', 'There’s no list'],
    ['disconnected', 'isn’t connected to your account now'],
    ['unavailable', 'couldn’t open your list']
  ]) {
    answer = { state };
    await press('Open my list');
    expect(text(), state).toContain(says);
  }
});
