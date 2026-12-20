import { expect, it } from 'vitest';
import { canTryAgain, deleteStoppedText } from './deleteStopped';

const lists = (newer: string[], locked: string[]) => ({ why: 'lists' as const, newer, locked });

it('newer: look at it first, so no Try again', () => {
  expect(deleteStoppedText(lists(['Party'], []))).toBe(
    'Nothing was deleted. “Party” was changed somewhere else. Check the latest version before you delete it.'
  );
  expect(deleteStoppedText(lists(['Party', 'Weekly shop'], []))).toBe(
    'Nothing was deleted. “Party” and “Weekly shop” were changed somewhere else. Check the latest versions before you delete them.'
  );
  expect(canTryAgain(lists(['Party'], []))).toBe(false);
});

it('locked: Try again', () => {
  expect(deleteStoppedText(lists([], ['Party']))).toBe(
    "Nothing was deleted. “Party” has a newer version that couldn't be unlocked. Check your signer and try again."
  );
  expect(deleteStoppedText(lists([], ['Party', 'Weekly shop', 'A', 'B']))).toBe(
    "Nothing was deleted. “Party”, “Weekly shop” and 2 more have newer versions that couldn't be unlocked. Check your signer and try again."
  );
  expect(canTryAgain(lists([], ['Party']))).toBe(true);
});

it('both: one sentence each, and no Try again', () => {
  const both = lists(['Party'], ['Weekly shop']);
  expect(deleteStoppedText(both)).toBe(
    "Nothing was deleted. “Party” was changed somewhere else. “Weekly shop” has a newer version that couldn't be unlocked. Check your signer and the latest versions before you delete them."
  );
  expect(canTryAgain(both)).toBe(false);
});

it('not about one list: Try again', () => {
  for (const why of ['unchecked', 'refused', 'unconfirmed'] as const) {
    expect(deleteStoppedText({ why })).toMatch(/Check your (connection|signer) and try again\.$/);
    expect(canTryAgain({ why })).toBe(true);
  }
});
