import { expect, it } from 'vitest';
import {
  forgetText,
  saveButton,
  signOutButton,
  signOutText,
  type SignOutState
} from './signOutCopy';

const state = (
  step: SignOutState['step'],
  posts = 0,
  unopened = false,
  unsaved: SignOutState['unsaved'] = ['planner']
): SignOutState => ({
  step,
  posts,
  unopened,
  unsaved: step === 'ask' || step === 'failed' ? unsaved : []
});
const all = (s: SignOutState) => [signOutText(s), saveButton(s), signOutButton(s)];

it('only posts: the same question as before', () => {
  expect(all(state('posts', 2))).toEqual([
    'You have 2 unsent items. Signing out deletes them from this device.',
    null,
    'Sign out'
  ]);
});

it('meal changes, with and without posts', () => {
  expect(all(state('ask'))).toEqual([
    "Some changes to your meal plan aren't saved yet. Signing out now deletes them from this device.",
    'Save and sign out',
    'Delete and sign out'
  ]);
  expect(all(state('ask', 2))).toEqual([
    "You have 2 unsent items, and some changes to your meal plan aren't saved yet. Signing out now deletes all of these from this device.",
    'Save changes',
    'Delete and sign out'
  ]);
  expect(signOutText(state('ask', 1))).toMatch(/^You have 1 unsent item, and some/);
});

it('names only what is unsaved', () => {
  expect(signOutText(state('ask', 0, false, ['grocery']))).toBe(
    "Some changes to your grocery lists aren't saved yet. Signing out now deletes them from this device."
  );
  expect(signOutText(state('ask', 2, false, ['planner', 'grocery']))).toBe(
    "You have 2 unsent items, and some changes to your meal plan and grocery lists aren't saved yet. Signing out now deletes all of these from this device."
  );
  expect(signOutText(state('failed', 0, false, ['planner', 'grocery']))).toBe(
    "Some changes to your meal plan and grocery lists still aren't saved. Try again, or stay signed in and open My Kitchen to see why. Signing out now deletes them from this device."
  );
});

it('names one, two or three', () => {
  const text = (...unsaved: SignOutState['unsaved']) =>
    signOutText(state('ask', 0, false, unsaved));
  expect(text('pantry')).toBe(
    "Some changes to your pantry aren't saved yet. Signing out now deletes them from this device."
  );
  expect(text('grocery', 'pantry')).toContain("to your grocery lists and pantry aren't");
  expect(text('planner', 'grocery', 'pantry')).toContain(
    "to your meal plan, grocery lists and pantry aren't saved yet."
  );
});

it('says only "Save changes" when saving cannot end in signing out', () => {
  expect(saveButton(state('ask', 0, true))).toBe('Save changes');
});

it('saving, failed, saved and unopened', () => {
  expect(all(state('saving'))).toEqual([
    'Saving… Keep Zap Cooking open.',
    null,
    'Delete and sign out'
  ]);
  expect(all(state('failed'))).toEqual([
    "Some changes to your meal plan still aren't saved. Try again, or stay signed in and open My Kitchen to see why. Signing out now deletes them from this device.",
    'Try again',
    'Delete and sign out'
  ]);
  expect(signOutText(state('failed', 2))).toBe(
    "You have 2 unsent items, and some changes to your meal plan still aren't saved. Try again, or stay signed in and open My Kitchen to see why. Signing out now deletes all of these from this device."
  );
  expect(all(state('saved'))).toEqual(['Your changes are saved.', null, 'Sign out']);
  expect(signOutText(state('saved', 2))).toBe(
    'Your changes are saved. You have 2 unsent items. Signing out deletes them from this device.'
  );
  expect(all(state('unopened', 0, true))).toEqual([
    "Some unsaved changes on this device couldn't be opened. Signing out deletes them.",
    null,
    'Delete and sign out'
  ]);
});

it('forgetting a login: adds only what it would delete', () => {
  const unsaved =
    "Some changes to your meal plan aren't saved yet. Forgetting this login deletes them from this device. To save them, cancel and sign in first.";
  const unopened =
    "Some unsaved changes on this device couldn't be opened. Forgetting this login deletes them.";
  expect(forgetText({ unsaved: [], unopened: 0 })).toEqual([]);
  expect(forgetText({ unsaved: ['planner'], unopened: 0 })).toEqual([unsaved]);
  expect(forgetText({ unsaved: [], unopened: 2 })).toEqual([unopened]);
  expect(forgetText({ unsaved: ['planner'], unopened: 1 })).toEqual([unsaved, unopened]);
  expect(forgetText({ unsaved: ['planner', 'grocery'], unopened: 0 })).toEqual([
    "Some changes to your meal plan and grocery lists aren't saved yet. Forgetting this login deletes them from this device. To save them, cancel and sign in first."
  ]);
});

it('the wallet: nothing to decide during the check, then a clear warning', () => {
  expect(all(state('checking'))).toEqual([
    'Checking for a backup of your Spark wallet…',
    null,
    null
  ]);
  expect(all(state('wallet'))).toEqual([
    'Your Spark wallet may not be backed up. Signing out deletes its recovery phrase from this browser. Without a backup, the money in it is lost for good.',
    null,
    'Sign out anyway'
  ]);
});

it('forgetting a login with a Spark wallet says what opens it', () => {
  const wallet =
    'This browser also has a Spark wallet for this login. Only this login can open its recovery phrase. If you lose both the login and any backup of the wallet, the money in it is lost for good.';
  expect(forgetText({ unsaved: [], unopened: 0, wallet: true })).toEqual([wallet]);
  expect(forgetText({ unsaved: ['planner'], unopened: 0, wallet: true })).toHaveLength(2);
  expect(forgetText({ unsaved: [], unopened: 0, wallet: false })).toEqual([]);
});
