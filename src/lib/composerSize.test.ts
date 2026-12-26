// @vitest-environment jsdom
import { get } from 'svelte/store';
import { expect, it, vi } from 'vitest';

it('opens the way it was last left', async () => {
  localStorage.clear();
  const { composerExpanded } = await import('./composerSize');
  expect(get(composerExpanded)).toBe(false);
  composerExpanded.set(true);
  vi.resetModules(); // the page reloaded
  const next = await import('./composerSize');
  expect(get(next.composerExpanded)).toBe(true);
});
