import { describe, expect, it } from 'vitest';
import { recipeAddress } from './recipeAddress';
import { isRecipeEdit, newestDate, parseRecipeBasis, withSent } from './recipeBasis';

const ME = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const DRAFT = 'draft-1735300000000-k3j9x2m1q';
const own = recipeAddress(undefined, ME, 'Leek soup', DRAFT).address;
const kept = `30023:${ME}:leek-soup`;
const version = { id: 'v1', at: 100 };

describe('is publishing this an edit of a recipe that is out already?', () => {
  const cases: Array<[string, Parameters<typeof isRecipeEdit>[0], boolean]> = [
    ['a new recipe', { basis: { isNew: true }, address: kept, draftId: DRAFT }, false],
    ['an edit', { basis: { version }, address: own, draftId: DRAFT }, true],
    ['no address yet', { basis: { version }, draftId: DRAFT }, false],
    ["another cook's", { address: `30023:${OTHER}:soup`, draftId: DRAFT }, false],
    ['old draft, its own address', { address: own, draftId: DRAFT }, false],
    [
      'old draft without a title',
      { address: recipeAddress(undefined, ME, '', DRAFT).address, draftId: DRAFT },
      false
    ],
    ['old draft, an address it was given', { address: kept, draftId: DRAFT }, true],
    [
      'old draft that says when it came out',
      { address: own, publishedAt: 5, draftId: DRAFT },
      true
    ],
    ['old one without a draft', { address: own, draftId: null }, true]
  ];
  for (const [what, recipe, answer] of cases) {
    it(`${what}: ${answer}`, () => expect(isRecipeEdit(recipe, ME)).toBe(answer));
  }
});

it('is dated after everything it replaces', () => {
  expect(newestDate(undefined)).toBe(0);
  expect(newestDate({ version, deletedAt: 300, sent: [{ id: 's', at: 200 }] })).toBe(300);
  expect(newestDate({ version, sent: [{ id: 's', at: 400 }] })).toBe(400);
});

it('remembers each try once, and only the last twenty', () => {
  let basis = withSent({ version }, { id: 's0', at: 0 });
  basis = withSent(basis, { id: 's0', at: 0 });
  expect(basis).toEqual({ version, sent: [{ id: 's0', at: 0 }] });
  for (let i = 1; i <= 25; i++) basis = withSent(basis, { id: `s${i}`, at: i });
  expect(basis.sent).toHaveLength(20);
  expect(basis.sent!.at(-1)).toEqual({ id: 's25', at: 25 });
});

it('reads only what makes sense from a relay', () => {
  for (const bad of [null, 'x', [], {}, { isNew: 1, version: { id: 3, at: 1 }, deletedAt: 'x' }]) {
    expect(parseRecipeBasis(bad)).toBeUndefined();
  }
  expect(
    parseRecipeBasis({ version, deletedAt: 7, sent: [version, { id: 'x' }], more: 1 })
  ).toEqual({
    version,
    deletedAt: 7,
    sent: [version]
  });
});
