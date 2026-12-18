import { writable } from 'svelte/store';

/** Set once by the root layout from PUBLIC_SOUS_CHEF_COOK_ENABLED. Off by default. */
export const sousChefCookFlag = writable(false);
