import { writable } from 'svelte/store';

/** Set once by the root layout: on only when PUBLIC_DINNER_CHANGES_ENABLED is exactly 'true'. */
export const dinnerChangesFlag = writable(false);
