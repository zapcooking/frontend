import { writable } from 'svelte/store';

/** Set by the root layout from KITCHEN_PAGES_ENABLED. Off by default. */
export const kitchenPagesFlag = writable(false);

const paths = new Map<string, Promise<string | null>>();

/** A cook's public page, or null when they don't have one. Asked once per cook per visit. */
export function kitchenPathOf(pubkey: string): Promise<string | null> {
  let path = paths.get(pubkey);
  if (!path) {
    path = fetch(`/api/kitchen-page/${pubkey}`)
      .then(async (r) => {
        if (!r.ok) throw new Error(String(r.status));
        const found = (await r.json())?.path;
        return typeof found === 'string' && found.startsWith('/kitchen/') ? found : null;
      })
      .catch(() => {
        paths.delete(pubkey);
        return null;
      });
    paths.set(pubkey, path);
  }
  return path;
}
