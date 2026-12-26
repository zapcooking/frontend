/**
 * Test stand-in for SvelteKit's `$app/navigation` virtual module so jsdom
 * tests can import client modules without a live `vite dev` `.svelte-kit/dev`
 * directory. Tests can still override this with `vi.mock('$app/navigation')`.
 */
export async function goto(): Promise<void> {}
export async function invalidate(): Promise<void> {}
export async function invalidateAll(): Promise<void> {}
export function beforeNavigate(): void {}
export function afterNavigate(): void {}
export function pushState(): void {}
export function replaceState(): void {}
