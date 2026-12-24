// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable(null), ndkReady: Promise.resolve(), userPublickey: writable('') };
});

import { loadTimerSettings } from './timerSettings';

beforeEach(() => localStorage.clear());

it('counts down before a post by default, for 10 seconds, but not before a reply', async () => {
  expect(await loadTimerSettings()).toMatchObject({
    postCountdownEnabled: true,
    postCountdownSecs: 10,
    postCountdownIncludesReplies: false
  });
});

it('stays off for someone who turned it off', async () => {
  localStorage.setItem('timerSettings', JSON.stringify({ postCountdownEnabled: false }));
  expect((await loadTimerSettings()).postCountdownEnabled).toBe(false);
});
