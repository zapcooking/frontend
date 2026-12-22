import { describe, it, expect, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: false }));
const { usualSwapFor, usualSwapNote } = await import('./usualSwap');

const MILK = { from: 'milk', to: 'oat milk' };
const swaps = [MILK, { from: 'egg', to: 'flax eggs' }, { from: 'all-purpose flour', to: 'spelt' }];
const found = (line: string) => usualSwapFor(line, swaps)?.from ?? null;

describe('the note beside an ingredient', () => {
  it('matches the whole name, however the amount and prep are written', () => {
    for (const line of [
      'milk',
      '1 cup milk',
      '1 1/2 cups Milk',
      '½ cup milk',
      '240ml milk',
      '1 cup of milk',
      '1 cup (240 ml) milk',
      '1 cup milk (optional)',
      '1 cup milk (about 240 g)',
      '1 cup milk (8 oz / 240ml)',
      '1 cup milk (warmed)',
      '1 cup milk (1 1/2 cups)',
      '1 cup milk (240 ml, warmed and sifted)',
      '1 cup milk (240 ml warmed)',
      'milk, 1 cup',
      '1 cup milk, warmed',
      '1 cup milk, at room temperature',
      '1 cup milk, plus more for brushing',
      '**1 cup** milk'
    ]) {
      expect(found(line), line).toBe('milk');
    }
    expect(found('3 large eggs, beaten')).toBe('egg');
    expect(found('2 cups all purpose flour, sifted')).toBe('all-purpose flour');
  });

  it('never matches part of a name, or a line that is not clear', () => {
    for (const line of [
      '1 can coconut milk',
      '1 cup oat milk',
      '1 cup milk chocolate chips',
      '2 cups buttermilk',
      '1 can milk, evaporated',
      '1 cup milk, coconut',
      '1 cup milk (coconut)',
      'Milk (1 cup coconut)',
      'milk (warm oat)',
      'milk (1 cup, coconut)',
      'milk (1 cup and coconut)',
      'milk ()',
      'milk, 1 cup coconut',
      '1 cup milk or cream',
      '2 cups flour',
      '1 eggplant',
      'salt to taste',
      ''
    ]) {
      expect(found(line), line).toBeNull();
    }
  });

  it('stays fast on a line written to be slow', () => {
    // Recipes come from other people. 18 numbers once took 3 seconds. The
    // short line is first so a slow check fails here instead of hanging on the rest.
    const slow = [
      `1 cup milk (${'1 '.repeat(18)}x)`,
      `1 cup milk (${'1 '.repeat(200)}x)`,
      `1 cup milk (${'1'.repeat(400)}x)`,
      `1 cup milk (${'1 cup '.repeat(100)}x)`,
      `1 cup milk (${'warm, '.repeat(100)}x)`,
      `1 cup milk, ${'1 '.repeat(200)}x`
    ];
    for (const line of slow) {
      const start = performance.now();
      expect(found(line)).toBeNull();
      expect(performance.now() - start).toBeLessThan(500);
    }
  });

  it('matches singular and plural', () => {
    expect(usualSwapFor('1 peach, sliced', [{ from: 'peaches', to: 'plums' }])?.to).toBe('plums');
    expect(usualSwapFor('6 cookies', [{ from: 'cookie', to: 'crackers' }])?.to).toBe('crackers');
  });

  it('says what the cook uses, and nothing without swaps', () => {
    expect(usualSwapNote(MILK)).toBe('You usually use oat milk.');
    expect(usualSwapFor('1 cup milk', [])).toBeNull();
  });
});
