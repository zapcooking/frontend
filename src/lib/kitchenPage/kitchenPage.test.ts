import { describe, expect, it } from 'vitest';
import {
  MAX_FEATURED,
  isRecipeMuted,
  kitchenRecipe,
  newestFirst,
  publishedAt,
  readPageSettings,
  searchRecipes
} from './kitchenPage';
import { NOW, testCook } from './testCook.testutil';

const cook = testCook();

describe('page settings', () => {
  it('keeps the order and only the cook’s own recipes and packs', () => {
    const other = testCook();
    const a = cook.recipeAddress('b:with:colons');
    const b = cook.recipeAddress('a');
    const pack = cook.packAddress('p');
    expect(
      readPageSettings(
        cook.settings({
          featured: [a, b, a, other.recipeAddress('x'), pack, 'nonsense', 7],
          collections: [pack, other.packAddress('p'), a],
          later: 'ignored'
        })
      )
    ).toEqual({ on: true, featured: [a, b], collections: [pack], links: [], more: [] });
  });

  it('takes six featured recipes at most', () => {
    const featured = Array.from({ length: 9 }, (_, i) => cook.recipeAddress(`r${i}`));
    expect(readPageSettings(cook.settings({ featured }))?.featured).toEqual(
      featured.slice(0, MAX_FEATURED)
    );
  });

  it('is off unless it says on, and unreadable settings are none at all', () => {
    expect(readPageSettings(cook.settings({ page: 'off' }))?.on).toBe(false);
    expect(readPageSettings(cook.settings({ page: true }))?.on).toBe(false);
    expect(readPageSettings(cook.settings({ schemaVersion: undefined }))).toBeNull();
    expect(readPageSettings({ ...cook.settings(), content: 'not json' })).toBeNull();
    expect(readPageSettings({ ...cook.settings(), content: 'null' })).toBeNull();
    expect(readPageSettings({ ...cook.settings(), tags: [['d', 'mealplan-2026-W51']] })).toBeNull();
  });
});

describe('recipes', () => {
  it('use published_at, or the event’s own date when it is missing or wrong', () => {
    const at = (value?: string) =>
      publishedAt({ created_at: NOW, tags: value === undefined ? [] : [['published_at', value]] });
    expect(at('1500000000')).toBe(1_500_000_000);
    for (const bad of [undefined, '', 'soon', '0', '-5', '1.5', String(NOW * 1000)])
      expect(at(bad)).toBe(NOW);
  });

  it('sort newest first by that date', () => {
    const list = [
      cook.recipe('old', { publishedAt: 1_400_000_000 }),
      cook.recipe('new', { at: NOW - 50 }),
      cook.recipe('middle', { publishedAt: 1_600_000_000 })
    ].map((e) => kitchenRecipe(e)!);
    expect(list.sort(newestFirst).map((r) => r.title)).toEqual([
      'Recipe new',
      'Recipe middle',
      'Recipe old'
    ]);
  });

  it('are found by title first, then tags and text, whatever the accents', () => {
    const list = [
      cook.recipe('a', { title: 'Plain cake', text: 'crème fraîche' }),
      cook.recipe('b', { title: 'Crème brûlée' }),
      cook.recipe('c', { title: 'Soup', tags: [['t', 'Creme']] }),
      cook.recipe('d', { title: 'Toast' })
    ].map((e) => kitchenRecipe(e)!);
    const find = (q: string) => searchRecipes(list, q).map((r) => r.title);
    expect(find('CREME')).toEqual(['Crème brûlée', 'Plain cake', 'Soup']);
    expect(find('  cake  fraiche ')).toEqual(['Plain cake']);
    expect(find('nothing like it')).toEqual([]);
    expect(find('  ')).toHaveLength(4);
  });

  it('follow the reader’s mutes: the cook, a word, a tag or one recipe', () => {
    const recipe = kitchenRecipe(cook.recipe('a', { tags: [['t', 'Dessert']], text: 'cilantro' }))!;
    const none = { pubkeys: [], words: [], tags: [], threads: [] };
    const muted = (list: object) => isRecipeMuted({ ...none, ...list }, cook.pubkey, recipe);
    expect(isRecipeMuted(null, cook.pubkey, recipe)).toBe(false);
    expect(muted({})).toBe(false);
    expect(muted({ pubkeys: [{ type: 'pubkey', value: cook.pubkey }] })).toBe(true);
    expect(muted({ words: [{ type: 'word', value: 'Cilantro' }] })).toBe(true);
    expect(muted({ tags: [{ type: 'tag', value: 'dessert' }] })).toBe(true);
    expect(muted({ threads: [{ type: 'thread', value: recipe.id }] })).toBe(true);
  });
});
