import { writable } from 'svelte/store';

/** Whether the composer opens expanded (wide, on the theme's background). The last
 *  choice made with its expand button, kept on this device. */
const KEY = 'zapcooking_composer_expanded';

function read(): boolean {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false; // no storage here (server, private window)
  }
}

const store = writable(read());

export const composerExpanded = {
  subscribe: store.subscribe,
  set(expanded: boolean) {
    store.set(expanded);
    try {
      localStorage.setItem(KEY, expanded ? '1' : '0');
    } catch {
      /* it still holds until the page is reloaded */
    }
  }
};
