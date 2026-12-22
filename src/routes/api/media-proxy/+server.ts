import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { env } from '$env/dynamic/private';
import { parsePublicUrl, fetchWithSsrfGuard, SsrfGuardError } from '$lib/urlGuard.server';
import { countRequest } from '$lib/rateCounter.server';
import { CF_ORIGINS } from '$lib/imageOptimizer';
import { MAX_REMOTE_IMAGE_BYTES, sniffImageMime } from '$lib/sidecar/imageSniff';

/**
 * Same-origin image proxy for Memeify remote-URL editing.
 *
 * When a user pastes an image URL from a host that does not send CORS
 * headers, the browser cannot read pixels into <canvas> or decode GIF
 * frames directly. This endpoint:
 * - restricts sources (and every redirect target) to approved public media hosts
 *   so DNS rebinding cannot reach private services on any deployment runtime,
 * - rate-limits per client IP via $lib/rateCounter.server (same D1 bucket pattern
 *   as the GIF proxy),
 * - bounds concurrent in-flight buffers and aggregate buffered bytes on the worker,
 * - caps each image at 25 MB while streaming, cancelling/aborting upstream early
 *   on rejected responses, and
 * - verifies magic bytes against JPEG, PNG, WebP, and GIF (never SVG/HTML).
 */

const FETCH_TIMEOUT_MS = 15_000;
const MEDIA_PROXY_PER_HOUR = 60;
const MEDIA_PROXY_PER_DAY = 300;
const MAX_CONCURRENT_PROXIES = 4;
const MAX_TOTAL_BUFFERED_BYTES = 32 * 1024 * 1024;

/** Approved public media hosts allowed through the server-side proxy fallback.
 *  CORS-enabled Blossom and Nostr servers are fetched directly by the browser
 *  without ever hitting this proxy. */
const APPROVED_EXACT_HOSTS: ReadonlySet<string> = new Set([
  ...CF_ORIGINS,
  'm.primal.net',
  'primal.b-cdn.net',
  'nostr.build',
  'image.nostr.build',
  'i.nostr.build',
  'v.nostr.build',
  'cdn.nostr.build',
  'pfp.nostr.build',
  'media.nostr.build',
  'blossom.nostr.build',
  'nostrcheck.me',
  'blossom.band',
  'blossom.oxtr.dev',
  'void.cat',
  'cdn.satellite.earth',
  'files.sovbit.host',
  'zap.cooking',
  'media.zap.cooking',
  'media.tenor.com',
  'c.tenor.com',
  'media.giphy.com',
  'i.giphy.com',
  'images.unsplash.com',
  'pbs.twimg.com',
  'i.redd.it',
  'preview.redd.it'
]);

const APPROVED_HOST_SUFFIXES = [
  '.nostr.build',
  '.blossom.band',
  '.nostrcheck.me',
  '.primal.net',
  '.zap.cooking',
  '.giphy.com',
  '.tenor.com'
];

function extraAllowedHosts(): ReadonlySet<string> {
  const raw = env.MEDIA_PROXY_ALLOWED_HOSTS;
  if (!raw) return new Set();
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

function isApprovedMediaHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (APPROVED_EXACT_HOSTS.has(host)) return true;
  if (APPROVED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length)) {
    return true;
  }
  return extraAllowedHosts().has(host);
}

const PROXY_LEASE_TTL_MS = FETCH_TIMEOUT_MS + 10_000;

interface ProxySlot {
  startedAt: number;
  bytes: number;
}

const activeSlots = new Map<symbol, ProxySlot>();

function sweepExpiredSlots(now = Date.now()): void {
  for (const [key, slot] of activeSlots) {
    if (now - slot.startedAt >= PROXY_LEASE_TTL_MS) {
      activeSlots.delete(key);
    }
  }
}

function currentBufferedBytes(): number {
  let total = 0;
  for (const slot of activeSlots.values()) total += slot.bytes;
  return total;
}

/** Test helper to inspect or reset in-flight worker concurrency accounting. */
export function __resetMediaProxyBudgetForTests(): void {
  activeSlots.clear();
}

async function readCappedBytes(
  response: Response,
  maxBytes: number,
  controller: AbortController,
  reserveBytes: (delta: number) => void
): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length') || '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    controller.abort();
    throw error(413, 'Image exceeds the 25 MB limit');
  }

  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      controller.abort();
      throw error(413, 'Image exceeds the 25 MB limit');
    }
    reserveBytes(buf.byteLength);
    return buf;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      const value = next.value;
      if (!value || !value.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        controller.abort();
        throw error(413, 'Image exceeds the 25 MB limit');
      }
      try {
        reserveBytes(value.byteLength);
      } catch (e) {
        await reader.cancel().catch(() => {});
        controller.abort();
        throw e;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 1) return chunks[0];
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  chunks.length = 0;
  return merged;
}

export const GET: RequestHandler = async ({ url, request, fetch, platform, getClientAddress }) => {
  // Block cross-site hotlinking of the proxy from third-party origins.
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    throw error(403, 'Cross-site requests are not allowed');
  }

  const target = url.searchParams.get('url');
  if (!target) throw error(400, 'Missing url parameter');

  const safe = parsePublicUrl(target);
  if (!safe.ok) throw error(400, safe.reason);

  if (!isApprovedMediaHost(safe.url.hostname)) {
    throw error(403, 'Media host is not allowed for proxying');
  }

  // Per-client rate limit before opening any upstream connection.
  let ip = '127.0.0.1';
  try {
    ip = getClientAddress();
  } catch {
    // Local dev / missing CF headers.
  }
  const refused = await countRequest(platform?.env?.SCHEDULER_DB, {
    ip,
    scope: 'media-proxy',
    perHour: MEDIA_PROXY_PER_HOUR,
    perDay: MEDIA_PROXY_PER_DAY
  });
  if (refused === 'unavailable') {
    throw error(503, 'Media proxy is busy. Try again soon.');
  }
  if (refused) {
    return new Response(JSON.stringify(refused), {
      status: 429,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Retry-After': String(refused.retryAfter)
      }
    });
  }

  // Bound concurrent in-flight proxy requests and buffered bytes on this worker.
  // Sweep any stale leases first so a client disconnect that skips `finally` on
  // Cloudflare Workers cannot permanently wedge the concurrency cap.
  sweepExpiredSlots();
  if (activeSlots.size >= MAX_CONCURRENT_PROXIES) {
    return new Response(JSON.stringify({ error: 'busy', message: 'Media proxy is busy' }), {
      status: 503,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Retry-After': '5'
      }
    });
  }

  const slotKey = Symbol('media-proxy');
  const slot: ProxySlot = { startedAt: Date.now(), bytes: 0 };
  activeSlots.set(slotKey, slot);
  const releaseSlot = () => {
    activeSlots.delete(slotKey);
  };

  const reserveBytes = (delta: number) => {
    sweepExpiredSlots();
    if (currentBufferedBytes() + delta > MAX_TOTAL_BUFFERED_BYTES) {
      throw error(503, 'Media proxy is temporarily at capacity');
    }
    slot.bytes += delta;
  };

  const controller = new AbortController();
  const onClientAbort = () => {
    controller.abort();
    releaseSlot();
  };
  if (request.signal?.aborted) {
    onClientAbort();
    throw error(499, 'Client closed request');
  }
  request.signal?.addEventListener('abort', onClientAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    let res: Response;
    try {
      ({ response: res } = await fetchWithSsrfGuard(
        safe.url.href,
        {
          signal: controller.signal,
          headers: {
            Accept: 'image/jpeg,image/png,image/webp,image/gif,*/*;q=0.1',
            'User-Agent': 'Mozilla/5.0 (compatible; ZapCookingBot/1.0; +https://zap.cooking)'
          }
        },
        {
          fetchImpl: fetch,
          validateUrl: (hopUrl) =>
            isApprovedMediaHost(hopUrl.hostname) ? null : 'Disallowed redirect host'
        }
      ));
    } catch (e) {
      controller.abort();
      if (e instanceof SsrfGuardError) {
        throw error(400, 'Disallowed redirect target');
      }
      if ((e as { name?: string })?.name === 'AbortError') {
        throw error(504, 'Timed out fetching image');
      }
      throw error(502, 'Could not fetch remote image');
    }

    let bytes: Uint8Array;
    try {
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        controller.abort();
        if (res.status === 404 || res.status === 410) {
          throw error(404, 'Remote image not found');
        }
        throw error(502, `Remote server returned ${res.status}`);
      }
      bytes = await readCappedBytes(res, MAX_REMOTE_IMAGE_BYTES, controller, reserveBytes);
    } catch (e) {
      controller.abort();
      if (e && typeof e === 'object' && 'status' in e) throw e;
      if ((e as { name?: string })?.name === 'AbortError') {
        throw error(504, 'Timed out reading image');
      }
      throw error(502, 'Could not read remote image');
    }

    const mime = sniffImageMime(bytes);
    if (!mime) {
      throw error(415, 'Only JPEG, PNG, WebP, and GIF images are supported');
    }

    return new Response(bytes as unknown as BodyInit, {
      status: 200,
      headers: {
        'Content-Type': mime,
        'Content-Length': String(bytes.byteLength),
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'",
        'Cache-Control': 'private, max-age=300'
      }
    });
  } finally {
    request.signal?.removeEventListener('abort', onClientAbort);
    clearTimeout(timer);
    releaseSlot();
  }
};
