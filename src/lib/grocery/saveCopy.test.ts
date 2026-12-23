import { expect, it } from 'vitest';
import { keptText, unsavedText } from './saveCopy';

it('names what was kept', () => {
  expect(keptText(['Onions'])).toBe(
    '“Onions” is still on this list, because it was changed somewhere else. You can remove it again.'
  );
  expect(keptText(['Onions', 'Rice'])).toBe(
    '“Onions” and “Rice” are still on this list, because they were changed somewhere else. You can remove them again.'
  );
});

it('names the lists with unsaved changes', () => {
  expect(unsavedText(['Party'])).toBe("“Party” has changes that aren't saved. Open it to see why.");
  expect(unsavedText(['Party', 'Weekly shop', 'a', 'b'])).toBe(
    "“Party”, “Weekly shop” and 2 more have changes that aren't saved. Open each one to see why."
  );
});
