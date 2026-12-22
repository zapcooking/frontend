/**
 * Stands in for `$app/environment`, which only SvelteKit provides. Tests in
 * jsdom need a file to exist here even when they mock it.
 */
export const browser = typeof window !== 'undefined';
export const building = false;
export const dev = false;
export const version = 'test';
