import { expect, it } from 'vitest';
import { parseKeptWeek } from './keptWeek';
import { createEmptyMealPlan } from './schema';

const WEEK = '2026-W29';
const have = { at: 0, id: '' };

it('a kept week whose days have the wrong shape could not be opened', () => {
  const plan = createEmptyMealPlan(WEEK);
  const kept = { plan, base: null, have, sent: [], signed: null };
  expect(parseKeptWeek(WEEK, kept)?.plan.days).toEqual({});
  for (const days of [[{ slots: {} }], 'monday', 7]) {
    const odd = { ...plan, days };
    expect(parseKeptWeek(WEEK, { ...kept, plan: odd })).toBeNull();
    expect(parseKeptWeek(WEEK, { ...kept, base: odd })).toBeNull();
    expect(parseKeptWeek(WEEK, { ...kept, sent: [{ version: have, plan: odd }] })).toBeNull();
  }
});
