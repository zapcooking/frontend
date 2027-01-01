// @vitest-environment jsdom

/** Sending on the messages page, when the sender's own copy isn't saved. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// @ts-expect-error Svelte doesn't ship types for it. The server build, without onMount, is the default here.
vi.mock('svelte', () => import('svelte/internal'));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('a'.repeat(64)) };
});
vi.mock('$lib/nip17', () => ({ sendDirectMessage: vi.fn(), sendNip04DirectMessage: vi.fn() }));
vi.mock('$lib/encryptionService', () => ({}));
vi.mock('$lib/dmProtocol', async () => {
  const { readable } = await import('svelte/store');
  return {
    createDmProtocol: () => ({ ...readable('nip17'), start: () => {}, toggle: () => {} })
  };
});
vi.mock('./MessageBubble.svelte', () => import('../../../test/Nothing.svelte'));
vi.mock('../../../components/CustomAvatar.svelte', () => import('../../../test/Nothing.svelte'));
vi.mock('../../../components/CustomName.svelte', () => import('../../../test/Nothing.svelte'));

import { get } from 'svelte/store';
import { sendDirectMessage } from '$lib/nip17';
import { saveOwnCopy } from '$lib/ownCopy';
import { clearMessages, getConversation } from '$lib/stores/messages';
import MessageThread from './MessageThread.svelte';

const ME = 'a'.repeat(64);
const ALICE = 'b'.repeat(64);
const send = vi.mocked(sendDirectMessage);
const box = () => document.querySelector('textarea')!;
const notice = () => document.querySelector('[role="status"]');
const saveButton = () => notice()!.querySelector('button')!;

let thread: MessageThread;
beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  thread = new MessageThread({ target: document.body, props: { partnerPubkey: ALICE } });
});
afterEach(() => {
  thread.$destroy();
  clearMessages();
  vi.restoreAllMocks();
});

it('shows the message as sent, and saves the copy again without sending it again', async () => {
  let settle!: { ok: () => void; fail: (e: Error) => void };
  const save = vi.fn(() => new Promise<void>((ok, fail) => (settle = { ok, fail })));
  send.mockImplementation(async () => {
    void saveOwnCopy('id1', ME, save);
    return {
      id: 'id1',
      sender: ME,
      content: 'hello',
      tags: [['p', ALICE]],
      created_at: 1,
      protocol: 'nip17'
    };
  });

  box().value = 'hello';
  box().dispatchEvent(new Event('input'));
  box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));

  // Sent, with the copy still being made.
  await vi.waitFor(() => expect(box().value).toBe(''));
  expect(box().disabled).toBe(false);
  expect(get(getConversation(ALICE))?.messages).toHaveLength(1);
  expect(document.querySelector('.animate-spin')).toBeNull();
  expect(notice()).toBeNull();

  await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
  settle.fail(new Error('silent'));
  await vi.waitFor(() => expect(notice()?.textContent).toContain('Your message was sent'));

  saveButton().click();
  await vi.waitFor(() => expect(saveButton().disabled).toBe(true));
  expect(saveButton().textContent).toContain('Saving');
  await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  settle.ok();
  await vi.waitFor(() => expect(notice()).toBeNull());
  expect(send).toHaveBeenCalledTimes(1);
});

for (const [where, scrolledTo, endsAt] of [
  ['scrolls the notice into view for someone at the end of the chat', 1500, 2070],
  ['leaves someone who scrolled up to read where they are', 300, 300]
] as const) {
  it(where, async () => {
    const chat = document.querySelector<HTMLElement>('.overflow-y-auto')!;
    let height = 2000;
    Object.defineProperty(chat, 'scrollHeight', { get: () => height });
    Object.defineProperty(chat, 'clientHeight', { value: 500 });
    chat.scrollTop = scrolledTo;
    chat.dispatchEvent(new Event('scroll'));

    height = 2070; // with the notice
    await saveOwnCopy('id2', ME, () => Promise.reject(new Error('silent')));
    await new Promise((r) => setTimeout(r, 0));
    expect(chat.scrollTop).toBe(endsAt);
  });
}
