// @vitest-environment jsdom

/** The create button opens the composer in one press; Go live sits beside it. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ went: [] as string[], drafts: 0, allowed: true, asked: [] as string[] }));
vi.mock('$app/navigation', () => ({ goto: (to: string) => void h.went.push(to) }));
vi.mock('$app/stores', async () => {
  const { writable } = await import('svelte/store');
  return { page: writable({ url: new URL('https://zap.cooking/feed') }) };
});
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { userPublickey: writable('AB'.repeat(32)) };
});
vi.mock('$lib/auth/requireAuth', () => ({
  requireAuth: async (o: { reason: string }) => (h.asked.push(o.reason), h.allowed)
}));
vi.mock('$lib/stores/membershipStatus', async () => {
  const { writable } = await import('svelte/store');
  return { membershipStatusMap: writable({}), queueMembershipLookup: () => {} };
});
vi.mock('$lib/monoComposerStore', async () => {
  const { writable } = await import('svelte/store');
  const open = writable<string | null>(null);
  return { monoComposerOpen: open, openMonoComposer: (tab: string) => open.set(tab), monoDraftCount: () => h.drafts };
});
for (const [path, name] of [
  ['$lib/replyDraftStore', 'replyDraftsStore'],
  ['$lib/draftStore', 'draftsStore'],
  ['./reads/articleDraftStore', 'drafts']
])
  vi.doMock(path, async () => ({ [name]: (await import('svelte/store')).writable([]) }));

import { tick } from 'svelte';
import { get, type Writable } from 'svelte/store';
import { page } from '$app/stores';
import { monoComposerOpen } from '$lib/monoComposerStore';
import { membershipStatusMap } from '$lib/stores/membershipStatus';
import { miningOp, startMiningOp } from '$lib/stores/miningOp';
import { storeDrafts } from '$lib/composerDrafts';
import { addPendingOp, removePendingOp } from '$lib/stores/pendingOps';
const { draftsStore } = await import('$lib/draftStore');
const { default: CreateButton } = await import('./CreateButton.svelte');

const opened = monoComposerOpen as unknown as Writable<string | null>;
const pencil = () => document.querySelector<HTMLButtonElement>('.create-trigger')!;
const goLive = () => document.querySelector<HTMLButtonElement>('.go-live');
const press = async (b: HTMLElement) => {
  b.click();
  await vi.waitFor(() => expect(h.asked.length).toBeGreaterThan(0));
  await tick();
};
let button: InstanceType<typeof CreateButton>;
beforeEach(() => {
  Object.assign(h, { went: [], drafts: 0, allowed: true, asked: [] });
  opened.set(null);
  button = new CreateButton({ target: document.body });
});
afterEach(() => {
  button.$destroy();
  miningOp.set(null);
  (membershipStatusMap as unknown as Writable<object>).set({});
  document.body.innerHTML = '';
});

it('one press opens the composer on Notes, with no menu', async () => {
  expect(pencil().getAttribute('aria-label')).toBe('New post');
  await press(pencil());
  expect(get(opened)).toBe('notes');
  expect(document.querySelectorAll('button')).toHaveLength(2);
});

it('opens nothing when sign-in is declined', async () => {
  h.allowed = false;
  await press(pencil());
  await press(goLive()!);
  expect(get(opened)).toBeNull();
  expect(h.went).toEqual([]);
});

it('counts the saved drafts, again when they change', async () => {
  expect(document.querySelector('.create-drafts')).toBeNull();
  h.drafts = 1;
  // A note or poll draft, saved or synced in: only storage has it.
  storeDrafts({}, {});
  await tick();
  expect(pencil().getAttribute('aria-label')).toBe('New post, 1 saved draft');
  h.drafts = 2;
  (draftsStore as unknown as Writable<unknown[]>).set([{}]);
  await tick();
  expect(pencil().getAttribute('aria-label')).toBe('New post, 2 saved drafts');
  h.drafts = 120;
  (draftsStore as unknown as Writable<unknown[]>).set([{}, {}]);
  await tick();
  expect(pencil().getAttribute('aria-label')).toBe('New post, 120 saved drafts');
  expect(document.querySelector('.create-drafts')!.textContent).toBe('99+');
});

it('Go live leads to the host page, or to membership with a Cook+ label', async () => {
  await press(goLive()!);
  expect(h.went).toEqual(['/live/new']);
  (membershipStatusMap as unknown as Writable<object>).set({ ['ab'.repeat(32)]: { active: false, tier: 'unknown', state: 'inactive' } });
  await tick();
  expect(goLive()!.textContent).toContain('Cook+');
  await press(goLive()!);
  await vi.waitFor(() => expect(h.went).toEqual(['/live/new', '/membership']));
});

it('Go live makes room for the posting and mining status', async () => {
  const op = addPendingOp('Posting...');
  await tick();
  expect(goLive()).toBeNull();
  removePendingOp(op);
  await tick();
  expect(goLive()).not.toBeNull();
  startMiningOp(20, () => {});
  await tick();
  expect(goLive()).toBeNull();
  expect(pencil().disabled).toBe(true);
});

it('Escape on Go live gives the focus back to the button', async () => {
  goLive()!.focus();
  goLive()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await tick();
  expect(document.activeElement).toBe(pencil());
  expect(document.querySelector('.create-live')!.classList).toContain('dismissed');
});

it('is Cancel on the create pages', async () => {
  (page as unknown as Writable<object>).set({ url: new URL('https://zap.cooking/create') });
  await tick();
  expect(pencil().getAttribute('aria-label')).toBe('Cancel');
  expect(goLive()).toBeNull();
  (page as unknown as Writable<object>).set({ url: new URL('https://zap.cooking/feed') });
});
