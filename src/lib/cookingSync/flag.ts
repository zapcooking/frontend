import { writable } from 'svelte/store';

/**
 * Set by the root layout from PUBLIC_COOKING_SYNC_ENABLED, and only with the
 * cooking preferences flag. Off by default. Off: nothing is read or sent, and
 * nothing about sync is shown.
 */
export const cookingSyncFlag = writable(false);

/** This device syncs this account now: "only on this device" would be wrong. */
export const cookingSyncOn = writable(false);

/** Sync is on here, and the last try didn't work. */
export const cookingSyncProblem = writable(false);
