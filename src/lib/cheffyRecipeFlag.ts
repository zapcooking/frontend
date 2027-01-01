import { writable } from 'svelte/store';

/** Set once by the root layout from PUBLIC_ASK_CHEFFY_RECIPE_ENABLED. Off by default. */
export const askCheffyRecipeFlag = writable(false);
