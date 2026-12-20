import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { parsePublicUrl, fetchWithSsrfGuard, SsrfGuardError } from '$lib/urlGuard.server';
import { MAX_REMOTE_IMAGE_BYTES, sniffImageMime } from '$lib/sidecar/imageSniff';

/**
 * Same-origin image proxy for Memeify remote-URL editing.
 *
 * When a user pastes an image URL from a host that does not send CORS
 * headers, the browser cannot read pixels into <canvas> or decode GIF
 * frames directly. This endpoint fetches the image server-side behind
 * $lib/urlGuard.server (SSRF + manual redirect revalidation), caps size
 * at 25 MB while streaming, and verifies magic bytes against the four
 * formats Memeify supports (JPEG, PNG, WebP, GIF — never SVG/HTML).
 */

const FETCH_TIMEOUT_MS = 15_000;

async function readCappedBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length') || '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw error(413, 'Image exceeds the 25 MB limit');
  }

  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) throw error(413, 'Image exceeds the 25 MB limit');
    return buf;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      const value = next.value;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw error(413, 'Image exceeds the 25 MB limit');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export const GET: RequestHandler = async ({ url, request, fetch }) => {
  // Block cross-site hotlinking of the proxy from third-party origins.
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    throw error(403, 'Cross-site requests are not allowed');
  }

  const target = url.searchParams.get('url');
  if (!target) throw error(400, 'Missing url parameter');

  const safe = parsePublicUrl(target);
  if (!safe.ok) throw error(400, safe.reason);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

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
      { fetchImpl: fetch }
    ));
  } catch (e) {
    clearTimeout(timer);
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
      if (res.status === 404 || res.status === 410) {
        throw error(404, 'Remote image not found');
      }
      throw error(502, `Remote server returned ${res.status}`);
    }
    bytes = await readCappedBytes(res, MAX_REMOTE_IMAGE_BYTES);
  } catch (e) {
    if (e && typeof e === 'object' && 'status' in e) throw e;
    if ((e as { name?: string })?.name === 'AbortError') {
      throw error(504, 'Timed out reading image');
    }
    throw error(502, 'Could not read remote image');
  } finally {
    clearTimeout(timer);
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
};
