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
  /** Pages are open to this account. */
  allowed: boolean;
  /** Whether it's a member, who can make and change a page. */
  editing: 'yes' | 'no' | 'unknown';
  name: string | null;
  nameKnown: boolean;
}

/** Longer than our server waits for Pantry. Without a limit, a page couldn't be turned off. */
const EDITOR_TIMEOUT_MS = 8000;

const editors = new Map<string, Promise<KitchenEditor | null>>();

/**
 * Whether this account can have a page. Null when that couldn't be checked; ask again later.
 * `fresh` asks again: a membership can start or end during a visit.
 */
export function kitchenEditorOf(pubkey: string, fresh = false): Promise<KitchenEditor | null> {
  let editor = fresh ? undefined : editors.get(pubkey);
  if (!editor) {
    const asked: Promise<KitchenEditor | null> = fetch(`/api/kitchen-page/${pubkey}/editor`, {
      signal: AbortSignal.timeout(EDITOR_TIMEOUT_MS)
    })
      .then(async (r) => {
        if (!r.ok) throw new Error(String(r.status));
        const found = (await r.json()) as KitchenEditor;
        if (found.allowed && !found.nameKnown && editors.get(pubkey) === asked)
          editors.delete(pubkey);
        return found;
      })
      .catch(() => {
        if (editors.get(pubkey) === asked) editors.delete(pubkey);
        return null;
      });
    editors.set(pubkey, asked);
    editor = asked;
  }
  return editor;
}
