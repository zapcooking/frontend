// @vitest-environment jsdom
/** Which version of a recipe the edit page opens, and when it doesn't open one. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FoundVersion } from '$lib/recipeVersions';

const ME = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const h = vi.hoisted(() => ({
  slug: '',
  onRelays: null as object | null,
  found: { status: 'newest' } as object,
  checked: 0,
  opened: [] as Array<{ title: string; unchecked?: boolean; basis?: object }>,
  went: [] as string[]
}));
vi.mock('$app/stores', async () => {
  const { readable } = await import('svelte/store');
  const url = new URL('https://zap.cooking/fork/x');
  return {
    page: readable(null, (set: (v: unknown) => void) => set({ url, params: { slug: h.slug } }))
  };
});
vi.mock('$app/navigation', () => ({
  beforeNavigate: () => {},
  goto: async (to: string) => void h.went.push(to)
}));
vi.mock('$lib/nostr', async () => {
  const { readable, writable } = await import('svelte/store');
  return {
    ndk: readable({ fetchEvent: async () => null }),
    userPublickey: writable('a'.repeat(64))
  };
});
vi.mock('$lib/openRecipe', () => ({ openRecipe: async () => h.onRelays }));
vi.mock('$lib/recipeVersions', () => ({
  beforeEditing: async () => (h.checked++, h.found as FoundVersion)
}));
vi.mock('$lib/sidecar/mount', () => ({
  mountMonoComposer: async (_: unknown, o: { initialRecipeState: (typeof h.opened)[number] }) => {
    h.opened.push(o.initialRecipeState);
    return { destroy() {}, hasUnsavedFork: () => false };
  }
}));

import { NDKEvent } from '@nostr-dev-kit/ndk';
import { nip19 } from 'nostr-tools';
import Page from './+page.svelte';

const recipe = (title: string, at: number, pubkey = ME) => ({
  id: String(at).padStart(64, '0'),
  kind: 30023,
  pubkey,
  created_at: at,
  sig: '',
  content: '## Ingredients\n\n- pasta\n\n## Directions\n\n1. Boil.\n',
  tags: [
    ['d', 'pasta'],
    ['title', title],
    ['t', 'zapcooking']
  ]
});
const blank = {
  ...recipe('[Deleted]', 5),
  content: '',
  tags: [
    ['d', 'pasta'],
    ['deleted', 'true']
  ]
};

let page: Page | undefined;
async function open(onRelays: object | null, found: object, pubkey = ME) {
  h.onRelays = onRelays && new NDKEvent(undefined, onRelays as never);
  h.found = found;
  h.slug = nip19.naddrEncode({ kind: 30023, pubkey, identifier: 'pasta' });
  page = new Page({ target: document.body });
  await vi.waitFor(() => expect(document.body.textContent).not.toContain('Loading recipe'));
  await vi.waitFor(() =>
    expect(h.opened.length || document.querySelector('[role=alert]')).toBeTruthy()
  );
}
beforeEach(() => {
  Object.assign(h, { checked: 0, opened: [], went: [] });
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
});
afterEach(() => {
  page?.$destroy();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

it('opens the newest version, without a message', async () => {
  await open(recipe('Pasta', 1), { status: 'newer', event: recipe('From my laptop', 9) });
  expect(h.opened).toMatchObject([
    { title: 'From my laptop', unchecked: false, basis: { version: { at: 9 } } }
  ]);
});

it('opens this copy and says so when it could not look', async () => {
  await open(recipe('Pasta', 1), { status: 'not-checked', silent: [] });
  expect(h.opened).toMatchObject([
    { title: 'Pasta', unchecked: true, basis: { version: { at: 1 } } }
  ]);
});

for (const [what, shown, found] of [
  ['a copy is still around', recipe('Pasta', 1), { status: 'deleted', at: 5 }],
  ['nothing is left of it', null, { status: 'deleted', at: 5 }],
  ['only the blank replacement could be read', blank, { status: 'not-checked', silent: [] }]
] as Array<[string, object | null, object]>) {
  it(`does not open a deleted recipe when ${what}`, async () => {
    await open(shown, found);
    expect(h.opened).toEqual([]);
    expect(document.body.textContent).toContain('This recipe was deleted somewhere else.');
    [...document.querySelectorAll('button')].find((b) => b.textContent === 'OK')!.click();
    expect(h.went).toEqual(['/recent']);
  });
}

it("someone else's recipe isn't checked: a copy replaces nothing", async () => {
  await open(recipe('Theirs', 1, OTHER), { status: 'deleted', at: 5 }, OTHER);
  expect(h.checked).toBe(0);
  expect(h.opened).toMatchObject([{ title: 'Theirs', basis: { isNew: true } }]);
});
