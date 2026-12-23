import { expect, it } from 'vitest';
import { parseKeptPantry, type KeptPantry } from './keptPantry';
import type { Pantry } from './schema';

const pantry: Pantry = {
  schemaVersion: 1,
  items: [
    {
      ...{ id: 'i1', name: 'Rice', normalizedName: 'rice', createdAt: 1, updatedAt: 2 },
      ...{ quantity: 2, unit: 'kg', isStaple: true },
      // From another app.
      ...{ shelf: 'top' }
    }
  ],
  createdAt: 5,
  updatedAt: 9
};
const kept: KeptPantry = {
  pantry,
  base: null,
  have: { at: 0, id: '' },
  sent: [{ at: 7, id: 'e1', pantry, added: ['i1'] }],
  signed: { event: { id: 'e2' } as any, at: 8 }
};
const stored = (value: unknown) => JSON.parse(JSON.stringify(value));

it('gives back what was kept, with fields it does not know', () => {
  for (const value of [kept, { ...kept, base: pantry, signed: null }]) {
    expect(parseKeptPantry('pantry', stored(value))).toEqual(value);
  }
});

it("isn't one: counts as a copy that can't be opened", () => {
  for (const wrong of [
    null,
    {},
    { ...kept, pantry: null },
    { ...kept, pantry: { ...pantry, items: 'x' } },
    { ...kept, pantry: { ...pantry, schemaVersion: 2 } },
    { ...kept, base: {} },
    { ...kept, have: { at: 'x', id: '' } },
    { ...kept, sent: [{ id: 'e1', pantry, added: [] }] },
    { ...kept, sent: null }
  ]) {
    expect(parseKeptPantry('pantry', stored(wrong))).toBeNull();
  }
  expect(parseKeptPantry('shop', stored(kept))).toBeNull();
});
