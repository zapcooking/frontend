/**
 * Server-only: resolve Open Graph metadata for recipe/note/reads/profile
 * routes and inject it into the SSR page's <head> for EVERY visitor.
 *
 * WHY this exists (read before touching): these pages derive their OG/Twitter
 * tags reactively from a Nostr event fetched ONLY client-side, so during SSR
 * the head holds static placeholders. Anything that doesn't run JS — social
 * crawlers, Nostr clients' link unfurlers, generic preview fetchers — would
 * only ever see the placeholder card. The `handle` hook resolves the real
 * meta server-side and swaps it into the page via `injectOgTags`.
 *
 * Two deliberate absences:
 *  - NO `+page.server.ts` on these routes: a server `data` dependency made
 *    the client request `__data.json`, which 500'd against an OOM'd worker
 *    (#454). Resolution happens in the hook on the document GET only, so that
 *    mechanism cannot come back.
 *  - NO User-Agent gating: a crawler allowlist was tried and silently failed
 *    for the audience that matters most — Nostr clients aren't on any such
 *    list, and many unfurlers send a generic or empty UA. Do not reintroduce
 *    UA sniffing here.
 */

import { getRecipeOgMeta, FALLBACK_RECIPE_OG, type RecipeOgMeta } from './recipeOgMeta';
import { fetchRecipeEventForOg } from './recipeOg.server';
import { fetchNoteForOg, getNoteOgMeta, FALLBACK_NOTE_OG } from './noteOg.server';
import { fetchProfileName, fetchProfileOgMeta, FALLBACK_PROFILE_OG } from './profileOg.server';
import { friendIn } from './friendLink';
import { lookupPubkey } from './handleDirectory.server';
import { probeImageDimensions } from './imageDimensions.server';
import {
  decodeNaddr,
  evaluateReadsContent,
  isBlockedReadsPointer,
  type ReadsModerationLists
} from './reads/moderation';
import { DEFAULT_READS_MODERATION } from './reads/moderationConfig';

/** Only these route prefixes get OG injection. */
const ROUTE_RE = /^\/(recipe|r)\/([^/]+)\/?$/;

export function matchRecipeOgRoute(pathname: string): { prefix: string; slug: string } | null {
  const m = pathname.match(ROUTE_RE);
  if (!m) return null;
  // Use the raw, still-encoded path segment. naddr1…/hex slugs are URL-safe so
  // there is nothing to decode, and decoding could fold in a space or a '%2F'
  // → '/' that corrupts the canonical/og:url or makes it mismatch the request.
  // nip19.decode() and the hex test in recipeOg.server.ts both accept it as-is.
  return { prefix: m[1], slug: m[2] };
}

/** Top-level note routes (`/note1…`, `/nevent1…`, bare hex ids) get OG injection too. */
const NOTE_ROUTE_RE = /^\/((?:note1|nevent1)[0-9a-z]+|[0-9a-f]{64})\/?$/i;

export function matchNoteOgRoute(pathname: string): { slug: string } | null {
  const m = pathname.match(NOTE_ROUTE_RE);
  if (!m) return null;
  return { slug: m[1] };
}

/** Long-form article routes (`/reads/naddr1…`). */
const READS_ROUTE_RE = /^\/reads\/([^/]+)\/?$/;

export function matchReadsOgRoute(pathname: string): { slug: string } | null {
  const m = pathname.match(READS_ROUTE_RE);
  if (!m) return null;
  return { slug: m[1] };
}

/** Profile routes: `/npub1…`, `/nprofile1…`, and `/user/npub1…`, each with an
 *  optional trailing profile-tab segment (`/user/npub1…/recipes`). */
const PROFILE_ROUTE_RE = /^\/(?:user\/)?((?:npub1|nprofile1)[0-9a-z]+)(?:\/[^/]+)?\/?$/i;

export function matchProfileOgRoute(pathname: string): { slug: string } | null {
  const m = pathname.match(PROFILE_ROUTE_RE);
  if (!m) return null;
  return { slug: m[1] };
}

/** A friend's link (`/with/<name or npub>`). */
const FRIEND_ROUTE_RE = /^\/with\/([^/]+)\/?$/;

export function matchFriendOgRoute(pathname: string): { slug: string } | null {
  const m = pathname.match(FRIEND_ROUTE_RE);
  return m && { slug: m[1] };
}

export function shouldHideOg(
  slug: string,
  event: { tags: string[][]; content: string; pubkey?: string; kind?: number; id?: string } | null,
  lists: ReadsModerationLists
): boolean {
  const decoded = slug.toLowerCase().startsWith('naddr1') ? decodeNaddr(slug) : null;
  if (
    decoded &&
    isBlockedReadsPointer(
      { pubkey: decoded.pubkey, naddr: slug, identifier: decoded.identifier },
      lists
    )
  ) {
    return true;
  }
  if (event && evaluateReadsContent(event, lists).blocked) return true;
  return false;
}

/** Generic article card when a `/reads/` event can't be resolved. */
export const FALLBACK_ARTICLE_OG: RecipeOgMeta = {
  pageTitle: 'Article - zap.cooking',
  ogTitle: 'An article on Zap Cooking',
  description: 'A long-form article shared on zap.cooking - Food is Open Source',
  image: 'https://zap.cooking/social-share.png',
  publishedAt: null,
  authorPubkey: null
};

/** A friend's link when the sender's name can't be found. */
export const FALLBACK_FRIEND_OG: RecipeOgMeta = {
  pageTitle: "You're invited to Zap Cooking",
  ogTitle: "You're invited to Zap Cooking",
  description: 'Join free, share recipes and support cooks directly. No algorithms or ads.',
  image: 'https://zap.cooking/friend-share.png',
  publishedAt: null,
  authorPubkey: null
};

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/'/g, '&#39;');
}

// The static fallback graphic never changes — hardcode its known dimensions
// (verified via `sips`) rather than fetching it on every fallback render.
const STATIC_FALLBACK_DIMENSIONS: Record<string, { width: number; height: number; mime: string }> =
  {
    'https://zap.cooking/social-share.png': { width: 1200, height: 675, mime: 'image/png' },
    'https://zap.cooking/live-share.png': { width: 1200, height: 630, mime: 'image/png' },
    'https://zap.cooking/friend-share.png': { width: 1200, height: 630, mime: 'image/png' }
  };

/**
 * Known size of one of our own static share images. The Go live image is
 * matched by path on any origin, because a preview deployment's card
 * points at that deployment's copy.
 */
function staticDimensions(image: string): { width: number; height: number; mime: string } | null {
  const exact = STATIC_FALLBACK_DIMENSIONS[image];
  if (exact) return exact;
  try {
    if (new URL(image).pathname === '/live-share.png') {
      return STATIC_FALLBACK_DIMENSIONS['https://zap.cooking/live-share.png'];
    }
  } catch {
    /* not a URL: probe as before */
  }
  return null;
}

/**
 * Build the head tags for a card: `<title>`, description, canonical, and the
 * og:/twitter: set.
 *
 * Separated from the document wrapper so the SAME tags can be injected into
 * the real SSR page for every visitor, rather than only into a standalone
 * crawler document. Serving one document to everyone is the whole point —
 * see the head-injection comment in hooks.server.ts.
 */
export async function buildOgTagBlock(meta: RecipeOgMeta, canonicalUrl: string): Promise<string> {
  const url = escapeAttr(canonicalUrl);
  const title = escapeAttr(meta.ogTitle);
  const desc = escapeAttr(meta.description);
  const image = escapeAttr(meta.image);
  const pageTitle = escapeAttr(meta.pageTitle);

  const lines = [
    `<title>${pageTitle}</title>`,
    `<meta name="description" content="${desc}" />`,
    `<link rel="canonical" href="${url}" />`,
    '<meta property="og:type" content="article" />',
    `<meta property="og:url" content="${url}" />`,
    `<meta property="og:title" content="${title}" />`,
    `<meta property="og:description" content="${desc}" />`,
    `<meta property="og:image" content="${image}" />`,
    `<meta property="og:image:secure_url" content="${image}" />`
  ];

  // Facebook/LinkedIn are known to silently drop the image from the preview
  // card when width/height aren't supplied, even though the URL itself is
  // valid and reachable — see docs/plans/og-missing-images-fix.md. Best
  // effort: a fetch/parse failure just omits these tags (today's behavior),
  // never blocks the rest of the card.
  const dims = staticDimensions(meta.image) ?? (await probeImageDimensions(meta.image));
  if (dims) {
    lines.push(
      `<meta property="og:image:width" content="${dims.width}" />`,
      `<meta property="og:image:height" content="${dims.height}" />`,
      `<meta property="og:image:type" content="${dims.mime}" />`
    );
  }

  lines.push('<meta property="og:site_name" content="zap.cooking" />');

  if (meta.publishedAt !== null) {
    // `created_at` comes off a relay event, so it can be anything — and
    // Date#toISOString THROWS a RangeError outside ±8.64e15 ms rather than
    // returning something useless. One nonsense timestamp would otherwise
    // take down the whole page render. Skip the tag instead.
    const ms = meta.publishedAt * 1000;
    if (Number.isFinite(ms) && Math.abs(ms) <= 8.64e15) {
      lines.push(
        `<meta property="article:published_time" content="${escapeAttr(new Date(ms).toISOString())}" />`
      );
    }
  }
  if (meta.authorPubkey) {
    lines.push(
      `<meta property="article:author" content="${escapeAttr(`https://zap.cooking/p/${meta.authorPubkey}`)}" />`
    );
  }

  lines.push(
    '<meta name="twitter:card" content="summary_large_image" />',
    '<meta name="twitter:site" content="@zapcooking" />',
    `<meta name="twitter:url" content="${url}" />`,
    `<meta name="twitter:title" content="${title}" />`,
    `<meta name="twitter:description" content="${desc}" />`,
    `<meta name="twitter:image" content="${image}" />`
  );

  return lines.join('\n');
}

/**
 * Resolve OG meta for a matched recipe route. NEVER
 * throws and never hangs: on any failure or relay timeout it emits safe
 * fallback meta so the bot still gets a valid 200 card.
 */
export async function resolveRecipeOgMeta(
  slug: string,
  lists: ReadsModerationLists = DEFAULT_READS_MODERATION
): Promise<RecipeOgMeta> {
  let meta: RecipeOgMeta = FALLBACK_RECIPE_OG;
  try {
    if (shouldHideOg(slug, null, lists)) return meta;
    const event = await fetchRecipeEventForOg(slug);
    if (event && !shouldHideOg(slug, event, lists)) meta = getRecipeOgMeta(event);
  } catch {
    /* keep fallback meta */
  }
  return meta;
}

/**
 * Resolve OG meta for a matched note route. Never throws
 * and never hangs: on any failure or relay timeout it emits a safe generic
 * note card so the bot still gets a valid 200.
 */
export async function resolveNoteOgMeta(slug: string): Promise<RecipeOgMeta> {
  let meta: RecipeOgMeta = FALLBACK_NOTE_OG;
  try {
    const data = await fetchNoteForOg(slug);
    if (data) meta = getNoteOgMeta(data);
  } catch {
    /* keep fallback meta */
  }
  return meta;
}

/**
 * Resolve OG meta for a `/reads/naddr…` article. Reuses
 * the recipe resolver/derivation (both are kind:30023 with title/summary/image
 * tags), with a generic article fallback. Never throws or hangs.
 */
export async function resolveReadsOgMeta(
  slug: string,
  lists: ReadsModerationLists = DEFAULT_READS_MODERATION
): Promise<RecipeOgMeta> {
  let meta: RecipeOgMeta = FALLBACK_ARTICLE_OG;
  try {
    if (shouldHideOg(slug, null, lists)) return meta;
    const event = await fetchRecipeEventForOg(slug);
    if (event && !shouldHideOg(slug, event, lists)) meta = getRecipeOgMeta(event);
  } catch {
    /* keep fallback meta */
  }
  return meta;
}

/**
 * Resolve OG meta for a profile route (`/npub1…`, `/nprofile1…`,
 * `/user/npub1…`). Never throws or hangs.
 */
export async function resolveProfileOgMeta(slug: string): Promise<RecipeOgMeta> {
  let meta: RecipeOgMeta = FALLBACK_PROFILE_OG;
  try {
    const resolved = await fetchProfileOgMeta(slug);
    if (resolved) meta = resolved;
  } catch {
    /* keep fallback meta */
  }
  return meta;
}

/** The name lookup and the relays together. */
const FRIEND_TIMEOUT_MS = 5000;

/**
 * Resolve OG meta for a friend's link. The name comes from the sender's profile, never
 * from the address: anyone can write a link. Never throws or hangs.
 */
export async function resolveFriendOgMeta(slug: string): Promise<RecipeOgMeta> {
  const sender = async (): Promise<string> => {
    const friend = friendIn(decodeURIComponent(slug));
    if (!friend) return '';
    if ('pubkey' in friend) return fetchProfileName(friend.pubkey);
    const found = await lookupPubkey(friend.name);
    return found.ok && found.value ? fetchProfileName(found.value) : '';
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLate = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(''), FRIEND_TIMEOUT_MS);
  });
  const name = await Promise.race([sender().catch(() => ''), tooLate]);
  clearTimeout(timer);
  if (!name) return FALLBACK_FRIEND_OG;
  const title = `${name.length > 60 ? `${name.slice(0, 59).trimEnd()}…` : name} invited you to Zap Cooking`;
  return { ...FALLBACK_FRIEND_OG, pageTitle: title, ogTitle: title };
}

/**
 * Tags the SSR page emits from its own `<svelte:head>` that we replace.
 *
 * The page derives these from a CLIENT-fetched event, so during SSR they are
 * static placeholders ("Recipe", the logo graphic). They must be removed
 * rather than merely preceded: the layout already documents that when two
 * sets are present scrapers pick one arbitrarily, and shipping both is how
 * cards ended up generic in the first place.
 */
const PAGE_HEAD_TAGS_RE =
  /[\t ]*<(?:title>[\s\S]*?<\/title>|meta\s+(?:property="og:[^"]*"|name="(?:twitter:[^"]*|description)")[^>]*>|link\s+rel="canonical"[^>]*>)\n?/g;

/**
 * Replace the SSR page's placeholder head tags with resolved ones.
 *
 * Operates only on the `<head>` region so a stray `<title>` in body content
 * (e.g. inside an inlined SVG) can't be clobbered. Returns the html unchanged
 * if there's no head to work with, so a shape change upstream degrades to
 * today's behavior instead of mangling the document.
 */
export function injectOgTags(html: string, tagBlock: string): string {
  const headStart = html.indexOf('<head>');
  const headEnd = html.indexOf('</head>');
  if (headStart === -1 || headEnd === -1 || headEnd < headStart) return html;

  const openTagEnd = headStart + '<head>'.length;
  const head = html.slice(openTagEnd, headEnd);
  const cleaned = head.replace(PAGE_HEAD_TAGS_RE, '');

  return `${html.slice(0, openTagEnd)}\n${tagBlock}\n${cleaned}${html.slice(headEnd)}`;
}

/**
 * Per-request `transformPageChunk` callback for the `handle` hook.
 *
 * SvelteKit delivers the page in chunks, and a chunk boundary can fall
 * anywhere — including between `<head>` and `</head>`, where a per-chunk
 * injection would no-op or leave the placeholder tags behind. Buffer the
 * whole document and inject exactly once on the final chunk. These routes
 * don't stream server data (no `+page.server.ts`), so the buffer holds the
 * SPA shell, not a large streamed payload.
 */
export function createOgPageTransformer(
  tagBlock: string
): (input: { html: string; done: boolean }) => string {
  let buffer = '';
  return ({ html, done }) => {
    buffer += html;
    if (!done) return '';
    return injectOgTags(buffer, tagBlock);
  };
}
