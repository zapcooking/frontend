// @vitest-environment jsdom
/** The sign-out question on screen, with a Spark wallet that has no backup. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { get, writable } from 'svelte/store';

const h = vi.hoisted(() => ({
  posts: 0,
  finish: (_backedUp: boolean) => {}
}));
// @ts-expect-error Svelte ships no types for this path.
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$app/environment', () => ({ browser: true, dev: false }));
vi.mock('$lib/nostr', () => ({ userPublickey: writable('anna') }));
vi.mock('$lib/publishQueue', () => ({ publishQueue: { countUnsent: async () => h.posts } }));
vi.mock('$lib/kitchenSaveStatus', () => ({ KITCHEN_KINDS: [] }));
vi.mock('$lib/keptChanges', () => ({ readKept: async () => ({ copies: [], unopened: 0 }) }));
vi.mock('$lib/savedPhrase', () => ({
  hasSavedPhrase: () => true,
  isPhraseBackedUp: () => new Promise<boolean>((resolve) => (h.finish = resolve))
}));

import SignOutWarning from './SignOutWarning.svelte';
import { okToSignOut } from '$lib/signOutWarning';
import { closeWallet, walletModalOpen } from '$lib/wallet/walletModalStore';

let screen: SignOutWarning;
beforeEach(() => {
  h.posts = 0;
  screen = new SignOutWarning({ target: document.body });
});
afterEach(() => {
  screen.$destroy();
  closeWallet();
});

const wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const buttons = () => [...document.querySelectorAll<HTMLButtonElement>('.buttons button')];
const labels = () => buttons().map((b) => b.textContent!.trim());
const press = (label: string) =>
  buttons()
    .find((b) => b.textContent!.trim() === label)!
    .click();

it('only offers to stay during the check, then all three', async () => {
  const asked = okToSignOut();
  await wait();
  expect(labels()).toEqual(['Stay signed in']);
  h.finish(false);
  await wait();
  expect(labels()).toEqual(['Back up first', 'Stay signed in', 'Sign out anyway']);
  // A tap meant for what was there before can't delete anything.
  expect(buttons()[2].disabled).toBe(true);
  await wait(650);
  press('Sign out anyway');
  expect(await asked).toBe(true);
});

it('only a press that began on "Sign out anyway" counts, not one from before it was there', async () => {
  const asked = okToSignOut();
  let answer: boolean | undefined;
  void asked.then((ok) => (answer = ok));
  await wait();
  const down = (on: Element) => on.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  const lift = () =>
    buttons()[2].dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
  // The finger is on "Stay signed in", and the question changes under it.
  down(buttons()[0]);
  h.finish(false);
  await wait(650);
  lift();
  await wait();
  expect(answer).toBeUndefined();
  // Nor does one that begins on the button beside it.
  down(buttons()[1]);
  lift();
  await wait();
  expect(answer).toBeUndefined();
  down(buttons()[2]);
  lift();
  expect(await asked).toBe(true);
});

it('"Back up first" opens the wallet and signs nobody out', async () => {
  const asked = okToSignOut();
  await wait();
  h.finish(false);
  await wait();
  press('Back up first');
  expect(await asked).toBe(false);
  expect(get(walletModalOpen)).toBe(true);
});

it('moves from the question about posts to the one about the wallet', async () => {
  h.posts = 1;
  void okToSignOut();
  await wait(650);
  expect(labels()).toEqual(['Stay signed in', 'Sign out']);
  press('Sign out');
  await wait();
  expect(labels()).toEqual(['Stay signed in']);
  expect(document.activeElement).toBe(buttons()[0]);
  press('Stay signed in');
});
