import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
// Import from the dependency-free module — NOT $lib/utils/nostrRefs, whose
// import chain reaches $lib/nostr's module-scope NDK construction and
// crashes worker module init (500 on every request to this endpoint).
import { isValidEventId } from '$lib/utils/eventId';
import {
  fetchBatchCountsFromRelays,
  getCachedCounts,
  setCachedCounts,
  type EngagementCountData
} from '$lib/server/nostrCounts.server';

const MAX_BATCH_SIZE = 50;

interface BatchResponse {
  counts: Record<string, EngagementCountData>;
  cached: string[];
  fetched: string[];
  errors: string[];
}

export const POST: RequestHandler = async ({ request, platform }) => {
  let body: { eventIds?: string[] };

  try {
    body = await request.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const { eventIds } = body;

  if (!Array.isArray(eventIds) || eventIds.length === 0) {
    return json({ error: 'eventIds array is required' }, { status: 400 });
  }

  if (eventIds.length > MAX_BATCH_SIZE) {
    return json({ error: `Maximum batch size is ${MAX_BATCH_SIZE}` }, { status: 400 });
  }

  // Validate and deduplicate event IDs
  const validIds = Array.from(new Set(eventIds.filter(isValidEventId)));
  if (validIds.length === 0) {
    return json({ error: 'No valid event IDs provided' }, { status: 400 });
  }

  const kvCache = (platform?.env as any)?.COUNT_CACHE;
  const response: BatchResponse = {
    counts: {},
    cached: [],
    fetched: [],
    errors: []
  };

  const memoryMisses: string[] = [];

  // 1. Check bounded in-memory LRU cache synchronously
  for (const eventId of validIds) {
    const cached = getCachedCounts(eventId);
    if (cached) {
      response.counts[eventId] = cached;
      response.cached.push(eventId);
    } else {
      memoryMisses.push(eventId);
    }
  }

  // 2. Check Cloudflare KV cache in parallel for memory misses
  const toFetch: string[] = [];
  if (kvCache && memoryMisses.length > 0) {
    const kvResults = await Promise.allSettled(
      memoryMisses.map(async (eventId) => {
        const kvData = await kvCache.get(`counts:${eventId}`, 'json');
        return { eventId, kvData: kvData as EngagementCountData | null };
      })
    );
    for (let i = 0; i < memoryMisses.length; i++) {
      const eventId = memoryMisses[i];
      const result = kvResults[i];
      if (result.status === 'fulfilled' && result.value.kvData) {
        response.counts[eventId] = result.value.kvData;
        response.cached.push(eventId);
        setCachedCounts(eventId, result.value.kvData);
      } else {
        toFetch.push(eventId);
      }
    }
  } else {
    toFetch.push(...memoryMisses);
  }

  // 3. Fetch all remaining IDs multiplexed over 1 WebSocket per relay (2 sockets total)
  if (toFetch.length > 0) {
    try {
      const fetchedMap = await fetchBatchCountsFromRelays(toFetch);
      const kvWrites: Promise<unknown>[] = [];

      for (const eventId of toFetch) {
        const counts = fetchedMap.get(eventId) ?? {
          reactions: null,
          comments: null,
          reposts: null,
          zaps: null
        };
        response.counts[eventId] = counts;
        response.fetched.push(eventId);
        setCachedCounts(eventId, counts);

        if (kvCache) {
          kvWrites.push(
            kvCache.put(`counts:${eventId}`, JSON.stringify(counts), { expirationTtl: 300 })
          );
        }
      }

      if (kvWrites.length > 0) {
        await Promise.allSettled(kvWrites);
      }
    } catch {
      for (const eventId of toFetch) {
        response.errors.push(eventId);
        response.counts[eventId] = {
          reactions: null,
          comments: null,
          reposts: null,
          zaps: null
        };
      }
    }
  }

  return json(response, {
    headers: {
      'Cache-Control': 'public, max-age=30, stale-while-revalidate=60'
    }
  });
};

// Also support GET with query params for simpler use cases
export const GET: RequestHandler = async ({ url, platform }) => {
  const idsParam = url.searchParams.get('ids');

  if (!idsParam) {
    return json({ error: 'ids query parameter is required' }, { status: 400 });
  }

  const eventIds = idsParam
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id.length >= 32);

  if (eventIds.length === 0) {
    return json({ error: 'No valid event IDs provided' }, { status: 400 });
  }

  if (eventIds.length > MAX_BATCH_SIZE) {
    return json({ error: `Maximum batch size is ${MAX_BATCH_SIZE}` }, { status: 400 });
  }

  // Reuse POST logic by creating a mock request
  const mockRequest = new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ eventIds })
  });

  return POST({ request: mockRequest, platform, url } as any);
};
