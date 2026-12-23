import { describe, expect, it } from 'vitest';
import type { GroceryItem, GroceryList } from '$lib/services/groceryService';
import { baseFor, combineLists, onlyChangesSince, sentList, type SentList } from './combine';

const address = (name: string) => `30023:p:${name}`;
const share = (recipe: string, quantity: string, meal = 'mon:dinner') => ({
  recipeId: address(recipe),
  occurrenceId: meal,
  quantity
});
type Share = ReturnType<typeof share>;

/** Typed in by the cook. */
const typed = (id: string, more: Partial<GroceryItem> = {}): GroceryItem => ({
  id,
  name: id,
  quantity: '1',
  category: 'other',
  checked: false,
  addedAt: 1,
  origin: 'manual',
  ...more
});
/** Added up from recipes. */
const fromRecipes = (id: string, shares: Share[], more: Partial<GroceryItem> = {}): GroceryItem =>
  typed(id, {
    name: 'Onions',
    normalizedName: 'onion',
    quantity: String(shares.reduce((sum, s) => sum + Number(s.quantity), 0)),
    origin: 'recipe',
    recipeId: shares[0].recipeId,
    sources: shares,
    ...more
  });
const list = (items: GroceryItem[], more: Partial<GroceryList> = {}): GroceryList => ({
  id: 'l',
  title: 'Party',
  items,
  recipeLinks: [],
  createdAt: 1,
  updatedAt: 1,
  ...more
});

/** Combines, and checks that doing it again changes nothing. */
function combine(base: GroceryList, mine: GroceryList, newer: GroceryList) {
  const result = combineLists(base, mine, newer);
  expect(combineLists(newer, result.list, newer).list).toEqual(result.list);
  expect(combineLists(base, result.list, result.list).changed).toBe(false);
  return result;
}
const short = ({ items }: GroceryList) =>
  items.map((i) => `${i.name} ${i.quantity}${i.unit ? ` ${i.unit}` : ''}${i.checked ? ' ✓' : ''}`);
const keptNames = (kept: GroceryItem[]) => kept.map((i) => i.name);

describe('each side’s changes', () => {
  it('adds, edits and removals from both are kept', () => {
    const base = list([typed('Milk'), typed('Eggs'), typed('Tea'), typed('Jam')]);
    const mine = list([
      typed('Milk', { quantity: '2' }),
      typed('Eggs'),
      typed('Tea'),
      typed('Rice')
    ]);
    const newer = list([
      typed('Milk'),
      typed('Eggs', { checked: true }),
      typed('Jam'),
      typed('Oil')
    ]);
    const { list: both, changed, kept } = combine(base, mine, newer);
    expect(short(both)).toEqual(['Milk 2', 'Eggs 1 ✓', 'Oil 1', 'Rice 1']);
    expect([changed, kept]).toEqual([true, []]);
  });

  it('nothing to save when the newer version already has it all', () => {
    const base = list([typed('Milk')]);
    const newer = list([typed('Milk', { checked: true }), typed('Oil')], { updatedAt: 9 });
    const result = combine(base, list([typed('Milk', { checked: true })]), newer);
    expect(result.changed).toBe(false);
    expect(result.list).toBe(newer);
  });

  it('only the fields the cook changed win', () => {
    const base = list([typed('a', { name: 'Milk' })]);
    const mine = list([typed('a', { name: 'Oat milk', category: 'dairy' as never })]);
    const newer = list([{ ...typed('a', { name: 'Milk 2%', quantity: '3' }), future: 1 } as never]);
    expect(combine(base, mine, newer).list.items).toEqual([
      { ...typed('a', { name: 'Oat milk', quantity: '3', category: 'dairy' as never }), future: 1 }
    ]);
  });

  it('a typed amount replaces the recipes behind an item, as it does on one device', () => {
    const base = list([fromRecipes('o', [share('a', '1')])]);
    const mine = list([typed('o', { name: 'Onions', quantity: '5', recipeId: address('a') })]);
    const newer = list([fromRecipes('o', [share('a', '1')], { category: 'produce' })]);
    const [item] = combine(base, mine, newer).list.items;
    expect(item).toMatchObject({ quantity: '5', origin: 'manual', category: 'produce' });
    for (const key of ['sources', 'unit', 'normalizedName']) expect(item).not.toHaveProperty(key);
  });

  it('a recipe changed here, on an item changed there', () => {
    const base = list([
      typed('a', { recipeId: address('a') }),
      fromRecipes('o', [share('a', '1')])
    ]);
    const link = { recipeId: address('b') };
    const mine = list([typed('a', link), fromRecipes('o', [share('a', '1')], link)]);
    const newer = list(base.items.map((i) => ({ ...i, category: 'produce' as const })));
    expect(combine(base, mine, newer).list.items).toEqual(
      newer.items.map((i) => ({ ...i, ...link }))
    );
  });

  it('the same thing typed in on both devices stays as two rows', () => {
    const mine = list([typed('m', { name: 'Eggs' })]);
    const newer = list([typed('n', { name: 'Eggs' })]);
    expect(short(combine(list([]), mine, newer).list)).toEqual(['Eggs 1', 'Eggs 1']);
  });

  it('title, notes, links, week, overrides and unknown fields', () => {
    const base = list([], { recipeLinks: ['30023:p:a', '30023:p:b'], pantryOverrides: ['rice'] });
    const mine = list([], {
      title: 'Big party',
      recipeLinks: ['30023:p:b', '30023:p:mine'],
      pantryOverrides: ['salt']
    });
    const newer = list([], {
      title: 'Other',
      notes: 'theirs',
      sourceWeekId: '2026-W51',
      recipeLinks: ['30023:p:a', '30023:p:b', '30023:p:theirs'],
      pantryOverrides: ['rice', 'oil'],
      ...{ future: true }
    });
    expect(combine(base, mine, newer).list).toMatchObject({
      title: 'Big party',
      notes: 'theirs',
      sourceWeekId: '2026-W51',
      recipeLinks: ['30023:p:b', '30023:p:theirs', '30023:p:mine'],
      pantryOverrides: ['oil', 'salt'],
      future: true
    });
  });

  it('a link stays while an item still uses it', () => {
    const a = fromRecipes('o', [share('a', '1')]);
    const base = list([a], { recipeLinks: [address('a')] });
    const newer = list([fromRecipes('o', [share('a', '1'), share('b', '1')])], {
      recipeLinks: [address('a'), address('b')]
    });
    expect(combine(base, list([]), newer).list.recipeLinks).toEqual([address('a'), address('b')]);
  });

  it('“I have this” tapped here, and the amount changed there', () => {
    const base = list([typed('Rice', { pantryOverride: true })]);
    const newer = list([typed('Rice', { pantryOverride: true, quantity: '2' })]);
    expect(combine(base, list([typed('Rice')]), newer).list.items).toEqual([
      typed('Rice', { quantity: '2' })
    ]);
  });

  it('the cook’s own order is kept, around what was added there', () => {
    const [a, b, c] = ['a', 'b', 'c'].map((id) => typed(id));
    const newer = list([a, typed('new'), b, c]);
    const names = (l: GroceryList) => l.items.map((i) => i.id).join();
    expect(names(combine(list([a, b, c]), list([c, a, b]), newer).list)).toBe('c,new,a,b');
    expect(names(combine(list([a, b, c]), list([a, b, c]), newer).list)).toBe('a,new,b,c');
  });
});

describe('ticks', () => {
  const base = list([typed('a')]);
  const mineWith = (more: Partial<GroceryItem>) => list([typed('a', more)]);
  const tick = (
    was: Partial<GroceryItem>,
    mine: Partial<GroceryItem>,
    theirs: Partial<GroceryItem>
  ) => combine(mineWith(was), mineWith(mine), mineWith(theirs)).list.items[0];

  it('ticked here, nothing else changed there', () => {
    const newer = list([typed('a', { category: 'produce' }), typed('b')]);
    expect(combine(base, mineWith({ checked: true }), newer).list.items[0].checked).toBe(true);
  });
  it('ticked here, amount changed there: dropped', () => {
    expect(tick({}, { checked: true }, { quantity: '3' })).toMatchObject({
      quantity: '3',
      checked: false
    });
  });
  it('the unit on its own changes nothing: the amount text already has it', () => {
    expect(tick({ unit: 'lb' }, { unit: 'lb', checked: true }, { unit: 'kg' }).checked).toBe(true);
  });
  it('renamed on one device, ticked on the other: renamed and ticked', () => {
    // A rename drops `unit` (docs/grocery-contract.md, rule 5).
    const was = { name: 'Flour', quantity: '3 cups', unit: 'cups' };
    const renamed = { name: 'Rye flour', quantity: '3 cups' };
    const ticked = { ...was, checked: true };
    for (const item of [tick(was, renamed, ticked), tick(was, ticked, renamed)]) {
      expect(item).toMatchObject({ ...renamed, checked: true });
    }
  });
  it('ticked there, amount changed here: dropped', () => {
    expect(tick({}, { quantity: '3' }, { checked: true })).toMatchObject({
      quantity: '3',
      checked: false
    });
  });
  it('ticked there at the new amount: kept, whether or not it was ticked here', () => {
    expect(tick({}, { checked: true }, { quantity: '3', checked: true }).checked).toBe(true);
    expect(tick({}, { category: 'produce' }, { quantity: '3', checked: true }).checked).toBe(true);
  });
  it('ticked here at an amount changed here: kept', () => {
    expect(tick({}, { quantity: '3', checked: true }, { category: 'produce' }).checked).toBe(true);
  });
  it('ticked before, and only the amount changed, on either device: kept', () => {
    const was = { checked: true };
    expect(tick(was, { quantity: '3', checked: true }, was).checked).toBe(true);
    expect(tick(was, was, { quantity: '3', checked: true }).checked).toBe(true);
  });
  it('taken off on either device: stays off', () => {
    const was = { checked: true };
    expect(tick(was, {}, was).checked).toBe(false);
    expect(tick(was, was, {}).checked).toBe(false);
  });
  it('a recipe added there raises the amount: dropped', () => {
    const [was, more] = [[share('a', '1')], [share('a', '1'), share('b', '2')]];
    const result = combine(
      list([fromRecipes('o', was)]),
      list([fromRecipes('o', was, { checked: true })]),
      list([fromRecipes('o', more)])
    );
    expect(short(result.list)).toEqual(['Onions 3']);
  });
  it('a recipe added on both raises it past either tick: dropped', () => {
    const [a, b, c] = [share('a', '1'), share('b', '1'), share('c', '1')];
    const result = combine(
      list([fromRecipes('o', [a])]),
      list([fromRecipes('o', [a, b], { checked: true })]),
      list([fromRecipes('o', [a, c], { checked: true })])
    );
    expect(short(result.list)).toEqual(['Onions 3']);
  });
});

describe('recipes', () => {
  const [a, b, c] = [share('a', '1'), share('b', '2'), share('c', '4')];

  it('different recipes added to one item add up', () => {
    const { list: both } = combine(
      list([fromRecipes('o', [a])]),
      list([fromRecipes('o', [a, b])]),
      list([fromRecipes('o', [a, c])])
    );
    expect(short(both)).toEqual(['Onions 7']);
    expect(both.items[0].sources).toHaveLength(3);
  });

  it('one taken off here and one added there', () => {
    const { list: both } = combine(
      list([fromRecipes('o', [a, b])]),
      list([fromRecipes('o', [b])]),
      list([fromRecipes('o', [a, b, c])])
    );
    expect(short(both)).toEqual(['Onions 6']);
  });

  it('each device took off a different one, so nothing is left', () => {
    const { list: both } = combine(
      list([fromRecipes('o', [a, b])]),
      list([fromRecipes('o', [a])]),
      list([fromRecipes('o', [b])])
    );
    expect(both.items).toEqual([]);
  });

  it('new rows: the same meal counts once, others add up', () => {
    const { list: both } = combine(
      list([]),
      list([fromRecipes('mine', [a, b])]),
      list([fromRecipes('theirs', [a, c])])
    );
    expect(short(both)).toEqual(['Onions 7']);
    expect(both.items[0].id).toBe('theirs');
  });

  it('the same meal with other servings: the amount from here', () => {
    const { list: both } = combine(
      list([]),
      list([fromRecipes('mine', [share('a', '6')])]),
      list([fromRecipes('theirs', [a])])
    );
    expect(short(both)).toEqual(['Onions 6']);
  });

  it('the same meal, exactly: nothing to save', () => {
    const result = combine(
      list([]),
      list([fromRecipes('mine', [a])]),
      list([fromRecipes('theirs', [a])])
    );
    expect(result.changed).toBe(false);
  });

  it('added here to an item whose amount was typed in there: its own row', () => {
    const newer = list([typed('o', { name: 'Onions', quantity: '9' })]);
    const { list: both } = combine(
      list([fromRecipes('o', [a])]),
      list([fromRecipes('o', [a, b], { checked: true })]),
      newer
    );
    expect(short(both)).toEqual(['Onions 9', 'Onions 2']);
    expect(new Set(both.items.map((i) => i.id)).size).toBe(2);
  });

  it('something to buy there is not also listed as already in the kitchen', () => {
    const covered = { name: 'Onions', normalizedName: 'onion', quantity: '1', sources: [a] };
    const newer = list([fromRecipes('o', [a])]);
    expect(combine(list([]), list([], { pantryCovered: [covered] }), newer).changed).toBe(false);
  });

  it('listed there as both to buy and in the kitchen: left that way', () => {
    const covered = { name: 'Onions', normalizedName: 'onion', quantity: '1', sources: [b] };
    const base = list([fromRecipes('o', [a])], { pantryCovered: [covered] });
    const mine = list([fromRecipes('o', [a]), typed('Tea')], { pantryCovered: [covered] });
    expect(combine(base, mine, base).list.pantryCovered).toEqual([covered]);
  });

  it('what is already in the kitchen: added, changed and removed on both', () => {
    const row = (name: string, sources: Share[]) => ({
      name,
      normalizedName: name.toLowerCase(),
      quantity: String(sources.reduce((sum, s) => sum + Number(s.quantity), 0)),
      sources
    });
    const { list: both } = combine(
      list([], { pantryCovered: [row('Salt', [a]), row('Oil', [a])] }),
      list([], { pantryCovered: [row('Salt', [a, b]), row('Rice', [a])] }),
      list([], { pantryCovered: [row('Salt', [a, c]), row('Oil', [a]), row('Tea', [a])] })
    );
    expect(both.pantryCovered?.map((i) => `${i.name} ${i.quantity}`)).toEqual([
      'Salt 7',
      'Tea 1',
      'Rice 1'
    ]);
  });

  it('counts the totals again', () => {
    const stats = { totalIngredients: 1, pantryCoveredCount: 0, addedCount: 1 };
    const base = list([fromRecipes('o', [a])], { stats });
    const mine = list([fromRecipes('o', [a]), fromRecipes('p', [b], { normalizedName: 'pea' })], {
      stats
    });
    const newer = list([fromRecipes('o', [a]), fromRecipes('q', [c], { normalizedName: 'kale' })], {
      stats
    });
    expect(combine(base, mine, newer).list.stats).toEqual({
      totalIngredients: 3,
      pantryCoveredCount: 0,
      addedCount: 3
    });
  });
});

describe('removed on one device, changed on the other', () => {
  const a = share('a', '1');
  const b = share('b', '2');
  const gone = list([]);

  for (const [what, more] of Object.entries({
    name: { name: 'Rye' },
    amount: { quantity: '2' },
    recipe: { recipeId: address('a') }
  })) {
    it(`${what} changed there: kept, and named`, () => {
      const result = combine(list([typed('Rice')]), gone, list([typed('Rice', more)]));
      expect(result.list.items).toHaveLength(1);
      expect(keptNames(result.kept)).toEqual([result.list.items[0].name]);
    });
    it(`${what} changed here: comes back`, () => {
      const result = combine(list([typed('Rice')]), list([typed('Rice', more)]), gone);
      expect(result.list.items).toEqual([typed('Rice', more)]);
      expect(result.kept).toEqual([]);
    });
  }

  it('only the recipe of an added-up item changed: kept, and comes back', () => {
    const [was, now] = ['a', 'b'].map((r) =>
      list([fromRecipes('o', [a], { recipeId: address(r) })])
    );
    const there = combine(was, gone, now);
    expect([there.list.items, keptNames(there.kept)]).toEqual([now.items, ['Onions']]);
    expect(combine(was, now, gone).list.items).toEqual(now.items);
  });

  it('a recipe taken off here, which changes its link too: stays gone', () => {
    const result = combine(list([fromRecipes('o', [a, b])]), list([fromRecipes('o', [b])]), gone);
    expect(result.list.items).toEqual([]);
  });

  it('a tick, a category, a unit or a date alone is not a change', () => {
    for (const more of [
      { checked: true },
      { category: 'produce' as const },
      { unit: 'kg' },
      { addedAt: 99 }
    ]) {
      const [was, now] = [list([typed('Rice')]), list([typed('Rice', more)])];
      expect(combine(was, gone, now)).toMatchObject({ list: { items: [] }, kept: [] });
      expect(combine(was, now, gone).list.items).toEqual([]);
    }
  });

  it('a recipe added there: all of it is kept', () => {
    const result = combine(list([fromRecipes('o', [a])]), gone, list([fromRecipes('o', [a, b])]));
    expect(short(result.list)).toEqual(['Onions 3']);
    expect(keptNames(result.kept)).toEqual(['Onions']);
  });

  it('a recipe added here: only its share comes back', () => {
    const result = combine(list([fromRecipes('o', [a])]), list([fromRecipes('o', [a, b])]), gone);
    expect(short(result.list)).toEqual(['Onions 2']);
  });
});

describe('what the newer version was built on', () => {
  const foods = (...names: string[]) => list(names.map((name) => typed(name)));
  const milk = foods('Milk');
  /** Saves sent one after the other, with `confirmed` the same throughout. */
  const send = (confirmed: GroceryList | undefined, ...saves: GroceryList[]) =>
    saves.reduce<SentList[]>(
      (sent, save, i) => [...sent, sentList({ id: `save${i + 1}`, list: save }, confirmed, sent)],
      []
    );
  const result = (
    newer: GroceryList,
    mine: GroceryList,
    confirmed: GroceryList | undefined,
    sent: SentList[],
    id = 'elsewhere'
  ) => short(combine(baseFor({ id, list: newer }, confirmed, sent), mine, newer).list);

  it('each save knows which items were first added in it', () => {
    const sent = send(milk, foods('Milk', 'Eggs'), foods('Milk', 'Eggs', 'Tea'), foods('Tea'));
    expect(sent.map((s) => s.added)).toEqual([['Eggs'], ['Tea'], []]);
    expect(send(undefined, milk)[0].added).toEqual(['Milk']);
  });

  it('a save that is the newer version itself, even one that added nothing', () => {
    const ticked = list([typed('Milk', { checked: true })]);
    const sent = send(milk, foods('Milk', 'Eggs'), ticked);
    expect(baseFor({ id: 'save2', list: ticked }, milk, sent)).toBe(ticked);
    expect(baseFor({ id: 'save1', list: sent[0].list }, milk, sent)).toBe(sent[0].list);
    // Milk was ticked in that save, and unticked here since.
    expect(result(ticked, milk, milk, sent, 'save2')).toEqual(['Milk 1']);
    // Also when everything it added is confirmed by now.
    const confirmed = foods('Milk', 'Eggs', 'Bread');
    expect(baseFor({ id: 'save1', list: sent[0].list }, confirmed, sent)).toBe(sent[0].list);
  });

  it('only what was there before: the confirmed version', () => {
    const sent = send(milk, foods('Milk', 'Eggs'));
    expect(baseFor({ id: 'elsewhere', list: foods('Milk', 'Oil') }, milk, sent)).toBe(milk);
  });

  it('an item from before a save, removed there and put back: not one that save added', () => {
    const sent = send(foods('Milk', 'Bread'), foods('Milk', 'Bread', 'Eggs'));
    // Bread was removed there, which was taken in here, and then it was put back.
    const there = foods('Milk', 'Bread');
    expect(result(there, foods('Milk', 'Eggs'), milk, sent)).toEqual([
      'Milk 1',
      'Bread 1',
      'Eggs 1'
    ]);
  });

  describe('two saves that looked like they failed', () => {
    const [eggs, tea] = [foods('Milk', 'Eggs'), foods('Milk', 'Eggs', 'Tea')];
    const bread = foods('Milk', 'Eggs', 'Bread');

    it('C21: built on the first: what the second added stays', () => {
      const all = ['Milk 1', 'Eggs 1', 'Bread 1', 'Tea 1'];
      expect(result(bread, tea, milk, send(milk, eggs, tea))).toEqual(all);
    });
    it('C22: built on the second, and one thing it added was removed: stays removed', () => {
      const both = foods('Milk', 'Eggs', 'Tea', 'Rice');
      const there = foods('Milk', 'Eggs', 'Rice');
      expect(result(there, both, milk, send(milk, eggs, both))).toEqual(short(there));
    });
    it('C23: the second was found here before its item was removed: stays removed', () => {
      const sent = send(milk, eggs, tea);
      expect(baseFor({ id: 'save2', list: tea }, milk, sent)).toBe(tea);
      expect(result(eggs, tea, tea, sent)).toEqual(['Milk 1', 'Eggs 1']);
    });
    it('C24: built on the first: a tick in the second stays', () => {
      const ticked = list([typed('Milk', { checked: true }), typed('Eggs')]);
      const all = ['Milk 1 ✓', 'Eggs 1', 'Bread 1'];
      expect(result(bread, ticked, milk, send(milk, eggs, ticked))).toEqual(all);
    });
    it('C25: and ten more after them, with only the last ten known', () => {
      const sent = send(milk, eggs, ...Array.from({ length: 11 }, () => tea));
      const all = ['Milk 1', 'Eggs 1', 'Bread 1', 'Tea 1'];
      expect(result(bread, tea, milk, sent)).toEqual(all);
      expect(result(bread, tea, milk, sent.slice(-10))).toEqual(all);
    });
  });

  describe('an earlier save that went through, and Bread added there since', () => {
    const sent = send(milk, foods('Milk', 'Eggs'));
    const confirmed = foods('Milk', 'Eggs', 'Bread');
    const ticked = (...more: string[]) =>
      list([typed('Milk', { checked: true }), ...more.map((name) => typed(name))]);
    const both = ['Milk 1 ✓', 'Eggs 1'];

    it('C26: Bread removed here, Milk ticked there', () => {
      const there = ticked('Eggs', 'Bread');
      expect(result(there, foods('Milk', 'Eggs'), confirmed, sent)).toEqual(both);
    });
    it('C27: Milk ticked here, Bread removed there', () => {
      const here = ticked('Eggs', 'Bread');
      expect(result(foods('Milk', 'Eggs'), here, confirmed, sent)).toEqual(both);
    });
  });

  it('nothing known: everything here counts as the cook’s', () => {
    const newer = list([typed('Oil')], { title: 'Other' });
    const mine = list([typed('Milk')]);
    const unknown = baseFor({ id: 'x', list: newer }, undefined, []);
    expect(combineLists(unknown, mine, newer).list).toMatchObject({
      title: 'Party',
      items: [typed('Oil'), typed('Milk')]
    });
  });
});

describe('onlyChangesSince: what was deleted in another tab is taken off again', () => {
  const base = list([typed('Milk'), typed('Rice'), fromRecipes('o', [share('Soup', '1')])], {
    recipeLinks: [address('Soup')]
  });

  it('nothing changed since: the list as relays have it', () => {
    const was = list(
      [
        typed('Rice', { quantity: '5' }),
        fromRecipes('o', [share('Soup', '1'), share('Stew', '2', 'tue:dinner')]),
        typed('Tea')
      ],
      { title: 'Feast', notes: 'busy', recipeLinks: [address('Soup'), address('Stew')] }
    );
    expect(onlyChangesSince(was, was, base)).toEqual({ list: base, changed: false });
    // Worked out again since, by a save that found something newer.
    const stats = { totalIngredients: 3, pantryCoveredCount: 0, addedCount: 3 };
    expect(onlyChangesSince(was, { ...was, stats }, base).changed).toBe(false);
  });

  it('keeps every change made since, and only those', () => {
    const was = list([
      typed('Milk', { checked: true }),
      typed('Rice', { quantity: '5' }),
      typed('Tea')
    ]);
    const mine = list([typed('Milk', { checked: true }), typed('Oil')], { notes: 'late' });
    const { list: left, changed } = onlyChangesSince(was, mine, base);
    // Rice was changed by what was deleted, and taken off since. The onions weren't touched since.
    expect(short(left)).toEqual(['Milk 1', 'Onions 1', 'Oil 1']);
    expect([left.notes, left.title, changed]).toEqual(['late', 'Party', true]);
  });

  it('only a removal since is a change', () => {
    const was = list([...base.items, typed('Tea')], { recipeLinks: base.recipeLinks });
    const mine = list(was.items.slice(1), { recipeLinks: base.recipeLinks });
    const { list: left, changed } = onlyChangesSince(was, mine, base);
    expect(short(left)).toEqual(['Rice 1', 'Onions 1']);
    expect(changed).toBe(true);
  });

  it('a list no relay has: only what was added since is left', () => {
    const was = list([typed('Tea')], { sourceWeekId: '2026-W51', notes: 'secret' });
    expect(onlyChangesSince(was, was, undefined).changed).toBe(false);
    const mine = { ...was, items: [typed('Tea'), typed('Oil')] };
    const { list: left, changed } = onlyChangesSince(was, mine, undefined);
    expect(short(left)).toEqual(['Oil 1']);
    expect([left.id, left.title, left.sourceWeekId, left.notes, changed]).toEqual([
      ...['l', 'Party', '2026-W51'],
      undefined,
      true
    ]);
  });
});
