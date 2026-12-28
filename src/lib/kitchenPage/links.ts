/**
 * The two lists of links in a cook's page settings (docs/kitchen-page-contract.md): `links`
 * to recipes on their own blog, and `more`, such as a newsletter.
 */
import { siteOf } from './blogAddress';

export const MAX_LINKS = 50;
export const MAX_MORE = 4;
const MAX_LINK_TITLE = 120;
export const MAX_MORE_TITLE = 60;
const MAX_ADDRESS = 500;

export interface KitchenLink {
  title: string;
  /** Empty when there's no photo. */
  image: string;
  url: string;
}
export interface MoreLink {
  title: string;
  url: string;
}

/** A plain https address, written the standard way, or null. */
export function httpsAddress(value: unknown): string | null {
  if (typeof value !== 'string' || !/^https:\/\//i.test(value.trim())) return null;
  try {
    const url = new URL(value.trim());
    if (url.username || url.password || url.port || !url.hostname.includes('.')) return null;
    return url.href.length <= MAX_ADDRESS ? url.href : null;
  } catch {
    return null;
  }
}

/** One line, without characters that can't be seen or that turn text around. */
function shortText(value: unknown, most: number): string {
  if (typeof value !== 'string') return '';
  const line = value
    .replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
    .replace(/[\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const letters = [...line];
  return letters.length > most
    ? `${letters
        .slice(0, most - 1)
        .join('')
        .trimEnd()}…`
    : line;
}

type Unread = { title?: unknown; image?: unknown; url?: unknown } | null | undefined;

/** Null without a title or an https address. */
export function linkOf(value: Unread): KitchenLink | null {
  const title = shortText(value?.title, MAX_LINK_TITLE);
  const url = httpsAddress(value?.url);
  return title && url ? { title, image: httpsAddress(value?.image) ?? '', url } : null;
}

export function moreLinkOf(value: Unread): MoreLink | null {
  const title = shortText(value?.title, MAX_MORE_TITLE);
  const url = httpsAddress(value?.url);
  return title && url ? { title, url } : null;
}

function read<T extends { url: string }>(
  value: unknown,
  one: (entry: Unread) => T | null,
  most: number
): T[] {
  if (!Array.isArray(value)) return [];
  const byAddress = new Map<string, T>();
  for (const entry of value) {
    const link = one(entry);
    if (link && !byAddress.has(link.url)) byAddress.set(link.url, link);
  }
  return [...byAddress.values()].slice(0, most);
}

export const readLinks = (value: unknown) => read(value, linkOf, MAX_LINKS);
export const readMore = (value: unknown) => read(value, moreLinkOf, MAX_MORE);

/** Whether an address is on this blog. The plain and www versions are the same one. */
export function isOnBlog(url: string, host: string | null | undefined): boolean {
  if (!host) return false;
  try {
    const to = new URL(url);
    return /^https?:$/.test(to.protocol) && siteOf(to.hostname) === siteOf(host);
  } catch {
    return false;
  }
}
