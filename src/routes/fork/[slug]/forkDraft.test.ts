// @vitest-environment jsdom
/** Changing a recipe opened from /fork makes a draft: a reload has to open that. */
import { afterEach, expect, it, vi } from 'vitest';

const ME = 'a'.repeat(64);
const h = vi.hoisted(() => ({
  slug: '',
  went: [] as string[],
  published: (_: { naddr: string; queued: boolean }) => {},
  changed: (_draftId: string | null) => {},
  onDestroy: () => {},
  switched: (_from: string, _to: string) => {}
}));
vi.mock('$app/stores', async () => {
  const { readable } = await import('svelte/store');
  return {
    page: readable(null, (set: (v: unknown) => void) =>
      set({ url: new URL(window.location.href), params: { slug: h.slug } })
    )
  };
});
vi.mock('$app/navigation', () => ({ goto: async (to: string) => void h.went.push(to) }));
vi.mock('$lib/draftOwner', () => ({
  onDraftOwnerChange: (tell: typeof h.switched) => {
    h.switched = tell;
    return () => {};
  }
}));
vi.mock('$lib/nostr', async () => {
  const { readable, writable } = await import('svelte/store');
  return {
    ndk: readable({ fetchEvent: async () => null }),
    userPublickey: writable('a'.repeat(64))
  };
});
vi.mock('$lib/openRecipe', () => ({
  openRecipe: async () => ({
    kind: 30023,
    pubkey: 'a'.repeat(64),
    content: '## Ingredients\n\n- pasta\n\n## Directions\n\n1. Boil.\n',
    tags: [['d', 'pasta'], ['title', 'Pasta'], ['t', 'zapcooking']],
    tagValue: (name: string) => (name === 'd' ? 'pasta' : undefined)
  })
}));
vi.mock('$lib/recipeVersions', () => ({ beforeEditing: async () => ({ status: 'newest' }) }));
vi.mock('$lib/consts', async () => ({
  ...((await vi.importActual('$lib/consts')) as object),
  isHiddenRecipeEvent: () => false
}));
vi.mock('$lib/sidecar/mount', () => ({
  mountMonoComposer: async (_: unknown, o: { onRecipeDraftChange?: typeof h.changed; onRecipePublished?: typeof h.published }) => {
    h.published = (done: { naddr: string; queued: boolean }) => o.onRecipePublished?.(done);
    h.changed = (id: string | null) => o.onRecipeDraftChange?.(id);
    return { destroy: () => h.onDestroy() };
  }
}));

import { nip19 } from 'nostr-tools';
import Page from './+page.svelte';

const naddr = nip19.naddrEncode({ kind: 30023, pubkey: ME, identifier: 'pasta' });
const address = () => window.location.pathname + window.location.search;
let page: Page | undefined;
async function open(query = '') {
  h.slug = naddr;
  h.changed = () => {};
  h.onDestroy = () => {};
  const before = h.changed;
  window.history.replaceState(null, '', `/fork/${naddr}${query}`);
  page = new Page({ target: document.body });
  await vi.waitFor(() => expect(h.changed).not.toBe(before));
}
afterEach(() => {
  page?.$destroy();
  page = undefined;
  document.body.innerHTML = '';
});

it('leads to the draft once there is one, and back when it is gone', async () => {
  await open('?dry');
  h.changed(null);
  expect(address()).toBe(`/fork/${naddr}?dry`);
  h.changed('draft_1');
  expect(new URL(window.location.href).pathname).toBe('/create');
  expect(new URL(window.location.href).searchParams.get('draft')).toBe('draft_1');
  expect(new URL(window.location.href).searchParams.has('dry')).toBe(true);
  h.changed(null);
  expect(new URL(window.location.href).pathname).toBe(`/fork/${naddr}`);
  expect(new URL(window.location.href).searchParams.has('draft')).toBe(false);
});

it('leaves the next page its own address when leaving saves the draft', async () => {
  await open();
  h.onDestroy = () => h.changed('draft_1');
  window.history.replaceState(null, '', '/recent');
  page!.$destroy();
  page = undefined;
  expect(address()).toBe('/recent');
});

it("does not keep one account's draft in the address for the next", async () => {
  await open();
  h.changed('draft_1');
  h.switched(ME, 'b'.repeat(64));
  expect(address()).toBe(`/fork/${naddr}`);
});

it('leaves the address alone after going back, before this page is gone', async () => {
  await open();
  window.history.replaceState(null, '', '/recent');
  h.changed('draft_1');
  expect(address()).toBe('/recent');
});

it('opens the published recipe, unless you left first', async () => {
  await open();
  h.went.length = 0;
  h.published({ naddr, queued: false });
  expect(h.went).toEqual([`/recipe/${naddr}`]);
  page!.$destroy();
  page = undefined;
  h.published({ naddr, queued: false });
  expect(h.went).toHaveLength(1);
});
