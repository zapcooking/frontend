import { writable } from 'svelte/store';

/**
 * Whose counts are on screen ('' signed out), set by $lib/nostr. On its own, like
 * $lib/mutedAuthors, so that the counts don't load the account and relay modules.
 */
export const countsAccount = writable('');
