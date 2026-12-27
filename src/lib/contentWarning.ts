/**
 * Posts their author marked as sensitive (NIP-36, a `content-warning` tag).
 *
 * `SensitiveCover.svelte` covers the post itself until the reader taps Show.
 * Small previews have no room for a button, so they show SENSITIVE_LABEL
 * instead of the post's words and no picture; a tap opens the post.
 */
import { readonly, writable } from 'svelte/store';

export const SENSITIVE_LABEL = 'Sensitive content';
const MAX_REASON = 120;

type Tagged = { id?: string; tags?: readonly (readonly string[])[] } | null | undefined;

/** The author's reason, '' when they gave none, or null for a post without a warning. */
export function contentWarning(event: Tagged): string | null {
  const tag = event?.tags?.find((t) => Array.isArray(t) && t[0] === 'content-warning');
  if (!tag) return null;
  return typeof tag[1] === 'string' ? tag[1].trim().slice(0, MAX_REASON) : '';
}

export const isSensitive = (event: Tagged): boolean => contentWarning(event) !== null;

const revealed = writable<ReadonlySet<string>>(new Set());

/** Posts the reader chose to see. In memory only: a reload covers them again. */
export const revealedPosts = readonly(revealed);

export function revealPost(id: string): void {
  revealed.update((ids) => new Set([...ids, id]));
}

/** For a component: `isCovered(event, $revealedPosts)`. */
export const isCovered = (event: Tagged, shown: ReadonlySet<string>): boolean =>
  isSensitive(event) && !(event?.id && shown.has(event.id));

/** The same for a composer card, which prints a repost's content: the original, warning and all. */
export function isCardCovered(
  event: { kind?: number; content?: string } & NonNullable<Tagged>,
  shown: ReadonlySet<string>
): boolean {
  if (isCovered(event, shown)) return true;
  if (event.kind !== 6 && event.kind !== 16) return false;
  try {
    return isCovered(JSON.parse(event.content || 'null'), shown);
  } catch {
    return false;
  }
}

/** What the composer's reply and quote cards draw: a covered post's label, with no title or pictures. */
export const eventForCard = <T extends { kind?: number; content?: string } & NonNullable<Tagged>>(
  event: T,
  shown: ReadonlySet<string>
): T => (isCardCovered(event, shown) ? { ...event, kind: 1, content: SENSITIVE_LABEL, tags: [] } : event);

/** The post's words for a preview or anything that leaves the site. */
export const previewContent = (event: { content?: string } & NonNullable<Tagged>): string =>
  isSensitive(event) ? SENSITIVE_LABEL : event.content || '';
