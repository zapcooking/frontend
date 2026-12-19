/**
 * The shared grocery list format (docs/grocery-contract.md), against the same
 * fixtures Android runs.
 */
import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';

vi.mock('$app/environment', () => ({ browser: false }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable(null), userPublickey: writable(''), ndkReady: Promise.resolve() };
});
vi.mock('$lib/relayListCache', () => ({
  getOutboxRelays: async () => [],
  getInboxRelays: async () => []
}));
vi.mock('$lib/encryptionService', () => ({}));

import { readGroceryList, writeGroceryList, type GroceryList } from '$lib/services/groceryService';
import { fromSnapshot, toSnapshot } from '$lib/stores/groceryStore';
import { createEmptyMealPlan } from '$lib/mealplan/schema';
import {
  applySnapshotToList,
  buildGrocerySnapshot,
  dropStaleSourcesFromList,
  editGroceryItem,
  mergeRequirementsIntoList,
  removeGroceryItemFromList
} from './requirements';

const FILE = 'src/test/fixtures/grocery-list.vectors.json';
const raw = readFileSync(FILE);
const vectors = JSON.parse(raw.toString());

const open = (c: any): GroceryList =>
  readGroceryList(c.content, { tags: c.tags, created_at: vectors.created_at }, 'from-d-tag');
/** As another app would read it. */
const content = (list: GroceryList) => JSON.parse(writeGroceryList(list).content);

function step(list: GroceryList, s: any): GroceryList {
  const items = (fn: (item: any) => any) => ({ ...list, items: list.items.map(fn) });
  switch (s.op) {
    case 'rename':
      return { ...list, title: s.title };
    case 'check':
      return items((i) => (i.id === s.id ? { ...i, checked: s.checked } : i));
    case 'add':
      return { ...list, items: [...list.items, s.item] };
    case 'delete':
      return fromSnapshot(removeGroceryItemFromList(toSnapshot(list), s.id), list);
    case 'reorder': {
      const next = [...list.items];
      next.splice(s.to, 0, ...next.splice(s.from, 1));
      return { ...list, items: next };
    }
    case 'edit': {
      const { op: _op, id, ...updates } = s;
      return items((i) => (i.id === id ? editGroceryItem(i, updates) : i));
    }
    case 'addRecipe': {
      const built = buildGrocerySnapshot(
        s.ingredients.map((ingredient: any) => ({
          ingredient,
          recipeId: s.recipeId,
          occurrenceId: `recipe:${s.recipeId}`
        })),
        []
      );
      return fromSnapshot(mergeRequirementsIntoList(toSnapshot(list), built.toBuy), list);
    }
    case 'openWeek':
      expect(s.plannedRecipes).toEqual([]);
      return fromSnapshot(
        dropStaleSourcesFromList(toSnapshot(list), createEmptyMealPlan(list.sourceWeekId!)),
        list
      );
  }
  throw new Error(`unknown step ${s.op}`);
}
const run = (c: any) => c.steps.reduce(step, open(c)) as GroceryList;
const forWeb = (c: any) => !c.clients || c.clients.includes('web');

it('uses the file the contract names', () => {
  const sha256 = createHash('sha256').update(raw).digest('hex');
  expect(readFileSync('docs/grocery-contract.md', 'utf8')).toContain(sha256);
});

describe('reading links', () => {
  for (const c of vectors.read.filter(forWeb)) {
    it(`case ${c.case}: ${c.name}`, () => {
      expect(open(c).recipeLinks).toEqual(c.expectedLinks);
    });
  }
});

describe('saving', () => {
  for (const c of vectors.save.filter(forWeb)) {
    it(`case ${c.case}: ${c.name}`, () => {
      const saved = run(c);
      const { updatedAt: _a, ...actual } = content(saved);
      const { updatedAt: _b, ...expected } = c.expectedContent;
      expect(actual).toEqual(expected);
      const links = writeGroceryList(saved).tags.filter((t) => t[0] === 'a');
      expect(links.map((t) => t[1])).toEqual(expected.recipeLinks);
    });
  }
});

describe("a week's list", () => {
  for (const c of vectors.weekList.filter(forWeb)) {
    it(`case ${c.case}: ${c.name}`, () => {
      const saved = content(run(c));
      expect(saved.items).toHaveLength(c.expected.items.length);
      for (const item of c.expected.items) {
        const keys = Object.keys(item);
        const matches = saved.items.filter((i: any) => keys.every((k) => i[k] === item[k]));
        expect(matches, JSON.stringify(saved.items)).toHaveLength(1);
      }
      expect(saved.recipeLinks).toEqual(c.expected.recipeLinks);
    });
  }
});

describe('fields this version does not know', () => {
  const source = (extra = {}) => ({
    recipeId: '30023:p:bread',
    occurrenceId: 'mon:dinner',
    quantity: '2 cups',
    ...extra
  });
  const list = () =>
    readGroceryList(
      {
        id: 'l',
        title: 'Week',
        items: [
          {
            id: 'i1',
            name: 'Flour',
            quantity: '2 cups',
            recipeId: '30023:p:bread',
            normalizedName: 'flour',
            origin: 'recipe',
            futureItem: 1,
            sources: [source({ futureSource: 2 })]
          }
        ],
        pantryCovered: [
          { name: 'Oil', quantity: '1 tbsp', amount: 1, futureCovered: 3, sources: [source()] }
        ],
        futureList: 4
      },
      { tags: [], created_at: 100 },
      'l'
    );
  const rows = [
    {
      ingredient: { name: 'flour', quantity: '3 cups' },
      recipeId: '30023:p:bread',
      occurrenceId: 'mon:dinner'
    }
  ];

  it('stay when the same meal is added again with a new amount', () => {
    const merged = mergeRequirementsIntoList(
      toSnapshot(list()),
      buildGrocerySnapshot(rows, []).toBuy
    );
    const [item] = content(fromSnapshot(merged, list())).items;
    expect(item).toMatchObject({ id: 'i1', quantity: '3 cups', futureItem: 1 });
    expect(item.sources[0]).toMatchObject({ quantity: '3 cups', futureSource: 2 });
  });

  it("stay when the week's list is generated again", () => {
    const applied = applySnapshotToList(toSnapshot(list()), buildGrocerySnapshot(rows, []));
    const saved = content(fromSnapshot(applied, list()));
    expect(saved.futureList).toBe(4);
    expect(saved.items[0]).toMatchObject({ id: 'i1', futureItem: 1 });
    expect(saved.items[0].sources[0]).toMatchObject({ quantity: '3 cups', futureSource: 2 });
  });

  it('stay on pantry matches, without an out-of-date amount', () => {
    const [covered] = content(fromSnapshot(toSnapshot(list()), list())).pantryCovered;
    expect(covered.futureCovered).toBe(3);
    expect(covered).not.toHaveProperty('amount');
  });
});

it('keeps the link of an item with no sources only once', () => {
  const list = readGroceryList(
    {
      items: [
        { id: 'a', name: 'Flour', quantity: '1 cup', recipeId: '30023:p:x' },
        { id: 'b', name: 'Salt', quantity: '', recipeId: '30023:p:x' },
        { id: 'c', name: 'Candles', quantity: '' }
      ],
      recipeLinks: ['30023:p:x', '30023:p:unused']
    },
    { tags: [], created_at: 100 },
    'l'
  );
  const next = dropStaleSourcesFromList(toSnapshot(list), createEmptyMealPlan('2026-W51'));
  expect(next.recipeLinks).toEqual(['30023:p:x']);
  expect(next.items).toHaveLength(3);
});
