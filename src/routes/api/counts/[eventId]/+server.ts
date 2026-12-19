import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { isValidEventId } from '$lib/utils/eventId';
import {
  fetchSingleEventCounts,
  getCachedCounts,
  setCachedCounts,
  type EngagementCountData
} from '$lib/server/nostrCounts.server';

interface SingleCountResponse extends EngagementCountData {
  source: 'nip45' | 'cache' | 'error';
  timestamp: number;
}

export const GET: RequestHandler = async ({ params, platform }) => {
  const { eventId } = params;

  if (!isValidEventId(eventId)) {
    return json({ error: 'Invalid event ID' }, { status: 400 });
  }

  const kvCache = (platform?.env as any)?.COUNT_CACHE;
  const cacheKey = `counts:${eventId}`;

  // 1. Check bounded in-memory LRU cache
  const cached = getCachedCounts(eventId);
  if (cached) {
    const body: SingleCountResponse = {
      ...cached,
      source: 'cache',
      timestamp: Date.now()
    };
    return json(body, {
      headers: {
        'Cache-Control': 'public, max-age=60, stale-while-revalidate=300',
        'X-Cache': 'HIT'
      }
    });
  }

  // 2. Check Cloudflare KV cache
  if (kvCache) {
    try {
      const kvData = (await kvCache.get(cacheKey, 'json')) as EngagementCountData | null;
      if (kvData) {
        const normalized: EngagementCountData = {
          reactions: kvData.reactions ?? null,
          comments: kvData.comments ?? null,
          reposts: kvData.reposts ?? null,
          zaps: kvData.zaps ?? null
        };
        setCachedCounts(eventId, normalized);
        const body: SingleCountResponse = {
          ...normalized,
          source: 'cache',
          timestamp: Date.now()
        };
        return json(body, {
          headers: {
            'Cache-Control': 'public, max-age=60, stale-while-revalidate=300',
            'X-Cache': 'HIT-KV'
          }
        });
      }
    } catch (err) {
      console.error('[CountCache] KV read error:', err);
    }
  }

  try {
    // 3. Fetch fresh counts multiplexed over verified NIP-45 relays (1 socket per relay)
    const counts = await fetchSingleEventCounts(eventId);
    setCachedCounts(eventId, counts);

    if (kvCache) {
      try {
        await kvCache.put(cacheKey, JSON.stringify(counts), {
          expirationTtl: 300 // 5 minutes in KV
        });
      } catch (err) {
        console.error('[CountCache] KV write error:', err);
      }
    }

    const body: SingleCountResponse = {
      ...counts,
      source: 'nip45',
      timestamp: Date.now()
    };

    return json(body, {
      headers: {
        'Cache-Control': 'public, max-age=60, stale-while-revalidate=300',
        'X-Cache': 'MISS'
      }
    });
  } catch (err) {
    console.error('[Counts API] Error fetching counts:', err);
    const body: SingleCountResponse = {
      reactions: null,
      comments: null,
      reposts: null,
      zaps: null,
      source: 'error',
      timestamp: Date.now()
    };
    return json(body, {
      status: 200,
      headers: {
        'Cache-Control': 'no-cache'
      }
    });
  }
};
