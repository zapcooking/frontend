import { writable } from 'svelte/store';

/**
 * The muted pubkeys, set by $lib/muteListStore. On its own so that code which
 * must not load the account and relay modules can read them.
 */
export const mutedAuthors = writable<ReadonlySet<string>>(new Set());
