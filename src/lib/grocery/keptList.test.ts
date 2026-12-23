import { expect, it, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', () => ({}));
vi.mock('$lib/relayListCache', () => ({}));
vi.mock('$lib/encryptionService', () => ({}));
vi.mock('$lib/extensionRestore', () => ({}));

import { parseKeptList, type KeptList } from './keptList';
import { readGroceryList, type GroceryList } from '$lib/services/groceryService';
import vectors from '../../test/fixtures/grocery-list.vectors.json';

const list: GroceryList = {
  ...{ id: 'shop', title: 'Shop', items: [], recipeLinks: [], createdAt: 5, updatedAt: 9 },
  // From a newer version of the app.
  ...{ aisleOrder: ['dairy'] }
};
const kept: KeptList = {
  list,
  base: null,
  have: { at: 0, id: '' },
  sent: [{ at: 7, id: 'e1', list, added: ['i1'] }],
  signed: { event: { id: 'e2' } as any, at: 8 }
};
const stored = (value: unknown) => JSON.parse(JSON.stringify(value));

it('gives back what was kept', () => {
  expect(stored(parseKeptList('shop', stored(kept)))).toEqual(stored(kept));
  expect(stored(parseKeptList('shop', stored({ ...kept, base: list, signed: null })))).toEqual(
    stored({ ...kept, base: list, signed: null })
  );
});

it('also for every list in the shared fixtures, with fields it does not know', () => {
  let seen = 0;
  const visit = (value: any): void => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value.items) && value.items.length && typeof value.id === 'string') {
      const read = readGroceryList(value, { tags: [], created_at: 9 }, value.id);
      const back = parseKeptList(value.id, stored({ ...kept, list: read, sent: [] }));
      expect(stored(back!.list)).toEqual(stored(read));
      seen++;
    }
    Object.values(value).forEach(visit);
  };
  visit(vectors);
  expect(seen).toBeGreaterThan(0);
});

it("isn't one: counts as a copy that can't be opened", () => {
  for (const wrong of [
    null,
    {},
    { ...kept, list: null },
    { ...kept, list: { ...list, id: 'other' } },
    { ...kept, list: { ...list, items: 'x' } },
    { ...kept, base: {} },
    { ...kept, have: { at: 'x', id: '' } },
    { ...kept, sent: [{ id: 'e1', list, added: [] }] },
    { ...kept, sent: null }
  ]) {
    expect(parseKeptList('shop', stored(wrong))).toBeNull();
  }
});
