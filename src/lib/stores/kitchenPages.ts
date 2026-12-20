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

/** After a cook saves their own page, so their links change without a reload. */
export function setKitchenPath(pubkey: string, path: string | null): void {
  paths.set(pubkey, Promise.resolve(path));
}

export interface KitchenEditor {
  allowed: boolean;
  name: string | null;
  nameKnown: boolean;
}

const editors = new Map<string, Promise<KitchenEditor | null>>();

/** Whether this account can have a page. Null when that couldn't be checked; ask again later. */
export function kitchenEditorOf(pubkey: string): Promise<KitchenEditor | null> {
  let editor = editors.get(pubkey);
  if (!editor) {
    const asked = fetch(`/api/kitchen-page/${pubkey}/editor`)
      .then(async (r) => {
        if (!r.ok) throw new Error(String(r.status));
        const found = (await r.json()) as KitchenEditor;
        if (found.allowed && !found.nameKnown) editors.delete(pubkey);
        return found;
      })
      .catch(() => {
        editors.delete(pubkey);
        return null;
      });
    editors.set(pubkey, asked);
    editor = asked;
  }
  return editor;
}
