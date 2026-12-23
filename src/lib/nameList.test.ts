import { expect, it } from 'vitest';
import { nameList } from './nameList';

it('names up to two, then counts the rest', () => {
  expect(nameList(['Party'])).toBe('“Party”');
  expect(nameList(['Party', 'Weekly shop'])).toBe('“Party” and “Weekly shop”');
  expect(nameList(['Party', 'Weekly shop', 'A'])).toBe('“Party”, “Weekly shop” and 1 more');
  expect(nameList(['Party', 'Weekly shop', 'A', 'B'])).toBe('“Party”, “Weekly shop” and 2 more');
});
