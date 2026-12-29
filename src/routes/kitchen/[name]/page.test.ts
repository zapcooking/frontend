/** What the public page shows first, with a made-up cook and links. */
import { expect, it, vi } from 'vitest';
import { hideImagelessRecipesSetting } from '$lib/recipeImageFilterSettings';

vi.mock('$app/navigation', () => ({ afterNavigate: () => {} }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('') };
});
vi.mock('../../../components/kitchenPage/KitchenFollow.svelte', () => ({
  default: { $$render: () => '' }
}));

import Page from './+page.svelte';

const link = (n: number, image = '') => ({
  title: `Dish ${n}`,
  image,
  url: `https://made-up.blog/${n}/`
});
function shown(links: object[]): string {
  const kitchenPage = {
    pubkey: 'a'.repeat(64),
    name: 'ben',
    displayName: 'Ben',
    about: '',
    picture: '',
    banner: '',
    featured: [],
    collections: [],
    recipes: [],
    complete: true,
    links,
    more: [],
    blog: { url: 'https://made-up.blog/', host: 'made-up.blog' }
  };
  const { html } = (Page as unknown as { render: (props: object) => { html: string } }).render({
    data: { kitchenPage }
  });
  return html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
}

it('says so when every link is hidden because it has no photo', () => {
  hideImagelessRecipesSetting.setEnabled(true);
  const all = shown([link(1), link(2)]);
  expect(all).toContain('On the blog');
  expect(all).toContain('2 recipes without photos are hidden.');
  expect(all).not.toContain('Dish 1');
  const some = shown([link(1), link(2, 'https://made-up.blog/2.jpg')]);
  expect(some).toContain('Dish 2');
  expect(some).toContain('1 recipe without a photo is hidden.');
});

it('shows them, and no such line, without that setting', () => {
  hideImagelessRecipesSetting.setEnabled(false);
  const text = shown([link(1)]);
  expect(text).toContain('Dish 1');
  expect(text).not.toContain('hidden');
});
