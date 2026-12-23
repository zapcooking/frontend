import { readable } from 'svelte/store';

/** Stands in for SvelteKit's `$app/stores`, which only exists inside the running app. */
export const page = readable({ url: new URL('https://zap.cooking/') });
