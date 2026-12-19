/**
 * Server-side Nostr NIP-45 COUNT query engine for /api/counts/* endpoints.
 *
 * Designed for Cloudflare Workers:
 * - Zero NDK imports (safe at worker module init).
 * - Multiplexes all COUNT frames for a batch over ONE WebSocket per relay
 *   (2 sockets total for up to 50 events instead of 400+ sockets).
 * - Always closes WebSockets on completion, error, or timeout.
 * - Merges relay responses with Math.max so a 0 from an incomplete relay
 *   never masks a higher count from a better-indexed relay.
 * - Bounded in-memory LRU cache (no module-level setInterval).
 */

export interface EngagementCountData {
  reactions: number | null;
  comments: number | null;
  reposts: number | null;
  zaps: number | null;
}

export interface CountCacheEntry {
  data: EngagementCountData;
  timestamp: number;
}

// Both relays verified answering NIP-45 COUNT.
export const COUNT_RELAYS: readonly string[] = [
  'wss://relay.nostr.net',
  'wss://nos.lol'
];

export const COUNT_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const MAX_COUNT_CACHE_ENTRIES = 1000;
const FULL_EVENT_FALLBACK_LIMIT = 500;

type CountField = keyof EngagementCountData;

interface CountQuerySpec {
  subId: string;
  eventId: string;
  field: CountField;
  filter: Record<string, unknown>;
}

const KIND_FOR_FIELD: Array<{ field: CountField; kind: number }> = [
  { field: 'reactions', kind: 7 },
  { field: 'comments', kind: 1 },
  { field: 'reposts', kind: 6 },
  { field: 'zaps', kind: 9735 }
];

// Bounded LRU cache keyed by `counts:${eventId}`
const memoryCache = new Map<string, CountCacheEntry>();

export function getCachedCounts(eventId: string, now = Date.now()): EngagementCountData | null {
  const key = `counts:${eventId}`;
  const entry = memoryCache.get(key);
  if (!entry) return null;
  if (now - entry.timestamp >= COUNT_CACHE_TTL_MS) {
    memoryCache.delete(key);
    return null;
  }
  // Refresh LRU recency
  memoryCache.delete(key);
  memoryCache.set(key, entry);
  return entry.data;
}

export function setCachedCounts(eventId: string, data: EngagementCountData, now = Date.now()): void {
  const key = `counts:${eventId}`;
  memoryCache.delete(key);
  memoryCache.set(key, { data, timestamp: now });
  while (memoryCache.size > MAX_COUNT_CACHE_ENTRIES) {
    const oldestKey = memoryCache.keys().next().value;
    if (oldestKey === undefined) break;
    memoryCache.delete(oldestKey);
  }
}

export function clearCountMemoryCache(): void {
  memoryCache.clear();
}

export function getCountMemoryCacheSize(): number {
  return memoryCache.size;
}

function safeCloseWebSocket(ws: WebSocket | null): void {
  if (!ws) return;
  try {
    ws.close();
  } catch {
    // Ignore close errors on already-closed sockets
  }
}

/**
 * Multiplex a batch of NIP-45 COUNT queries over a single WebSocket connection to one relay.
 */
export function queryRelayCountsMultiplexed(
  relayUrl: string,
  queries: CountQuerySpec[],
  timeoutMs = 2500,
  WebSocketCtor: typeof WebSocket = WebSocket
): Promise<Map<string, number | null>> {
  const results = new Map<string, number | null>();
  if (queries.length === 0) return Promise.resolve(results);

  return new Promise((resolve) => {
    let settled = false;
    let ws: WebSocket | null = null;
    const pending = new Set(queries.map((q) => q.subId));

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      safeCloseWebSocket(ws);
      resolve(results);
    };

    const timeoutId = setTimeout(finish, timeoutMs);

    try {
      ws = new WebSocketCtor(relayUrl);

      ws.addEventListener('open', () => {
        if (settled || !ws) return;
        try {
          for (const q of queries) {
            ws.send(JSON.stringify(['COUNT', q.subId, q.filter]));
          }
        } catch {
          finish();
        }
      });

      ws.addEventListener('message', (event) => {
        if (settled) return;
        try {
          const data = JSON.parse(event.data as string);
          if (!Array.isArray(data) || data.length < 2) return;
          const [type, subId, payload] = data;
          if (typeof subId !== 'string' || !pending.has(subId)) return;

          if (type === 'COUNT' && typeof payload?.count === 'number') {
            results.set(subId, payload.count);
            pending.delete(subId);
          } else if (type === 'CLOSED') {
            results.set(subId, null);
            pending.delete(subId);
          }

          if (pending.size === 0) {
            finish();
          }
        } catch {
          // Ignore malformed relay frames
        }
      });

      ws.addEventListener('error', finish);
      ws.addEventListener('close', finish);
    } catch {
      finish();
    }
  });
}

/**
 * Bounded full-event REQ fallback over a single WebSocket for queries where
 * every NIP-45 relay returned null (e.g. relay doesn't support NIP-45).
 */
export function fallbackCountViaFullEventsMultiplexed(
  relayUrl: string,
  queries: CountQuerySpec[],
  timeoutMs = 3000,
  WebSocketCtor: typeof WebSocket = WebSocket
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (queries.length === 0) return Promise.resolve(counts);

  return new Promise((resolve) => {
    let settled = false;
    let ws: WebSocket | null = null;
    const pending = new Set(queries.map((q) => q.subId));
    const seenPerSub = new Map<string, Set<string>>();

    for (const q of queries) {
      counts.set(q.subId, 0);
      seenPerSub.set(q.subId, new Set());
    }

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutId);
      safeCloseWebSocket(ws);
      resolve(counts);
    };

    const timeoutId = setTimeout(finish, timeoutMs);

    try {
      ws = new WebSocketCtor(relayUrl);

      ws.addEventListener('open', () => {
        if (settled || !ws) return;
        try {
          for (const q of queries) {
            ws.send(
              JSON.stringify([
                'REQ',
                q.subId,
                { ...q.filter, limit: FULL_EVENT_FALLBACK_LIMIT }
              ])
            );
          }
        } catch {
          finish();
        }
      });

      ws.addEventListener('message', (event) => {
        if (settled) return;
        try {
          const data = JSON.parse(event.data as string);
          if (!Array.isArray(data) || data.length < 2) return;
          const [type, subId, payload] = data;
          if (typeof subId !== 'string' || !pending.has(subId)) return;

          if (type === 'EVENT') {
            const eventId = typeof payload?.id === 'string' ? payload.id : null;
            const seen = seenPerSub.get(subId)!;
            if (!eventId || !seen.has(eventId)) {
              if (eventId) seen.add(eventId);
              counts.set(subId, (counts.get(subId) ?? 0) + 1);
            }
          } else if (type === 'EOSE' || type === 'CLOSED') {
            pending.delete(subId);
            try {
              ws?.send(JSON.stringify(['CLOSE', subId]));
            } catch {
              // Ignore
            }
            if (pending.size === 0) {
              finish();
            }
          }
        } catch {
          // Ignore malformed relay frames
        }
      });

      ws.addEventListener('error', finish);
      ws.addEventListener('close', finish);
    } catch {
      finish();
    }
  });
}

/**
 * Fetch engagement counts for a batch of event IDs using 1 WebSocket per relay.
 * Non-null counts across relays are merged using Math.max so a 0 from one relay
 * never hides engagement indexed by another relay.
 */
export async function fetchBatchCountsFromRelays(
  eventIds: string[],
  options: {
    relays?: readonly string[];
    timeoutMs?: number;
    fallbackTimeoutMs?: number;
    WebSocketCtor?: typeof WebSocket;
  } = {}
): Promise<Map<string, EngagementCountData>> {
  const uniqueIds = Array.from(new Set(eventIds));
  const output = new Map<string, EngagementCountData>();
  if (uniqueIds.length === 0) return output;

  const relays = options.relays ?? COUNT_RELAYS;
  const timeoutMs = options.timeoutMs ?? 2500;
  const fallbackTimeoutMs = options.fallbackTimeoutMs ?? 3000;
  const WebSocketCtor = options.WebSocketCtor ?? WebSocket;

  const queries: CountQuerySpec[] = [];
  for (let i = 0; i < uniqueIds.length; i++) {
    const eventId = uniqueIds[i];
    output.set(eventId, { reactions: null, comments: null, reposts: null, zaps: null });
    for (const { field, kind } of KIND_FOR_FIELD) {
      queries.push({
        subId: `c${i}_${kind}`,
        eventId,
        field,
        filter: { kinds: [kind], '#e': [eventId] }
      });
    }
  }

  // Query all relays in parallel — 1 WebSocket per relay regardless of batch size
  const relayMaps = await Promise.all(
    relays.map((relay) => queryRelayCountsMultiplexed(relay, queries, timeoutMs, WebSocketCtor))
  );

  const missingQueries: CountQuerySpec[] = [];

  for (const q of queries) {
    let best: number | null = null;
    for (const map of relayMaps) {
      const val = map.get(q.subId);
      if (typeof val === 'number') {
        best = best === null ? val : Math.max(best, val);
      }
    }
    if (best !== null) {
      output.get(q.eventId)![q.field] = best;
    } else {
      missingQueries.push(q);
    }
  }

  // Bounded REQ fallback only for queries where EVERY relay failed to answer COUNT
  if (missingQueries.length > 0 && relays.length > 0) {
    const fallbackMap = await fallbackCountViaFullEventsMultiplexed(
      relays[0],
      missingQueries,
      fallbackTimeoutMs,
      WebSocketCtor
    );
    for (const q of missingQueries) {
      const count = fallbackMap.get(q.subId);
      if (typeof count === 'number') {
        output.get(q.eventId)![q.field] = count;
      }
    }
  }

  return output;
}

export async function fetchSingleEventCounts(
  eventId: string,
  options?: Parameters<typeof fetchBatchCountsFromRelays>[1]
): Promise<EngagementCountData> {
  const map = await fetchBatchCountsFromRelays([eventId], options);
  return (
    map.get(eventId) ?? {
      reactions: null,
      comments: null,
      reposts: null,
      zaps: null
    }
  );
}
