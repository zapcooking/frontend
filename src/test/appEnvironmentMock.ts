/**
 * Test stand-in for SvelteKit's `$app/environment` virtual module so jsdom
 * tests can import client modules without a live `vite dev` `.svelte-kit/dev`
 * directory. Tests can still override this with `vi.mock('$app/environment')`.
 */
export const browser = typeof window !== 'undefined';
export const dev = false;
export const building = false;
export const version = 'test';
