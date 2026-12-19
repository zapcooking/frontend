import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildOgCacheKey,
  clearOgMemoryCache,
  DEFAULT_OG_TTL_SECONDS,
  getCachedOgTagBlock,
  getOgMemoryCacheSize,
  MAX_OG_CACHE_ENTRIES,
  putCachedOgTagBlock,
  type EdgeCacheLike
} from './ogEdgeCache.server';

function createMockEdgeCache(): EdgeCacheLike & { store: Map<string, Response> } {
  const store = new Map<string, Response>();
  return {
    store,
    async match(request: Request) {
      const hit = store.get(request.url);
      return hit ? hit.clone() : undefined;
    },
    async put(request: Request, response: Response) {
      store.set(request.url, response.clone());
    }
  };
}

describe('ogEdgeCache.server', () => {
  beforeEach(() => {
    clearOgMemoryCache();
  });

  it('normalizes trailing slashes and scopes keys by origin', () => {
    const a = buildOgCacheKey('https://zap.cooking', '/recipe/naddr1abc');
    const b = buildOgCacheKey('https://zap.cooking', '/recipe/naddr1abc/');
    const preview = buildOgCacheKey('https://preview.zap.cooking', '/recipe/naddr1abc');

    expect(a).toBe(b);
    expect(a).not.toBe(preview);
  });

  it('returns in-memory cache hits within TTL and expires entries past TTL', async () => {
    const now = 1_700_000_000_000;
    const tagBlock = '<title>Tacos - zap.cooking</title>';

    putCachedOgTagBlock('https://zap.cooking', '/recipe/tacos', tagBlock, 60, {
      now,
      edgeCache: null
    });

    const hit = await getCachedOgTagBlock('https://zap.cooking', '/recipe/tacos', {
      now: now + 30_000,
      edgeCache: null
    });
    expect(hit).toBe(tagBlock);

    const expired = await getCachedOgTagBlock('https://zap.cooking', '/recipe/tacos', {
      now: now + 60_000,
      edgeCache: null
    });
    expect(expired).toBeNull();
    expect(getOgMemoryCacheSize()).toBe(0);
  });

  it('evicts least-recently-used entries beyond MAX_OG_CACHE_ENTRIES', async () => {
    const now = 1_700_000_000_000;

    for (let i = 0; i < MAX_OG_CACHE_ENTRIES; i++) {
      putCachedOgTagBlock('https://zap.cooking', `/recipe/r-${i}`, `<title>${i}</title>`, 600, {
        now,
        edgeCache: null
      });
    }
    expect(getOgMemoryCacheSize()).toBe(MAX_OG_CACHE_ENTRIES);

    // Touch r-0 so r-1 becomes the oldest entry
    expect(
      await getCachedOgTagBlock('https://zap.cooking', '/recipe/r-0', {
        now: now + 1,
        edgeCache: null
      })
    ).toBe('<title>0</title>');

    // Insert one more entry -> r-1 should be evicted, r-0 preserved
    putCachedOgTagBlock('https://zap.cooking', '/recipe/r-new', '<title>new</title>', 600, {
      now: now + 2,
      edgeCache: null
    });

    expect(getOgMemoryCacheSize()).toBe(MAX_OG_CACHE_ENTRIES);
    expect(
      await getCachedOgTagBlock('https://zap.cooking', '/recipe/r-1', {
        now: now + 3,
        edgeCache: null
      })
    ).toBeNull();
    expect(
      await getCachedOgTagBlock('https://zap.cooking', '/recipe/r-0', {
        now: now + 3,
        edgeCache: null
      })
    ).toBe('<title>0</title>');
  });

  it('writes through to Cloudflare caches.default via waitUntil and backfills memory on cold isolate hit', async () => {
    const now = 1_700_000_000_000;
    const edgeCache = createMockEdgeCache();
    const waitUntilPromises: Promise<unknown>[] = [];
    const waitUntil = vi.fn((p: Promise<unknown>) => {
      waitUntilPromises.push(p);
    });

    const tagBlock = '<title>Ramen - zap.cooking</title>';
    putCachedOgTagBlock('https://zap.cooking', '/recipe/ramen', tagBlock, 120, {
      now,
      edgeCache,
      waitUntil
    });

    expect(waitUntil).toHaveBeenCalledTimes(1);
    await Promise.all(waitUntilPromises);

    const key = buildOgCacheKey('https://zap.cooking', '/recipe/ramen');
    const stored = edgeCache.store.get(key);
    expect(stored?.headers.get('cache-control')).toBe('public, max-age=120');

    // Simulate cold isolate by clearing memory cache
    clearOgMemoryCache();
    expect(getOgMemoryCacheSize()).toBe(0);

    const hit = await getCachedOgTagBlock('https://zap.cooking', '/recipe/ramen', {
      now: now + 10_000,
      edgeCache
    });
    expect(hit).toBe(tagBlock);
    expect(getOgMemoryCacheSize()).toBe(1);

    // Backfilled entry should honor the original 120s expiry (not DEFAULT_OG_TTL_SECONDS)
    expect(
      await getCachedOgTagBlock('https://zap.cooking', '/recipe/ramen', {
        now: now + 121_000,
        edgeCache: null
      })
    ).toBeNull();
  });

  it('degrades gracefully when edgeCache throws and never caches empty strings', async () => {
    const brokenEdgeCache: EdgeCacheLike = {
      match: vi.fn().mockRejectedValue(new Error('edge unavailable')),
      put: vi.fn().mockRejectedValue(new Error('edge unavailable'))
    };

    putCachedOgTagBlock('https://zap.cooking', '/recipe/empty', '', DEFAULT_OG_TTL_SECONDS, {
      edgeCache: brokenEdgeCache
    });
    expect(getOgMemoryCacheSize()).toBe(0);

    expect(
      await getCachedOgTagBlock('https://zap.cooking', '/recipe/missing', {
        edgeCache: brokenEdgeCache
      })
    ).toBeNull();

    // Put should not throw even if edgeCache.put rejects
    expect(() =>
      putCachedOgTagBlock('https://zap.cooking', '/recipe/ok', '<title>OK</title>', 60, {
        edgeCache: brokenEdgeCache
      })
    ).not.toThrow();
  });
});
