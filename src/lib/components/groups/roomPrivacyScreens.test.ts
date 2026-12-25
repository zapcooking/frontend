// @vitest-environment jsdom

/** What the room list and the create dialog show while and after privacy changes. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Writable } from 'svelte/store';

const ROOM = { id: 'room', name: 'Test room', picture: '', about: '', messages: [] };

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable(null), userPublickey: writable('a'.repeat(64)) };
});
vi.mock('$lib/nip29', () => ({
  editGroupMetadata: vi.fn(),
  deleteGroup: vi.fn(),
  uploadGroupPicture: vi.fn(),
  createInvite: vi.fn(async () => 'made-up')
}));
vi.mock('$lib/stores/groups', async () => {
  const { writable } = await import('svelte/store');
  return {
    sortedGroups: writable([]),
    groupsLoading: writable(false),
    groupsSyncing: writable(false),
    setGroupMetadata: vi.fn(),
    changeGroupVisibility: vi.fn(),
    removeGroup: vi.fn(),
    startGroup: vi.fn()
  };
});
vi.mock('$lib/toast', () => ({ showToast: vi.fn() }));

import { changeGroupVisibility, sortedGroups, startGroup } from '$lib/stores/groups';
import { showToast } from '$lib/toast';
import CreateGroupModal from './CreateGroupModal.svelte';
import GroupList from './GroupList.svelte';

const rooms = sortedGroups as unknown as Writable<object[]>;
const settled = () => new Promise((r) => setTimeout(r, 0));
const mark = (title: string) => document.querySelector(`[title="${title}"]`);
const button = (text: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)!;

let mounted: { $destroy(): void };
beforeEach(() => {
  document.body.innerHTML = '';
  vi.clearAllMocks();
});
afterEach(() => mounted.$destroy());

describe('the room list', () => {
  for (const [tap, before, after] of [
    ['Make Public', 'Private', 'Public'],
    ['Make Private', 'Public', 'Private']
  ]) {
    for (const problem of [null, 'It was refused.']) {
      it(`${tap}: "Updating..." until the answer${problem ? ', which is a problem' : ''}`, async () => {
        rooms.set([{ ...ROOM, isPrivate: before === 'Private' }]);
        mounted = new GroupList({ target: document.body, props: { isLoggedIn: true } });
        expect(mark(before)).not.toBeNull();

        let answer!: (problem: string | null) => void;
        vi.mocked(changeGroupVisibility).mockReturnValue(new Promise((r) => (answer = r)));
        (mark('Group options') as HTMLElement).click();
        await settled();
        button(tap).click();
        await settled();
        expect(button(tap), 'the menu is closed').toBeUndefined();
        expect(button('Invite Link')).toBeUndefined();
        expect(document.body.textContent).toContain('Updating...');
        expect(mark('Private')).toBeNull();
        expect(mark('Public')).toBeNull();

        if (!problem) rooms.set([{ ...ROOM, isPrivate: after === 'Private' }]);
        answer(problem);
        await settled();
        expect(document.body.textContent).not.toContain('Updating...');
        expect(mark(problem ? before : after)).not.toBeNull();
        expect(vi.mocked(showToast).mock.calls).toEqual(
          problem ? [['error', problem, 10_000]] : []
        );
      });
    }
  }

  for (const choice of ['Edit Name', 'Picture', 'Invite Link', 'Delete']) {
    it(`closes the menu after ${choice}, and it opens again`, async () => {
      rooms.set([ROOM]);
      mounted = new GroupList({ target: document.body, props: { isLoggedIn: true } });
      (mark('Group options') as HTMLElement).click();
      await settled();
      button(choice).click();
      await settled();
      expect(button('Make Public')).toBeUndefined();
      (mark('Group options') as HTMLElement).click();
      await settled();
      expect(button('Make Public')).toBeDefined();
    });
  }

  it('closes the menu at the first click elsewhere, and its button opens and closes it', async () => {
    const other = { ...ROOM, id: 'other', name: 'Other room' };
    rooms.set([ROOM, other]);
    mounted = new GroupList({ target: document.body, props: { isLoggedIn: true } });
    const buttons = [...document.querySelectorAll<HTMLElement>('[title="Group options"]')];
    const menus = () =>
      buttons.map((b) => [...b.parentElement!.querySelectorAll('button')].length > 1);
    const click = async (at: HTMLElement) => {
      at.click();
      await settled();
      return menus();
    };
    expect(buttons).toHaveLength(2);

    expect(await click(buttons[0])).toEqual([true, false]);
    expect(await click(document.body)).toEqual([false, false]);
    expect(await click(buttons[0])).toEqual([true, false]);
    expect(await click(buttons[0])).toEqual([false, false]);
    expect(await click(buttons[0])).toEqual([true, false]);
    expect(await click(buttons[1])).toEqual([false, true]);
    expect(await click(document.body)).toEqual([false, false]);
  });

  it('leaves the marks of other rooms alone', async () => {
    rooms.set([
      { ...ROOM, isPrivate: true },
      { ...ROOM, id: 'other', isPrivate: true }
    ]);
    mounted = new GroupList({ target: document.body, props: { isLoggedIn: true } });
    vi.mocked(changeGroupVisibility).mockReturnValue(new Promise(() => {}));
    (mark('Group options') as HTMLElement).click();
    await settled();
    button('Make Public').click();
    await settled();
    expect(document.querySelectorAll('[title="Private"]')).toHaveLength(1);
  });
});

it('the create dialog keeps a problem up for ten seconds', async () => {
  vi.mocked(startGroup).mockResolvedValue({ groupId: 'room', problem: 'Not sure.', notice: null });
  mounted = new CreateGroupModal({ target: document.body, props: { open: true } });
  await settled();
  const name = document.querySelector<HTMLInputElement>('input[type=text], input:not([type])')!;
  name.value = 'Test room';
  name.dispatchEvent(new Event('input'));
  await settled();
  document.querySelector('form')?.dispatchEvent(new Event('submit', { cancelable: true }));
  if (!vi.mocked(startGroup).mock.calls.length) {
    [...document.querySelectorAll('button')].find((b) => /create/i.test(b.textContent ?? ''))!.click();
  }
  await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith('error', 'Not sure.', 10_000));
});
