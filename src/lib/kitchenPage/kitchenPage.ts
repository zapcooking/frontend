/**
 * A cook's public page at zap.cooking/kitchen/<name>: the rules both the server and the
 * browser use. The page settings record is described in docs/kitchen-page-contract.md.
 */
import { nip19 } from 'nostr-tools';
import { parseCoordinate } from '$lib/coordinate';
import { isEventMutedBy, type MuteList } from '$lib/muteFilter';
import type { NostrEvent } from '$lib/relayCollect';
import { readLinks, readMore, type KitchenLink, type MoreLink } from './links';

export const PAGE_SETTINGS_KIND = 30078;
export const PAGE_SETTINGS_D = 'zapcooking-kitchen-page';
export const RECIPE_KIND = 30023;
export const PACK_KIND = 30004;
export const MAX_FEATURED = 6;
export const MAX_COLLECTIONS = 24;
/** This many relays must answer before we believe something isn't there. */
export const ENOUGH_RELAYS = 2;
/** Recipes in the first response, and added each time the reader asks for more. */
export const RECIPES_AT_A_TIME = 24;

export interface PageSettings {
  on: boolean;
  /** Recipe coordinates, in the cook's order. */
  featured: string[];
  /** Recipe Pack coordinates, in the cook's order. */
  collections: string[];
  /** Recipes on the cook's own blog. Show them only while it's connected to their account. */
  links: KitchenLink[];
  /** Other places of theirs, such as a newsletter. */
  more: MoreLink[];
}

export interface KitchenRecipe {
  coordinate: string;
  id: string;
  href: string;
  title: string;
  image: string;
  /** Unix seconds. */
  publishedAt: number;
  tags: string[];
  /** Left out of the first response when the full list follows, to keep it small. */
  content?: string;
  /** Where it was first published, when it says so. */
  original?: string;
}

export interface KitchenPack {
  coordinate: string;
  href: string;
  title: string;
  image?: string;
  recipeCount: number;
}

export interface KitchenPage {
  name: string;
  pubkey: string;
  /** Empty when the profile has none or couldn't be read. */
  displayName: string;
  about: string;
  picture: string;
  banner: string;
  featured: KitchenRecipe[];
  collections: KitchenPack[];
  /** The blog that's connected to this cook now, or null. */
  blog: { host: string; url: string } | null;
  links: KitchenLink[];
  more: MoreLink[];
  recipes: KitchenRecipe[];
  /** These are all of the cook's recipes, and enough relays answered to say so. */
  complete: boolean;
}

export const tagValue = (event: { tags: string[][] }, name: string) =>
  event.tags.find((t) => t[0] === name)?.[1]?.trim() ?? '';

/** The cook's own coordinates of one kind, without repeats. Anything else is ignored. */
function ownCoordinates(value: unknown, kind: number, pubkey: string, most: number): string[] {
  if (!Array.isArray(value)) return [];
  const own = value.filter((a): a is string => {
    const c = parseCoordinate(a);
    return !!c && c.kind === kind && c.pubkey === pubkey && c.identifier !== '';
  });
  return [...new Set(own)].slice(0, most);
}

/** What a settings record says, or null when it can't be read. Check the signature first. */
export function readPageSettings(event: NostrEvent): PageSettings | null {
  if (event.kind !== PAGE_SETTINGS_KIND || tagValue(event, 'd') !== PAGE_SETTINGS_D) return null;
  try {
    const body = JSON.parse(event.content);
    if (!body || typeof body !== 'object' || !Number.isInteger(body.schemaVersion)) return null;
    return {
      on: body.page === 'on',
      featured: ownCoordinates(body.featured, RECIPE_KIND, event.pubkey, MAX_FEATURED),
      collections: ownCoordinates(body.collections, PACK_KIND, event.pubkey, MAX_COLLECTIONS),
      links: readLinks(body.links),
      more: readMore(body.more)
    };
  } catch {
    return null;
  }
}

/** When the recipe first came out. A missing, odd or future date falls back to the event's own. */
export function publishedAt(event: { tags: string[][]; created_at: number }): number {
  const at = Number(tagValue(event, 'published_at'));
  return Number.isInteger(at) && at > 0 && at <= event.created_at + 86400 ? at : event.created_at;
}

/**
 * The address to link to, or null when it's too long for a link to hold. Those can't be
 * opened anywhere, and making the link either fails or gives a broken one.
 */
export function linkTo(kind: number, pubkey: string, identifier: string): string | null {
  if (new TextEncoder().encode(identifier).length > 255) return null;
  return nip19.naddrEncode({ kind, pubkey, identifier });
}

/** Null when nothing can link to it. */
export function kitchenRecipe(event: NostrEvent): KitchenRecipe | null {
  const d = tagValue(event, 'd');
  const naddr = linkTo(event.kind, event.pubkey, d);
  if (!naddr) return null;
  return {
    coordinate: `${event.kind}:${event.pubkey}:${d}`,
    id: event.id,
    href: `/recipe/${naddr}`,
    title: tagValue(event, 'title') || d,
    image: tagValue(event, 'image'),
    publishedAt: publishedAt(event),
    tags: event.tags.filter((t) => t[0] === 't' && t[1]).map((t) => t[1]),
    content: event.content,
    ...(tagValue(event, 'r') ? { original: tagValue(event, 'r') } : {})
  };
}

/** Newest first. The same date always gives the same order. */
export const newestFirst = (a: KitchenRecipe, b: KitchenRecipe) =>
  b.publishedAt - a.publishedAt || (a.coordinate < b.coordinate ? -1 : 1);

/** A reader's mute list, applied as it is to every other recipe grid. */
export const isRecipeMuted = (
  muteList: MuteList | null | undefined,
  pubkey: string,
  recipe: KitchenRecipe
) =>
  isEventMutedBy(muteList, {
    id: recipe.id,
    kind: RECIPE_KIND,
    pubkey,
    content: recipe.content,
    tags: recipe.tags.map((t) => ['t', t])
  });

/** Case and accents don't matter: "creme" finds "Crème". */
const plain = (text: string) =>
  text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

/** Recipes with every word of `query` in their title, tags or text. Title matches come first. */
export function searchRecipes<T extends { title: string; tags?: string[]; content?: string }>(
  recipes: T[],
  query: string
): T[] {
  const words = plain(query).split(/\s+/).filter(Boolean);
  if (!words.length) return recipes;
  const inTitle: T[] = [];
  const elsewhere: T[] = [];
  for (const recipe of recipes) {
    const title = plain(recipe.title);
    if (words.every((w) => title.includes(w))) {
      inTitle.push(recipe);
      continue;
    }
    const all = plain([recipe.title, ...(recipe.tags ?? []), recipe.content ?? ''].join('\n'));
    if (words.every((w) => all.includes(w))) elsewhere.push(recipe);
  }
  return [...inTitle, ...elsewhere];
}
