// @vitest-environment jsdom
/** Edit Recipe on a recipe's page: which version the draft is made from. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  look: async (): Promise<object> => ({ status: 'newest' }),
  went: [] as string[],
  saved: [] as Array<Record<string, unknown>>
}));
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$app/navigation', () => ({
  goto: (to: string) => void h.went.push(to),
  afterNavigate() {},
  beforeNavigate() {}
}));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable({
      subscribe: () => ({ on() {}, stop() {} }),
      fetchEvents: async () => new Set()
    }),
    userPublickey: writable('a'.repeat(64)),
    getCurrentRelays: () => [],
    ndkConnected: writable(false)
  };
});
vi.mock('$lib/recipeVersions', () => ({ beforeEditing: () => h.look() }));
vi.mock('$lib/draftStore', async (original: () => Promise<object>) => ({
  ...(await original()),
  saveDraft: (draft: Record<string, unknown>) => {
    h.saved.push(draft);
    return { draftId: 'draft-1' };
  }
}));
vi.mock('$lib/eventFetch', () => ({ buildPoolRelaySet: () => undefined }));
vi.mock('../CustomAvatar.svelte', () => import('../../test/Nothing.svelte'));
vi.mock('../AuthorName.svelte', () => import('../../test/Nothing.svelte'));
vi.mock('../AuthorProfile.svelte', () => import('../../test/Nothing.svelte'));
vi.mock('../SaveButton.svelte', () => import('../../test/Nothing.svelte'));
vi.mock('../comments/CommentThread.svelte', () => import('../../test/Nothing.svelte'));
vi.mock('../NoteRepost.svelte', () => import('../../test/Nothing.svelte'));
vi.mock('./TotalLikes.svelte', () => import('../../test/Nothing.svelte'));
vi.mock('./RecipeReactionPills.svelte', () => import('../../test/Nothing.svelte'));
vi.mock('./TopZappers.svelte', () => import('../../test/Nothing.svelte'));
vi.mock('./TotalZaps.svelte', () => import('../../test/Nothing.svelte'));
vi.mock('./TotalComments.svelte', () => import('../../test/Nothing.svelte'));

import NDK, { NDKEvent } from '@nostr-dev-kit/ndk';
import { openedUnchecked } from '$lib/recipeBasis';
import Recipe from './Recipe.svelte';

const ME = 'a'.repeat(64);
const ndk = new NDK();
const recipe = (title: string, at: number, d = 'pasta') => ({
  id: String(at).padStart(64, '0'),
  kind: 30023,
  pubkey: ME,
  created_at: at,
  sig: '',
  content: '## Ingredients\n\n- pasta\n\n## Directions\n\n1. Boil.\n',
  tags: [
    ['d', d],
    ['title', title],
    ['t', 'zapcooking']
  ]
});
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);

let page: Recipe;
async function edit() {
  page = new Recipe({
    target: document.body,
    props: { event: new NDKEvent(ndk, recipe('Pasta', 1)) }
  });
  await vi.waitFor(() => {
    if (!button('Edit Recipe')) {
      document.querySelector<HTMLElement>('[aria-label="Recipe options"]')?.click();
    }
    expect(button('Edit Recipe')).toBeTruthy();
  });
  button('Edit Recipe')!.click();
}
beforeEach(() => {
  Object.assign(h, { went: [], saved: [] });
  openedUnchecked.clear();
  HTMLCanvasElement.prototype.toDataURL = () => '';
});
afterEach(() => {
  page.$destroy();
  document.body.innerHTML = '';
});

it('starts from a newer version than the one shown', async () => {
  h.look = async () => ({ status: 'newer', event: recipe('From my laptop', 9) });
  await edit();
  await vi.waitFor(() => expect(h.went).toEqual(['/create?draft=draft-1']));
  expect(h.saved).toMatchObject([
    { title: 'From my laptop', address: `30023:${ME}:pasta`, basis: { version: { at: 9 } } }
  ]);
  expect([...openedUnchecked]).toEqual([]);
});

it('starts from this one, and tells the editor, when it could not look', async () => {
  h.look = async () => ({ status: 'not-checked', silent: [] });
  await edit();
  await vi.waitFor(() => expect(h.went).toHaveLength(1));
  expect(h.saved).toMatchObject([{ title: 'Pasta', basis: { version: { at: 1 } } }]);
  expect([...openedUnchecked]).toEqual(['draft-1']);
});

it('makes no draft of a recipe deleted somewhere else', async () => {
  h.look = async () => ({ status: 'deleted', at: 5 });
  await edit();
  await vi.waitFor(() =>
    expect(document.body.textContent).toContain('This recipe was deleted somewhere else.')
  );
  button('OK')!.click();
  await vi.waitFor(() =>
    expect(document.body.textContent).not.toContain('This recipe was deleted somewhere else.')
  );
  expect([h.saved, h.went]).toEqual([[], []]);
});

for (const [what, leave] of [
  ['left', () => page.$destroy()],
  [
    'went to another recipe',
    () => page.$set({ event: new NDKEvent(ndk, recipe('Soup', 2, 'soup')) })
  ]
] as const) {
  it(`does nothing if they ${what} while it was looking`, async () => {
    let answer: ((found: object) => void) | undefined;
    h.look = () => new Promise((resolve) => (answer = resolve));
    await edit();
    await vi.waitFor(() => expect(answer).toBeTruthy());
    leave();
    answer!({ status: 'newest' });
    await new Promise((r) => setTimeout(r, 50));
    expect([h.saved, h.went]).toEqual([[], []]);
  });
}
