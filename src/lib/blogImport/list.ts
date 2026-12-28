/**
 * The recipes found on a cook's blog, waiting for the cook to choose what to share. The
 * browser and the server both use these; the list itself is private (list.server.ts).
 */
import { siteOf } from '$lib/kitchenPage/site';
import { linkOf, type KitchenLink } from '$lib/kitchenPage/links';
import type { Imported, Reason } from './blogRecipe';

/** What the reader stops at, in pages. */
export const MAX_LISTED = 200;

export interface ListedRecipe {
  url: string;
  /** Empty when we couldn't read the page. */
  title: string;
  image: string;
  /** Unix seconds. */
  publishedAt: number | null;
  /** Empty when it's ready. */
  reasons: Reason[];
}

/** The part of the reader's result (scripts/blog-reader) that we use. */
export interface ReaderResult {
  home: string;
  pages: { url: string; state: string; recipes?: Pick<Imported, 'recipe' | 'reasons'>[] }[];
}

/**
 * One entry for each recipe and each page we couldn't read, newest first. The ingredients and
 * steps are left out: we only keep what choosing a link needs.
 */
export function listedRecipes(result: ReaderResult): ListedRecipe[] {
  return result.pages
    .flatMap(({ url, state, recipes }): ListedRecipe[] =>
      recipes?.length
        ? recipes.map(({ recipe, reasons }) => ({
            url: recipe.sourceUrl || url,
            title: recipe.title,
            image: recipe.image,
            publishedAt: recipe.publishedAt,
            reasons
          }))
        : state === "couldn't read"
          ? [{ url, title: '', image: '', publishedAt: null, reasons: [] }]
          : []
    )
    .sort((a, b) => (b.publishedAt ?? 0) - (a.publishedAt ?? 0));
}

/** The same page, however its address is written. */
export function samePage(url: string): string {
  try {
    const { hostname, pathname, search } = new URL(url);
    return `${siteOf(hostname)}${pathname.replace(/\/+$/, '')}${search}`;
  } catch {
    return '';
  }
}

const sameTitle = (title: string) =>
  title.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

export interface Linkable extends KitchenLink {
  /** Something the cook should know before choosing it. */
  about: '' | 'already-here' | 'same-title' | 'no-photo' | 'no-recipe';
}

/**
 * What can be a link: one for each page with a title. `own` are the cook's recipes on Zap
 * Cooking, with the address of the original where they have one.
 */
export function linkable(
  listed: ListedRecipe[],
  own: { title: string; original?: string }[]
): Linkable[] {
  const originals = new Set(own.flatMap((r) => (r.original ? samePage(r.original) : [])));
  const titles = new Set(own.map((r) => sameTitle(r.title)));
  const seen = new Set<string>();
  return listed.flatMap((entry) => {
    const link = linkOf(entry);
    if (!link || seen.has(link.url)) return [];
    seen.add(link.url);
    const about = originals.has(samePage(link.url))
      ? 'already-here'
      : titles.has(sameTitle(link.title))
        ? 'same-title'
        : !link.image
          ? 'no-photo'
          : entry.reasons.includes('no-ingredients') && entry.reasons.includes('no-steps')
            ? 'no-recipe'
            : '';
    return [{ ...link, about }];
  });
}
