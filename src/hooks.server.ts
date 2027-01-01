import type { Handle, HandleServerError } from '@sveltejs/kit';
import { building } from '$app/environment';
import { env } from '$env/dynamic/private';
import { trimLinkHeader } from '$lib/linkHeader';
import {
  matchRecipeOgRoute,
  resolveRecipeOgMeta,
  matchNoteOgRoute,
  resolveNoteOgMeta,
  matchReadsOgRoute,
  resolveReadsOgMeta,
  matchProfileOgRoute,
  resolveProfileOgMeta,
  matchFriendOgRoute,
  resolveFriendOgMeta,
  FALLBACK_FRIEND_OG,
  buildOgTagBlock,
  shouldHideOg,
  createOgPageTransformer,
  FALLBACK_ARTICLE_OG
} from '$lib/recipeOgHtml.server';
import { FALLBACK_RECIPE_OG, type RecipeOgMeta } from '$lib/recipeOgMeta';
import { FALLBACK_NOTE_OG } from '$lib/noteOg.server';
import { FALLBACK_PROFILE_OG } from '$lib/profileOg.server';
import { loadReadsModerationLists } from '$lib/reads/moderation.server';
import { hiddenListVersion } from '$lib/blockedAccounts';
import { ensureHiddenList } from '$lib/hiddenList.server';
import { isLandingPath } from '$lib/landing/route';
import {
  FALLBACK_LIVE_OG,
  matchLiveOgRoute,
  resolveLiveOgMeta
} from '$lib/live/liveOg.server';
import type { LiveDb } from '$lib/live/sessions.server';
import {
  DEFAULT_OG_TTL_SECONDS,
  LIVE_OG_TTL_SECONDS,
  getCachedOgTagBlock,
  putCachedOgTagBlock
} from '$lib/server/ogEdgeCache.server';

/**
 * Log the real server-side error (with stack) instead of letting SvelteKit
 * silently mask it as the generic { message: "Internal Error" } sent to the
 * client. Without this, a render/load throw on any route is invisible in the
 * Cloudflare/Vercel function logs beyond a bare 500. The returned object is
 * what the client receives, so keep it generic — the detail stays server-side.
 */
export const handleError: HandleServerError = ({ error, event, status, message }) => {
  const err = error as Error | undefined;
  console.error('[handleError]', {
    method: event.request.method,
    path: event.url.pathname,
    status,
    message,
    name: err?.name,
    error: err?.message ?? String(error),
    stack: err?.stack
  });

  return { message: 'Internal Error' };
};

const ENABLE_CORS_ALL = env.ENABLE_CORS_ALL?.toLowerCase() === 'true';
const ALLOW_METHODS = 'GET, POST, PATCH, OPTIONS';
const ALLOW_HEADERS = 'Content-Type, Authorization, Nostr-Authorization';

const TRUSTED_ORIGINS = env.CORS_ORIGIN
  ? env.CORS_ORIGIN.split(',').map((o) => o.trim())
  : [
      'https://zap.cooking',
      'https://www.zap.cooking',
      'http://localhost:5173',
      'http://localhost:5174',
      'capacitor://localhost'
    ];

function isTrustedOrigin(origin: string | null): boolean {
  if (!origin) return false;
  if (process.env.NODE_ENV === 'development') return true;
  return TRUSTED_ORIGINS.includes('*') || TRUSTED_ORIGINS.includes(origin);
}

function hasAuthIntent(request: Request): boolean {
  if (request.headers.has('authorization') || request.headers.has('nostr-authorization')) {
    return true;
  }

  const requestedHeaders = request.headers.get('access-control-request-headers');
  if (!requestedHeaders) return false;

  const normalized = requestedHeaders.toLowerCase();
  return normalized.includes('authorization') || normalized.includes('nostr-authorization');
}

function applyVaryOrigin(headers: Headers): void {
  const existingVary = headers.get('Vary');
  if (!existingVary) {
    headers.set('Vary', 'Origin');
    return;
  }

  const varyValues = existingVary.split(',').map((value) => value.trim().toLowerCase());

  if (!varyValues.includes('origin')) {
    headers.set('Vary', `${existingVary}, Origin`);
  }
}

function buildCorsHeaders(origin: string | null, useWildcard: boolean): Headers {
  const headers = new Headers({
    'Access-Control-Allow-Origin': useWildcard ? '*' : (origin ?? ''),
    'Access-Control-Allow-Methods': ALLOW_METHODS,
    'Access-Control-Allow-Headers': ALLOW_HEADERS,
    'Access-Control-Max-Age': '86400'
  });

  if (!useWildcard && origin) {
    applyVaryOrigin(headers);
  }

  return headers;
}

interface ResolvedOgResult {
  meta: RecipeOgMeta;
  canonicalUrl: string;
  cacheable: boolean;
  ttlSeconds: number;
}

/**
 * Resolve OG meta for routes that derive their tags from a client-fetched
 * Nostr event. During SSR that event is null, so the page's own head emits
 * static placeholders; the meta resolved here (raw WebSocket, no NDK) is
 * injected into the real page for EVERY visitor — there is deliberately no
 * User-Agent gating (see the comment in `handle`).
 *
 * This deliberately does NOT use a `+page.server.ts` / server `data` dependency:
 * that is what made #454 request `__data.json` against an OOM'd worker and 500.
 * Resolution stays in this hook, on the single document GET, so this path
 * cannot reintroduce that. Returns null (→ page served with its own tags) for
 * non-matching routes, non-GET requests, or ANY error — it must never throw
 * or 500.
 */
async function resolveOgTagBlock(
  event: Parameters<Handle>[0]['event']
): Promise<string | null> {
  try {
    if (event.request.method !== 'GET') return null;

    const path = event.url.pathname;
    const origin = event.url.origin;

    const recipe = matchRecipeOgRoute(path);
    const note = recipe ? null : matchNoteOgRoute(path);
    const reads = recipe || note ? null : matchReadsOgRoute(path);
    const live = recipe || note || reads ? null : matchLiveOgRoute(path);
    const profile = recipe || note || reads || live ? null : matchProfileOgRoute(path);
    const friend = recipe || note || reads || live || profile ? null : matchFriendOgRoute(path);

    if (!recipe && !note && !reads && !live && !profile && !friend) {
      return null;
    }

    // Fast path: serve cached rendered OG tag block (skips both relay WebSocket
    // race and og:image dimension HTTP probe on repeat requests).
    // The hidden list is part of the key, so hiding a post or bringing it back
    // changes its preview at once.
    const hidden = hiddenListVersion();
    const cacheKey = hidden ? `${path}#${hidden}` : path;
    const cached = await getCachedOgTagBlock(origin, cacheKey);
    if (cached) {
      return cached;
    }

    let resolved: ResolvedOgResult;
    if (recipe) {
      const lists = await loadReadsModerationLists(event.platform?.env?.GATED_CONTENT ?? null);
      const meta = await resolveRecipeOgMeta(recipe.slug, lists);
      resolved = {
        meta,
        canonicalUrl: `${origin}/${recipe.prefix}/${recipe.slug}`,
        cacheable: meta !== FALLBACK_RECIPE_OG,
        ttlSeconds: DEFAULT_OG_TTL_SECONDS
      };
    } else if (note) {
      const meta = await resolveNoteOgMeta(note.slug);
      resolved = {
        meta,
        canonicalUrl: `${origin}/${note.slug}`,
        cacheable: meta !== FALLBACK_NOTE_OG,
        ttlSeconds: DEFAULT_OG_TTL_SECONDS
      };
    } else if (reads) {
      const lists = await loadReadsModerationLists(event.platform?.env?.GATED_CONTENT ?? null);
      const meta = await resolveReadsOgMeta(reads.slug, lists);
      resolved = {
        meta,
        canonicalUrl: `${origin}/reads/${reads.slug}`,
        cacheable: meta !== FALLBACK_ARTICLE_OG,
        ttlSeconds: DEFAULT_OG_TTL_SECONDS
      };
    } else if (live) {
      const lists = await loadReadsModerationLists(event.platform?.env?.GATED_CONTENT ?? null);
      const meta = await resolveLiveOgMeta(
        event.platform?.env?.SCHEDULER_DB as LiveDb | undefined,
        live.id,
        {
          hideRecipe: (naddr, ev) => shouldHideOg(naddr, ev, lists),
          shareImage: `${origin}/live-share.png`
        }
      );
      resolved = {
        meta,
        canonicalUrl: `${origin}/live/s/${live.id}`,
        cacheable: meta.pageTitle !== FALLBACK_LIVE_OG.pageTitle,
        ttlSeconds: LIVE_OG_TTL_SECONDS
      };
    } else if (friend) {
      const meta = await resolveFriendOgMeta(friend.slug);
      resolved = {
        meta,
        canonicalUrl: `${origin}/with/${friend.slug}`,
        cacheable: meta !== FALLBACK_FRIEND_OG,
        ttlSeconds: DEFAULT_OG_TTL_SECONDS
      };
    } else {
      const meta = await resolveProfileOgMeta(profile!.slug);
      resolved = {
        meta,
        canonicalUrl: `${origin}${path}`,
        cacheable: meta !== FALLBACK_PROFILE_OG,
        ttlSeconds: DEFAULT_OG_TTL_SECONDS
      };
    }

    // buildOgTagBlock probes the image over the network for width/height, so it
    // can throw for reasons that have nothing to do with this page (host down,
    // DNS, a runtime that blocks the fetch). Unguarded, that would take the
    // whole request down with it — a 500 on a page that renders perfectly well
    // without dimension tags. Degrade to the page's own tags instead.
    let ogTagBlock: string | null = null;
    try {
      ogTagBlock = await buildOgTagBlock(resolved.meta, resolved.canonicalUrl);
    } catch (e) {
      console.error('[og] tag build failed, serving page tags', e);
      return null;
    }

    if (ogTagBlock && resolved.cacheable) {
      const ctx = event.platform?.ctx;
      putCachedOgTagBlock(origin, cacheKey, ogTagBlock, resolved.ttlSeconds, {
        waitUntil: ctx ? (p) => ctx.waitUntil(p) : undefined
      });
    }

    return ogTagBlock;
  } catch (e) {
    // Must never break page delivery — fall through to the page's own tags.
    console.error('[og] resolve failed, serving page tags', e);
    return null;
  }
}

export const handle: Handle = async ({ event, resolve }) => {
  // Open Graph tags are injected into the REAL page for EVERY visitor, not
  // into a separate document for user-agents we recognize.
  //
  // This used to be gated on a crawler UA allowlist. That silently failed for
  // the audience that matters most here: Nostr clients (Amethyst, Primal,
  // Damus, …) aren't on any such list, and many link-preview fetchers send a
  // generic UA or none at all — indistinguishable from a browser. They all got
  // the SSR placeholder card ("Recipe", the logo graphic), because these pages
  // derive their OG from a client-fetched event.
  //
  // UA sniffing cannot be patched into correctness, so it's gone: one document,
  // one set of tags, everyone. That also means no `Vary: User-Agent` (which
  // Cloudflare ignores anyway) and no `no-store`, so these pages stay
  // edge-cacheable — and the crawler and human paths can no longer drift.
  //
  // This does NOT reintroduce #454: there is still no `+page.server.ts` and no
  // `__data.json` dependency. The resolution happens here in the hook exactly
  // as it did before, now fronted by `ogEdgeCache.server` so repeat requests
  // skip the WebSocket + image-probe waterfall.
  if (event.request.method === 'GET' && !building) {
    const ctx = event.platform?.ctx;
    await ensureHiddenList(
      event.platform?.env?.GATED_CONTENT ?? null,
      ctx ? (work) => ctx.waitUntil(work) : undefined
    );
  }
  const ogTagBlock = await resolveOgTagBlock(event);

  const isApiRoute = event.url.pathname.startsWith('/api/');
  const origin = event.request.headers.get('origin');
  const trustedOrigin = isTrustedOrigin(origin);
  const authIntent = hasAuthIntent(event.request);
  const useWildcard = !authIntent || process.env.NODE_ENV === 'development';

  // Apply CORS to API routes and all browser-originating requests. Not to
  // landing pages: their public content does not vary by visitor or Origin.
  // Keep that response boundary independent of the app/API CORS policy.
  const shouldApplyCors =
    !isLandingPath(event.url.pathname) && (ENABLE_CORS_ALL || isApiRoute || Boolean(origin));

  if (event.request.method === 'OPTIONS' && shouldApplyCors) {
    if (authIntent && origin && !trustedOrigin) {
      return new Response(null, { status: 403 });
    }

    const corsHeaders = buildCorsHeaders(origin, useWildcard || !origin);

    return new Response(null, {
      status: 204,
      headers: corsHeaders
    });
  }

  // The stylesheets are already <link>ed in the HTML, so their preload entries
  // in the Link header are pure bloat. Drop them, then cap what's left — see
  // $lib/linkHeader for why an uncapped header breaks Node-based link-preview
  // fetchers (Signal Desktop).
  const response = await resolve(event, {
    preload: ({ type }) => type === 'js',
    ...(ogTagBlock ? { transformPageChunk: createOgPageTransformer(ogTagBlock) } : {})
  });
  const linkHeader = response.headers.get('link');
  if (linkHeader) response.headers.set('link', trimLinkHeader(linkHeader));

  if (!shouldApplyCors) {
    return response;
  }

  if (authIntent && origin && !trustedOrigin) {
    return response;
  }

  const corsHeaders = buildCorsHeaders(origin, useWildcard || !origin);
  corsHeaders.forEach((value, key) => {
    response.headers.set(key, value);
  });

  if (!useWildcard && origin) {
    applyVaryOrigin(response.headers);
  }

  return response;
};
