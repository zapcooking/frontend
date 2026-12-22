/**
 * Posts deleted on this device, once a relay had confirmed it. Relays can keep
 * returning a deleted post, so every place that lists posts leaves these out,
 * after a reload too.
 *
 * Not kept per account: a post is gone for whoever uses this browser next.
 */
import { readonly, writable } from 'svelte/store';
import { browser } from '$app/environment';

const KEY = 'zc_deleted_posts';
const MAX_KEPT = 2000;

function saved(): string[] {
  if (!browser) return [];
  try {
    const ids = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

const store = writable<ReadonlySet<string>>(new Set(saved()));
export const deletedPosts = readonly(store);

export function markPostDeleted(id: string): void {
  // Another tab may have added some.
  store.update((ids) => {
    const next = [...new Set([...saved(), ...ids, id])];
    try {
      localStorage.setItem(KEY, JSON.stringify(next.slice(-MAX_KEPT)));
    } catch {
      // Private mode or no space: hidden until the page is reloaded.
    }
    return new Set(next);
  });
}

if (browser) {
  window.addEventListener('storage', (e) => {
    if (e.key === KEY) store.update((ids) => new Set([...saved(), ...ids]));
  });
}
