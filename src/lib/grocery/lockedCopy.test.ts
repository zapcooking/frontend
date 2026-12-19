import { describe, expect, it } from 'vitest';
import { lockedForWeekText, lockedText } from './lockedCopy';

describe('what the notices say', () => {
  it('on the grocery page', () => {
    expect(lockedText(1, 2)).toBe(
      "One of your grocery lists couldn't be unlocked, so it isn't shown. It hasn't been changed."
    );
    expect(lockedText(3, 2)).toBe(
      "3 of your grocery lists couldn't be unlocked, so they aren't shown. They haven't been changed."
    );
    expect(lockedText(1, 0)).toBe(
      "Your grocery list couldn't be unlocked, so it isn't shown. It hasn't been changed."
    );
    expect(lockedText(2, 0)).toBe(
      "Your grocery lists couldn't be unlocked, so they aren't shown. They haven't been changed."
    );
  });

  it('for a week, by its dates', () => {
    expect(lockedForWeekText(1, '2026-W52')).toBe(
      "One of your grocery lists couldn't be unlocked, and it may be the one for Dec 21–27."
    );
    expect(lockedForWeekText(3, '2026-W53')).toBe(
      "3 of your grocery lists couldn't be unlocked, and one may be for Dec 28–Jan 3."
    );
  });
});
