import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import {
  SENT_SHOWN_MS,
  addSendingPost,
  endSendingPost,
  forgetSent,
  markSendingPost,
  sendingPosts,
  settleSent
} from './sendingPosts';

const now = Math.floor(Date.now() / 1000);
const add = (over = {}) =>
  addSendingPost({ pubkey: 'me', targetId: 'note', kind: 1, content: 'hello', tags: [], state: 'mining', ...over });
const all = () => get(sendingPosts);

afterEach(() => void vi.useRealTimers());
beforeEach(() => {
  for (const p of all()) markSendingPost(p.id, 'sent');
  forgetSent(() => true);
});

it('is taken away when it was stopped or failed', () => {
  endSendingPost(add());
  expect(all()).toEqual([]);
});

it('stays once sent, until the real one is on the page', () => {
  const id = add();
  markSendingPost(id, 'sent');
  endSendingPost(id);
  expect(all()).toHaveLength(1);
  settleSent(all(), [{ pubkey: 'me', content: 'something else', created_at: now }]);
  expect(all()).toHaveLength(1);
  settleSent(all(), [{ pubkey: 'me', content: 'hello', created_at: now }]);
  expect(all()).toEqual([]);
});

it('gives way to the real one that comes back before the send is over', () => {
  add({ state: 'sending' });
  settleSent(all(), [{ pubkey: 'me', content: 'hello', created_at: now }]);
  expect(all()).toEqual([]);
});

it('is not mistaken for the same words said earlier, or by someone else', () => {
  add();
  settleSent(all(), [
    { pubkey: 'me', content: 'hello', created_at: now - 3600 },
    { pubkey: 'them', content: 'hello', created_at: now }
  ]);
  expect(all()).toHaveLength(1);
});

it('leaving the page forgets what was sent, and keeps what is on its way', () => {
  markSendingPost(add(), 'sent');
  const id = add();
  forgetSent((p) => p.targetId === 'note');
  expect(all().map((p) => p.id)).toEqual([id]);
});

it('is gone after a while on a page that never lists it', () => {
  vi.useFakeTimers();
  markSendingPost(add(), 'sent');
  const id = add();
  vi.advanceTimersByTime(SENT_SHOWN_MS);
  expect(all().map((p) => p.id)).toEqual([id]);
});

it('knows the real one by the time the event was given, however late it was shown', () => {
  add({ createdAt: now - 60 });
  settleSent(all(), [{ pubkey: 'me', content: 'hello', created_at: now - 60 }]);
  expect(all()).toEqual([]);
});
