// @vitest-environment jsdom

/** A recipe grid that is already on screen when the "hide everywhere" list arrives or changes. */
import { afterEach, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const none = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  vi.stubGlobal('localStorage', none);
});
// The real one connects to relays.
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('') };
});
vi.mock('./RecipeCard.svelte', async () => {
  // @ts-expect-error Svelte ships no types for this path.
  const svelte = await import('svelte/internal');
  const { SvelteComponent, init, safe_not_equal, insert, text, detach } = svelte;
  const fragment = ([event]: { tags: string[][] }[]) => {
    const title = text(`[${event.tags[1][1]}]`);
    return {
      c() {},
      m: (target: Node, anchor: Node) => insert(target, title, anchor),
      p() {},
      i() {},
      o() {},
      d: (gone: boolean) => gone && detach(title)
    };
  };
  class Card extends SvelteComponent {
    constructor(options: never) {
      super();
      const event = ($$: unknown, props: { event: unknown }) => [props.event];
      init(this, options, event, fragment, safe_not_equal, { event: 0 });
    }
  }
  return { default: Card };
});

import { setHiddenList } from '$lib/blockedAccounts';
import { addressOf, hashOf } from '$lib/hiddenList';
import Feed from './Feed.svelte';

const COOK = 'a'.repeat(64);
const BAD = 'b'.repeat(64);
const nothing = { accounts: [], posts: [], addresses: [] };
const recipe = (id: string, pubkey: string, title: string) => ({
  id: id.repeat(64),
  pubkey,
  kind: 30023,
  content: 'Stir.',
  tags: [
    ['d', title],
    ['title', title]
  ]
});
const events = [recipe('1', COOK, 'Cake'), recipe('2', COOK, 'Bread'), recipe('3', BAD, 'Pie')];
const shown = () => [...document.body.textContent!.matchAll(/\[(\w+)\]/g)].map((m) => m[1]);

afterEach(() => setHiddenList(nothing));

it('drops what the list hides, and shows it again after an undo', async () => {
  // `lists` skips the check that each one is written as a recipe.
  const props = { events: events as never, loaded: true, lists: true };
  const feed = new Feed({ target: document.body, props });
  expect(shown()).toEqual(['Cake', 'Bread', 'Pie']);

  const cake = hashOf(addressOf(30023, COOK, 'Cake'));
  setHiddenList({ ...nothing, accounts: [hashOf(BAD)], addresses: [cake] });
  await vi.waitFor(() => expect(shown()).toEqual(['Bread']));

  setHiddenList(nothing);
  await vi.waitFor(() => expect(shown()).toEqual(['Cake', 'Bread', 'Pie']));
  feed.$destroy();
});
