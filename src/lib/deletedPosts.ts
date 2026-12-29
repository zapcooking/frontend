/**
 * Posts left out on this device: ones deleted here, once a relay had confirmed
 * it, recipe comments their own authors deleted elsewhere, and ones reported to
 * us as illegal, once that report was saved. Also what
 * the site hides for everyone, once it has gone by ($lib/blockedAccounts). Relays
 * keep returning them, so every place that lists posts leaves out
 * `hiddenPosts`, after a reload too.
 *
 * Not kept per account: a post is gone for whoever uses this browser next.
 */
import { derived, readonly, writable, type Readable } from 'svelte/store';
import { browser } from '$app/environment';
import { blockedEventIds, isBlockedEvent, type BlockableEvent } from './blockedAccounts';

const MAX_KEPT = 2000;

function keptIds(key: string): [Readable<ReadonlySet<string>>, (id: string) => void] {
  function saved(): string[] {
    if (!browser) return [];
    try {
      const ids = JSON.parse(localStorage.getItem(key) ?? '[]');
      return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [];
    } catch {
      return [];
    }
  }

  const store = writable<ReadonlySet<string>>(new Set(saved()));

  function add(id: string): void {
    // Another tab may have added some.
    store.update((ids) => {
      const next = [...new Set([...saved(), ...ids, id])];
      try {
        localStorage.setItem(key, JSON.stringify(next.slice(-MAX_KEPT)));
      } catch {
        // Private mode or no space: hidden until the page is reloaded.
      }
      return new Set(next);
    });
  }

  if (browser && typeof window !== 'undefined') {
    window.addEventListener('storage', (e) => {
      if (e.key === key) store.update((ids) => new Set([...saved(), ...ids]));
    });
  }
  return [readonly(store), add];
}

export const [deletedPosts, markPostDeleted] = keptIds('zc_deleted_posts');
/** By other people, so on a list of its own: theirs can't push out what was deleted here. */
export const [deletedComments, markCommentDeleted] = keptIds('zc_deleted_comments');
export const [reportedPosts, markPostReported] = keptIds('zc_reported_posts');

export const hiddenPosts: Readable<ReadonlySet<string>> = derived(
  [deletedPosts, deletedComments, reportedPosts, blockedEventIds],
  ([deleted, comments, reported, blocked]) =>
    new Set([...deleted, ...comments, ...reported, ...blocked])
);

/**
 * For a list on screen: `withoutHidden(events, $hiddenPosts)`. A list that keeps
 * its events has to ask again when `$hiddenPosts` changes, because what is hidden
 * can arrive after them. Copies saved in the browser are judged too.
 */
export const withoutHidden = <T extends BlockableEvent>(
  events: readonly T[],
  hidden: ReadonlySet<string>
): T[] => events.filter((e) => !(e.id && hidden.has(e.id)) && !isBlockedEvent(e));
