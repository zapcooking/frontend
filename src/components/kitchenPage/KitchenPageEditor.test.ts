// @vitest-environment jsdom

/** My page: a delete the cook has started, while the page around it changes. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const ME = 'a'.repeat(64);
const LINK = { title: 'Recipe 1', image: '', url: 'https://made-up.blog/1/' };

// Tests get Svelte's server build, where onMount does nothing.
// @ts-expect-error it has no types
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('a'.repeat(64)) };
});
vi.mock('$lib/authManager', () => ({ getAuthManager: () => null }));
vi.mock('$lib/nip65Routing', () => ({ getOwnWriteRelays: async () => [] }));
vi.mock('$lib/savedList', () => ({ signWithin: vi.fn() }));
vi.mock('$lib/stores/kitchenPages', () => ({
  setKitchenPath: vi.fn(),
  kitchenEditorOf: async () => ({ allowed: true, editing: 'yes', name: 'ben', nameKnown: true })
}));
vi.mock('$lib/kitchenPage/pageSettings', () => ({
  onlyTurnsOff: vi.fn(),
  savePageSettings: vi.fn(),
  turnPageOff: vi.fn(),
  loadPageSettings: vi.fn()
}));
vi.mock('$lib/kitchenPage/signedRequest', () => ({ signRequest: vi.fn() }));
// Not opened here, so an icon stands in for it.
vi.mock('../Nip05ClaimModal.svelte', () => import('phosphor-svelte/lib/X'));

import { loadPageSettings } from '$lib/kitchenPage/pageSettings';
import { signRequest } from '$lib/kitchenPage/signedRequest';
import { userPublickey } from '$lib/nostr';
import KitchenPageEditor from './KitchenPageEditor.svelte';

const settled = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
};
const text = () => document.body.textContent!.replace(/\s+/g, ' ');
const button = (name: string) =>
  [...document.querySelectorAll('button')].find(
    (b) => (b.getAttribute('aria-label') ?? b.textContent!.trim()) === name
  );
const press = async (name: string) => {
  const found = button(name);
  if (!found) throw new Error(`no button ${name}`);
  found.click();
  await settled();
};
/** Whether the delete button comes after the part that connects a blog. */
const isAfter = () =>
  !!(
    button('Check')!.compareDocumentPosition(button('Delete my list')!) &
    Node.DOCUMENT_POSITION_FOLLOWING
  );

let component: KitchenPageEditor;
let deletes: number;
let answer: object;
let sign: (header: string | null) => void;
async function open(links: object[]) {
  vi.mocked(loadPageSettings).mockResolvedValue({
    state: 'ready',
    settings: { on: false, featured: [], collections: [], links, more: [] }
  } as never);
  component = new KitchenPageEditor({ target: document.body, props: { pubkey: ME } });
  await settled();
}

beforeEach(() => {
  deletes = 0;
  answer = { state: 'none' };
  userPublickey.set(ME);
  vi.mocked(signRequest).mockImplementation(() => new Promise((done) => (sign = done)));
  vi.stubGlobal('fetch', async (url: string, init?: { method: string }) => {
    if (init?.method === 'DELETE') {
      deletes++;
      return Response.json(answer);
    }
    if (url.endsWith('/choices')) return Response.json({ recipes: [], packs: [], complete: true });
    return Response.json({ host: null });
  });
  vi.stubGlobal('confirm', () => true);
});
afterEach(() => {
  component.$destroy();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

it('offers to delete an old list below “Your blog” when there’s no blog and no link', async () => {
  await open([]);
  expect(isAfter()).toBe(true);
});

it('moves that offer there when the last link is removed', async () => {
  await open([LINK]);
  expect(isAfter()).toBe(false);
  await press('Remove Recipe 1');
  expect(isAfter()).toBe(true);
});

for (const [name, says, state] of [
  ['finishes', 'We don’t have a list of your recipes now.', 'none'],
  ['says when it fails', 'We couldn’t delete your list. Try again.', 'unavailable']
])
  it(`a delete ${name}, when the last link is removed before it’s signed`, async () => {
    answer = { state };
    await open([LINK]);
    await press('Delete my list');
    await press('Remove Recipe 1');
    expect(button('Deleting…')).toBeTruthy();
    sign('Nostr x');
    await settled();
    expect(deletes).toBe(1);
    expect(text()).toContain(says);
    expect(!!button('Delete my list')).toBe(state !== 'none');
  });

it('says when that delete isn’t signed', async () => {
  await open([LINK]);
  await press('Delete my list');
  await press('Remove Recipe 1');
  sign(null);
  await settled();
  expect(deletes).toBe(0);
  expect(text()).toContain('Nothing happened, because the request wasn’t signed.');
});

it('still deletes when the cook leaves the page, but not for another account', async () => {
  await open([]);
  await press('Delete my list');
  component.$destroy();
  sign('Nostr x');
  await settled();
  expect(deletes).toBe(1);

  await open([]);
  await press('Delete my list');
  userPublickey.set('b'.repeat(64));
  component.$destroy();
  sign('Nostr x');
  await settled();
  expect(deletes).toBe(1);
});
