/**
 * Server-only two-tier cache for rendered SSR Open Graph tag blocks.
 *
 * Every GET to a recipe, note, reads article, profile, or live route runs a
 * raw-WebSocket relay race plus an image dimension HTTP probe in
 * `src/hooks.server.ts`. Caching the resolved `ogTagBlock` string in:
 *   1. a bounded per-isolate in-memory LRU map (instant <1ms hits), and
 *   2. Cloudflare Workers `caches.default` (shared across isolates in the POP)
 * removes the 500–4000ms SSR waterfall for repeat visitors and link unfurlers
 * without changing response semantics or introducing `Vary: User-Agent`.
 *
 * Callers must ONLY store positive (non-fallback) resolutions so transient
 * relay timeouts are never cached.
 */

export const DEFAULT_OG_TTL_SECONDS = 600; // 10 minutes
export const LIVE_OG_TTL_SECONDS = 30; // 30 seconds (live -> ended transitions)
export const MAX_OG_CACHE_ENTRIES = 250;

const CACHE_KEY_ORIGIN = 'https://og-cache.zap.cooking/v1';

interface MemoryCacheEntry {
  tagBlock: string;
  expiresAt: number;
}

const memoryCache = new Map<string, MemoryCacheEntry>();

export interface EdgeCacheLike {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

/**
 * Resolve Cloudflare Workers' `caches.default` when running on the edge
 * runtime, or return null in Node/dev/test environments where it isn't present.
 */
function getDefaultEdgeCache(): EdgeCacheLike | null {
  try {
    const g = globalThis as unknown as { caches?: { default?: EdgeCacheLike } };
    const edgeCache = g.caches?.default;
    if (
      edgeCache &&
      typeof edgeCache.match === 'function' &&
      typeof edgeCache.put === 'function'
    ) {
      return edgeCache;
    }
  } catch {
    // Non-Workers environment
  }
  return null;
}

function normalizePathname(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith('/')) {
    return pathname.slice(0, -1);
  }
  return pathname;
}

/**
 * Build a synthetic, collision-free cache key URL scoped by both origin
 * (production vs preview deployments) and normalized pathname.
 */
export function buildOgCacheKey(origin: string, pathname: string): string {
  const normalized = normalizePathname(pathname);
  return `${CACHE_KEY_ORIGIN}?origin=${encodeURIComponent(origin)}&path=${encodeURIComponent(normalized)}`;
}

function getFromMemory(key: string, now: number): string | null {
  const entry = memoryCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    memoryCache.delete(key);
    return null;
  }
  // Refresh LRU recency
  memoryCache.delete(key);
  memoryCache.set(key, entry);
  return entry.tagBlock;
}

function setInMemory(key: string, tagBlock: string, expiresAt: number): void {
  if (memoryCache.has(key)) {
    memoryCache.delete(key);
  } else if (memoryCache.size >= MAX_OG_CACHE_ENTRIES) {
    const oldestKey = memoryCache.keys().next().value;
    if (oldestKey !== undefined) {
      memoryCache.delete(oldestKey);
    }
  }
  memoryCache.set(key, { tagBlock, expiresAt });
}

export interface OgCacheOptions {
  now?: number;
  edgeCache?: EdgeCacheLike | null;
  waitUntil?: (promise: Promise<unknown>) => void;
}

/**
 * Look up a cached rendered OG tag block for `(origin, pathname)`.
 * Never throws; returns null on miss or cache error.
 */
export async function getCachedOgTagBlock(
  origin: string,
  pathname: string,
  options: OgCacheOptions = {}
): Promise<string | null> {
  const now = options.now ?? Date.now();
  const key = buildOgCacheKey(origin, pathname);

  const memHit = getFromMemory(key, now);
  if (memHit !== null) {
    return memHit;
  }

  const edgeCache = options.edgeCache !== undefined ? options.edgeCache : getDefaultEdgeCache();
  if (!edgeCache) return null;

  try {
    const cached = await edgeCache.match(new Request(key, { method: 'GET' }));
    if (!cached || !cached.ok) return null;

    const tagBlock = await cached.text();
    if (!tagBlock) return null;

    const expiresHeader = Number(cached.headers.get('x-og-expires-at'));
    const expiresAt =
      Number.isFinite(expiresHeader) && expiresHeader > now
        ? expiresHeader
        : now + DEFAULT_OG_TTL_SECONDS * 1000;

    setInMemory(key, tagBlock, expiresAt);
    return tagBlock;
  } catch {
    return null;
  }
}

/**
 * Store a resolved (non-fallback) OG tag block in both the per-isolate LRU
 * cache and Cloudflare's `caches.default` (non-blocking via `waitUntil`).
 * Never throws.
 */
export function putCachedOgTagBlock(
  origin: string,
  pathname: string,
  tagBlock: string,
  ttlSeconds: number = DEFAULT_OG_TTL_SECONDS,
  options: OgCacheOptions = {}
): void {
  if (!tagBlock || ttlSeconds <= 0) return;

  const now = options.now ?? Date.now();
  const key = buildOgCacheKey(origin, pathname);
  const expiresAt = now + ttlSeconds * 1000;

  setInMemory(key, tagBlock, expiresAt);

  const edgeCache = options.edgeCache !== undefined ? options.edgeCache : getDefaultEdgeCache();
  if (!edgeCache) return;

  try {
    const request = new Request(key, { method: 'GET' });
    const response = new Response(tagBlock, {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': `public, max-age=${Math.floor(ttlSeconds)}`,
        'X-Og-Expires-At': String(expiresAt)
      }
    });

    const putPromise = Promise.resolve(edgeCache.put(request, response)).catch(() => {
      // Best-effort edge cache fill
    });

    if (options.waitUntil) {
      options.waitUntil(putPromise);
    }
  } catch {
    // Non-fatal
  }
}

/** Test-only helper to reset per-isolate memory cache between specs. */
export function clearOgMemoryCache(): void {
  memoryCache.clear();
}

/** Test-only helper to inspect current memory cache size. */
export function getOgMemoryCacheSize(): number {
  return memoryCache.size;
}
