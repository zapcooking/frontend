/** The same cases as Android's `PlanCombineTest.kt`: the two apps must agree. */
import { describe, expect, it } from 'vitest';
import { combinePlans } from './combine';
import { conflictText } from './saveCopy';
import type { MealPlan } from './schema';

const text = (t: string, more: object = {}) => ({ type: 'text', text: t, ...more });
const recipe = (a: string, title: string) => ({ type: 'recipe', a, title });
const plan = (days: object = {}, more: object = {}, at = 1) =>
  ({
    schemaVersion: 1,
    week: '2026-W29',
    days,
    createdAt: at,
    updatedAt: at,
    ...more
  }) as unknown as MealPlan;
const dinner = (meal: object, more: object = {}) => ({ slots: { dinner: meal }, ...more });
const mon = (t: string) => ({ mon: dinner(text(t)) });
const cod = mon('Cod');
const soup = { tue: dinner(text('Soup')) };
const pizza = { thu: dinner(text('Pizza')) };

/** Neither side has to choose, and `expected` is what's left. */
function combines(base: MealPlan, mine: MealPlan, newer: MealPlan, expected: MealPlan) {
  const c = combinePlans(base, mine, newer);
  expect(c.conflicts).toEqual([]);
  expect(c.mine).toEqual(expected);
  expect(c.newer).toEqual(c.mine);
}

describe('combinePlans', () => {
  it('keeps changes to different days', () =>
    combines(
      plan(cod),
      plan({ ...cod, ...soup }),
      plan({ ...cod, ...pizza }),
      plan({ ...cod, ...pizza, ...soup })
    ));

  it('keeps changes to different meals on one day', () => {
    const day = (slots: object) => plan({ mon: { slots } });
    const [lunch, snack] = [{ lunch: text('Salad') }, { snack: text('Nuts') }];
    combines(day({}), day(lunch), day(snack), day({ ...lunch, ...snack }));
  });

  it('a first plan is all mine', () => combines(plan(), plan(cod), plan(), plan(cod)));

  it('a meal cleared on either side stays cleared', () => {
    const was = plan({ ...cod, ...soup });
    const mine = combinePlans(was, plan({ mon: {}, ...soup }), plan({ ...cod, ...soup, ...pizza }));
    expect(mine.mine.days.mon?.slots).toBeUndefined();
    expect(mine.mine.days.thu).toEqual(pizza.thu);
    expect([mine.mineChanged, mine.conflicts]).toEqual([true, []]);
    combines(was, plan({ ...cod, ...soup, ...pizza }), plan(soup), plan({ ...soup, ...pizza }));
  });

  it('asks when one side cleared it and the other changed it', () => {
    for (const [mine, newer] of [
      [plan(), plan(mon('Pie'))],
      [plan(mon('Pie')), plan()]
    ]) {
      const c = combinePlans(plan(cod), mine, newer);
      expect(c.conflicts).toEqual([{ day: 'mon', slot: 'dinner' }]);
      expect(c.mine.days.mon?.slots?.dinner).toEqual(mine.days.mon?.slots?.dinner);
      expect(c.newer.days.mon?.slots?.dinner).toEqual(newer.days.mon?.slots?.dinner);
    }
  });

  it('asks only about the meal both changed', () => {
    const c = combinePlans(
      plan(cod),
      plan({ ...mon('Pie'), ...soup }),
      plan({ ...mon('Curry'), ...pizza })
    );
    expect(c.conflicts).toEqual([{ day: 'mon', slot: 'dinner' }]);
    expect(c.mine).toEqual(plan({ ...mon('Pie'), ...pizza, ...soup }));
    expect(c.newer).toEqual(plan({ ...mon('Curry'), ...pizza, ...soup }));
    expect([c.mineChanged, c.newerChanged]).toEqual([true, true]);
  });

  it('the other version, with nothing else changed, leaves nothing to save', () => {
    const c = combinePlans(plan(cod), plan(mon('Pie')), plan(mon('Curry')));
    expect([c.mineChanged, c.newerChanged]).toEqual([true, false]);
  });

  it('the same change on both sides is no conflict', () => {
    const c = combinePlans(plan(), plan(mon('Pie ')), plan(mon('Pie')));
    expect([c.conflicts, c.mineChanged]).toEqual([[], false]);
    const order = combinePlans(
      plan(),
      plan({ mon: dinner({ type: 'text', text: 'Pie' }) }),
      plan({ mon: dinner({ text: 'Pie', type: 'text' }) })
    );
    expect([order.conflicts, order.mineChanged]).toEqual([[], false]);
  });

  it('a recipe is its address, not its title', () => {
    const at = (a: string, title: string) => plan({ mon: dinner(recipe(a, title)) });
    const conflicts = (a: MealPlan, b: MealPlan) => combinePlans(plan(), a, b).conflicts.length;
    expect(conflicts(at('30023:a:b', 'Pie'), at('30023:a:b', 'Best pie'))).toBe(0);
    expect(conflicts(at('30023:a:b', 'Pie'), at('30023:a:c', 'Pie'))).toBe(1);
  });

  it('combines notes like meals', () => {
    const base = plan({ mon: dinner(text('Cod'), { notes: 'a' }) }, { notes: 'w' });
    const c = combinePlans(
      base,
      plan(cod, { notes: 'mine' }),
      plan({ ...base.days, tue: { notes: 't' } }, { notes: 'w' })
    );
    expect(c.conflicts).toEqual([]);
    expect(c.mine).toEqual(plan({ ...cod, tue: { notes: 't' } }, { notes: 'mine' }));
  });

  it('lists conflicts in the order of the week, with the week notes last', () => {
    const all = (t: string) =>
      plan(
        { tue: { notes: t }, mon: { notes: t, slots: { dinner: text(t), lunch: text(t) } } },
        { notes: t }
      );
    const c = combinePlans(plan(), all('x'), all('y'));
    expect(c.conflicts).toEqual([
      { day: 'mon', slot: 'lunch' },
      { day: 'mon', slot: 'dinner' },
      { day: 'mon' },
      { day: 'tue' },
      {}
    ]);
    expect([c.mine, c.newer]).toEqual([all('x'), all('y')]);
  });

  it('fields it does not know follow whoever changed them', () => {
    const was = plan(
      { mon: dinner(text('Cod', { servings: 2 }), { mood: 'a' }) },
      { color: 'red', old: 1 }
    );
    const newer = plan(
      { mon: dinner(text('Cod', { servings: 4 }), { mood: 'b' }) },
      { color: 'blue', extra: [1] }
    );
    const mine = { ...was, days: { ...was.days, ...soup } } as MealPlan;
    const c = combinePlans(was, mine, newer);
    expect(c.conflicts).toEqual([]);
    expect(c.mine).toEqual({ ...newer, days: { ...newer.days, ...soup } });
    // Changed on both sides: nobody can be asked about it, so the newer one stays.
    const both = combinePlans(was, { ...was, color: 'green' } as MealPlan, newer);
    expect([both.conflicts, both.mine]).toEqual([[], newer]);
    const onlyMine = plan({ mon: dinner(text('Cod'), { mood: 'a' }) }, { color: 'red' });
    combines(plan(), onlyMine, plan(), onlyMine);
  });

  it('asks when the servings changed there and the meal here', () => {
    const at = (servings: number) => plan({ mon: dinner(text('Cod', { servings })) });
    expect(combinePlans(at(2), plan(mon('Soup')), at(4)).conflicts).toHaveLength(1);
  });

  it("my own unconfirmed save is not somebody else's change", () => {
    const sent = [plan({ ...cod, ...soup })];
    const newer = plan({ ...cod, ...soup, ...pizza });
    const stew = { tue: dinner(text('Stew')) };
    const changed = combinePlans(plan(cod), plan({ ...cod, ...stew }), newer, sent);
    expect(changed.conflicts).toEqual([]);
    expect(changed.mine.days.tue).toEqual(stew.tue);
    // Changed back since, which looks like no change at all.
    const back = combinePlans(plan(cod), plan(cod), newer, sent);
    expect(back.mine.days.tue?.slots).toBeUndefined();
    expect(back.mineChanged).toBe(true);
  });

  it('combining twice changes nothing more, and neither changes what it was given', () => {
    const given = [plan(cod), plan({ ...cod, ...soup }), plan({ ...cod, ...pizza })];
    const copy = structuredClone(given);
    const once = combinePlans(given[0], given[1], given[2]);
    const twice = combinePlans(given[0], given[1], once.mine);
    expect([twice.mine, twice.mineChanged]).toEqual([once.mine, false]);
    expect(given).toEqual(copy);
  });
});

it('names what both sides changed', () => {
  expect(conflictText([{ day: 'mon', slot: 'dinner' }])).toMatch(/^Monday dinner was changed/);
  expect(conflictText([{ day: 'mon' }])).toMatch(/^Monday notes were changed/);
  expect(conflictText([{}])).toMatch(/^Week notes were changed/);
  expect(conflictText([{ day: 'tue', slot: 'lunch' }, {}])).toContain(
    'somewhere else: Tuesday lunch, Week notes.'
  );
});
