/** Taste Test's words. New ones need Growth's review and Seth's yes before it's switched on. */
import { CHEFFY_TRIAL_LIMIT } from '$lib/cheffyTrial';

const plainList = (names: readonly string[], joined = 'and'): string =>
  names.length < 2
    ? (names[0] ?? '')
    : `${names.slice(0, -1).join(', ')} ${joined} ${names[names.length - 1]}`;

export const messagesLeft = (left: number): string =>
  `${left} of ${CHEFFY_TRIAL_LIMIT} free messages left.`;

export const FIND = {
  button: 'Find a recipe',
  looking: 'Looking through our cooks’ recipes…',
  unchecked: 'This search doesn’t check for allergies or diets. Please read the ingredients.',
  noneStart: 'I couldn’t find a recipe that fits. Try the',
  noneLink: 'Recipes page',
  none: 'I couldn’t find a recipe that fits. Try the Recipes page.',
  failed: 'Recipes couldn’t be loaded. Check your connection and try again.',
  again: 'Try again'
} as const;

export const foodsText = (foods: readonly string[]): string => `Has ${plainList(foods)}.`;
export const noFoodsText = (foods: readonly string[]): string =>
  `I couldn’t find a recipe with ${plainList(foods, 'or')}. Here are some others.`;
export const foundText = (titles: readonly string[]): string =>
  `Found ${titles.length === 1 ? '1 recipe' : `${titles.length} recipes`}: ${plainList(titles)}.`;

export const USED = {
  text: 'You’ve used your free messages. You can still find a recipe and make a grocery list.',
  ask: 'What do you want to cook?'
} as const;

export const ADD_TO_GROCERIES = 'Add to groceries';

export const LIST = {
  saving: 'Saving your list…',
  saved: 'Your list is saved.',
  open: 'Open list'
} as const;

export const OFFER = {
  text: 'Dinner’s sorted. With Cook+, Cheffy can help with the next one too, and Sous Chef saves any recipe you find.',
  see: 'See Cook+',
  notNow: 'Not now'
} as const;
