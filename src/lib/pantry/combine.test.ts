import { describe, expect, it } from 'vitest';
import { baseFor, combinePantries, sentSave } from './combine';
import { createEmptyPantry, type Pantry, type PantryItem } from './schema';

const item = (id: string, extra: Partial<PantryItem> = {}): PantryItem => ({
  id,
  name: id,
  normalizedName: (extra.name ?? id).toLowerCase(),
  createdAt: 1,
  updatedAt: 1,
  ...extra
});
const pantry = (...items: PantryItem[]): Pantry => ({ ...createEmptyPantry(1), items });
const RICE = item('Rice', { quantity: 1, unit: 'kg' });

/** Combines, then does it again on the result: that must change nothing. */
function combine(base: Pantry, mine: Pantry, newer: Pantry) {
  const result = combinePantries(base, mine, newer);
  const again = combinePantries(base, mine, result.pantry);
  expect(again.pantry.items).toEqual(result.pantry.items);
  return result;
}

describe('combinePantries', () => {
  it('only a newer date is not a change, on either side', () => {
    const later = { ...RICE, updatedAt: 9 };
    expect(combine(pantry(RICE), pantry(later), pantry(RICE)).changed).toBe(false);
    const removed = combine(pantry(RICE), pantry(), pantry(later));
    expect(removed.pantry.items).toEqual([]);
    expect(removed.kept).toEqual([]);
  });

  it('takes only the fields the cook changed', () => {
    const mine = { ...RICE, name: 'Basmati', normalizedName: 'basmati', updatedAt: 5 };
    const theirs = { ...RICE, quantity: 3, unit: 'lb', isStaple: true, shelf: 'top' } as PantryItem;
    const { pantry: result } = combine(pantry(RICE), pantry(mine), pantry(theirs));
    expect(result.items[0]).toMatchObject({
      name: 'Basmati',
      normalizedName: 'basmati',
      quantity: 3,
      unit: 'lb',
      isStaple: true,
      shelf: 'top'
    });
  });

  it('renamed there and a new amount here: keeps both', () => {
    const mine = { ...RICE, quantity: 5 };
    const theirs = { ...RICE, name: 'Basmati', normalizedName: 'basmati' };
    expect(combine(pantry(RICE), pantry(mine), pantry(theirs)).pantry.items[0]).toMatchObject({
      name: 'Basmati',
      quantity: 5
    });
  });

  it('in both but not in the base: nothing says the cook changed it, so theirs stays', () => {
    const theirs = { ...RICE, quantity: 3 };
    const result = combine(pantry(), pantry(RICE), pantry(theirs));
    expect(result.pantry.items).toEqual([theirs]);
    expect(result.changed).toBe(false);
  });

  it('a save that arrived after all is the base, so undoing it here works', () => {
    const five = pantry({ ...RICE, quantity: 5 });
    const newer = { id: 'own', pantry: five };
    const base = baseFor(newer, pantry(RICE), [sentSave('own', five, pantry(RICE), [])]);
    expect(combine(base, pantry(RICE), five).pantry.items[0].quantity).toBe(1);
  });

  it('what was confirmed when a save was sent was not added by it', () => {
    const milk = item('Milk');
    const sent = [sentSave('own', pantry(milk, RICE), pantry(milk), [])];
    // Milk was removed since, and another device has now put it back.
    const base = baseFor({ id: 'theirs', pantry: pantry(milk) }, pantry(), sent);
    expect(combine(base, pantry(), pantry(milk)).pantry.items).toEqual([milk]);
  });

  it('amount and unit go together, and can be cleared', () => {
    const mine = { ...RICE, quantity: 500, unit: 'g' };
    const theirs = { ...RICE, quantity: 2 };
    expect(combine(pantry(RICE), pantry(mine), pantry(theirs)).pantry.items[0]).toMatchObject({
      quantity: 500,
      unit: 'g'
    });
    const cleared = combine(pantry(RICE), pantry(item('Rice')), pantry(theirs)).pantry.items[0];
    expect(cleared).not.toHaveProperty('quantity');
    expect(cleared).not.toHaveProperty('unit');
  });

  it('a staple mark can be taken off', () => {
    const staple = { ...RICE, isStaple: true };
    const { pantry: result } = combine(pantry(staple), pantry(RICE), pantry(staple));
    expect(result.items[0]).not.toHaveProperty('isStaple');
  });

  it('removed there: comes back for a changed name or amount, not for a staple mark', () => {
    const back = (mine: PantryItem) =>
      combine(pantry(RICE), pantry(mine), pantry()).pantry.items.length;
    expect(back({ ...RICE, quantity: 2 })).toBe(1);
    expect(back({ ...RICE, name: 'Basmati', normalizedName: 'basmati' })).toBe(1);
    expect(back({ ...RICE, isStaple: true })).toBe(0);
    expect(back(RICE)).toBe(0);
  });

  for (const [what, change] of [
    ['name', { name: 'Basmati' }],
    ['amount', { quantity: 4 }],
    ['unit', { unit: 'lb' }],
    ['staple mark', { isStaple: true }]
  ] as [string, Partial<PantryItem>][]) {
    it(`removed here but the ${what} changed there: kept, and says so`, () => {
      const theirs = { ...RICE, ...change };
      const result = combine(pantry(RICE), pantry(), pantry(theirs));
      expect(result.pantry.items).toEqual([theirs]);
      expect(result.kept).toEqual([theirs]);
      expect(result.changed).toBe(false);
    });
  }

  it('added in both places: keeps theirs, and fills in only what it lacks', () => {
    const mine = item('mine', { normalizedName: 'milk', quantity: 2, unit: 'l', isStaple: true });
    const bare = item('theirs', { normalizedName: 'milk' });
    const filled = combine(pantry(), pantry(mine), pantry(bare)).pantry.items;
    expect(filled).toHaveLength(1);
    expect(filled[0]).toMatchObject({ id: 'theirs', quantity: 2, unit: 'l', isStaple: true });
    const full = { ...bare, quantity: 1, unit: 'pint' };
    expect(combine(pantry(), pantry(mine), pantry(full)).pantry.items[0]).toMatchObject({
      quantity: 1,
      unit: 'pint',
      isStaple: true
    });
  });

  it('renamed here to a name the newer pantry already has: keeps both', () => {
    const mine = { ...RICE, name: 'Beans', normalizedName: 'beans' };
    const beans = item('Beans', { quantity: 7 });
    const { pantry: result } = combine(pantry(RICE), pantry(mine), pantry(RICE, beans));
    expect(result.items.map((i) => [i.name, i.quantity])).toEqual([
      ['Beans', 1],
      ['Beans', 7]
    ]);
  });
});
