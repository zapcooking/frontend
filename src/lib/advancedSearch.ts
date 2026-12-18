/**
 * The /search/advanced form, turned into relay filters.
 *
 * Words and exclusions belong in the NIP-50 search string. Author and dates
 * do not: the search relay silently ignores `from:`, `since:` and `until:`
 * tokens (verified live, 2026-12-18) but honors the standard `authors`,
 * `since` and `until` filter fields, so those constrain retrieval itself.
 */
import type { NDKFilter } from '@nostr-dev-kit/ndk';
import { SEARCH_RELAY, searchFor } from './nameSearch';
import { recipeSearchFilters } from './recipeSearch';
import { isSecretKeyInput } from './nip19Input';

export interface AdvancedSearchForm {
  words: string;
  /** Space- or comma-separated. */
  exclude: string;
  /** yyyy-mm-dd, or empty. */
  since: string;
  until: string;
  /** Resolved hex pubkey, or null for anyone. */
  author: string | null;
}

/** True when any word of any field is a secret key; nothing may be sent then. */
export function containsSecretKey(...fields: string[]): boolean {
  return fields.some((field) => field.split(/[\s,]+/).some(isSecretKeyInput));
}

/** Date input (yyyy-mm-dd) → unix seconds at local midnight/end of day. */
export function dateToUnix(value: string, endOfDay: boolean): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const d = new Date(value + 'T00:00:00');
  if (Number.isNaN(d.getTime())) return null;
  return Math.floor(d.getTime() / 1000) + (endOfDay ? 86_399 : 0);
}

function composeText(words: string, exclude: string): string {
  const safe = (v: string, cap: number) =>
    v
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, cap);
  const parts: string[] = [];
  const text = safe(words, 64);
  if (text) parts.push(text);
  for (const word of exclude.split(/[\s,]+/)) {
    const excluded = safe(word, 32);
    if (excluded && !excluded.startsWith('-')) parts.push(`-${excluded}`);
  }
  return parts.join(' ').slice(0, 256);
}

/**
 * Notes and recipe filters for the form, or null when there is nothing to
 * search for or the form holds a secret key. Words are optional: an author
 * or a date range alone is a valid search.
 */
export function advancedSearchFilters(form: AdvancedSearchForm, limit: number): NDKFilter[] | null {
  if (containsSecretKey(form.words, form.exclude)) return null;
  const text = composeText(form.words, form.exclude);
  const since = dateToUnix(form.since, false);
  const until = dateToUnix(form.until, true);
  if (!text && since === null && until === null && !form.author) return null;

  const constraints: NDKFilter = {
    search: searchFor(SEARCH_RELAY, text).trim(),
    ...(since !== null ? { since } : {}),
    ...(until !== null ? { until } : {}),
    ...(form.author ? { authors: [form.author] } : {})
  };
  return [
    { kinds: [1, 1111] as NDKFilter['kinds'], limit, ...constraints },
    ...recipeSearchFilters(text, limit).map((filter) => ({ ...filter, ...constraints }))
  ];
}
