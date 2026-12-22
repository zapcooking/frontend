/** What Add to groceries saves for Cheffy's own recipe: the real store and the real saved format. */
import { get } from 'svelte/store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable({}),
    userPublickey: writable('a'.repeat(64)),
    ndkReady: Promise.resolve()
  };
});

import { groceryStore } from '$lib/stores/groceryStore';
import { createEmptyList } from '$lib/services/groceryService';
import { cheffyRecipeItems } from './cheffyRecipe';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  groceryStore.clear();
  vi.useRealTimers();
});

describe('Cheffy’s recipe on a grocery list', () => {
  it('adds items as if typed by hand, with no recipe link or source', () => {
    const list = createEmptyList('Tonight');
    groceryStore.adopt(list, 1);
    const { items } = cheffyRecipeItems('# Rice\n\n## Ingredients\n- 1 cup rice\n- 2 eggs\n');
    for (const { name, quantity } of items) groceryStore.addItem(list.id, name, quantity);

    const now = get(groceryStore).lists.find((l) => l.id === list.id)!;
    expect(now.items.map((i) => [i.quantity, i.name, i.origin])).toEqual([
      ['1 cup', 'rice', 'manual'],
      ['2', 'eggs', 'manual']
    ]);
    expect(now.recipeLinks).toEqual([]);
    for (const item of now.items) {
      expect(item.recipeId).toBeUndefined();
      expect(item.sources).toBeUndefined();
    }
    // Not saved yet, so nothing may say it is.
    expect(groceryStore.hasUnsavedEdit(list.id)).toBe(true);
  });
});
