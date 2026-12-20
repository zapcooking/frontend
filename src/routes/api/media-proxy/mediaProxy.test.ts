import { describe, it, expect, vi } from 'vitest';
import { GET } from './+server';
import { MAX_REMOTE_IMAGE_BYTES } from '$lib/sidecar/imageSniff';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const GIF_BYTES = new TextEncoder().encode('GIF89a\x01\x00\x01\x00');
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20
]);
const SVG_BYTES = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

function makeEvent(
  queryUrl: string | null,
  fetchImpl: typeof fetch,
  headers: Record<string, string> = { 'sec-fetch-site': 'same-origin' }
) {
  const reqUrl = new URL(
    queryUrl === null
      ? 'https://zap.cooking/api/media-proxy'
      : `https://zap.cooking/api/media-proxy?url=${encodeURIComponent(queryUrl)}`
  );
  return {
    url: reqUrl,
    request: new Request(reqUrl.toString(), { headers }),
    fetch: fetchImpl
  } as unknown as Parameters<typeof GET>[0];
}

async function expectHttpError(promise: Promise<unknown>, status: number) {
  let caught: unknown = null;
  try {
    await promise;
  } catch (e) {
    caught = e;
  }
  expect(caught, `Expected HTTP error ${status}, but request succeeded`).not.toBeNull();
  expect((caught as { status?: number }).status).toBe(status);
}

describe('/api/media-proxy', () => {
  it('rejects cross-site requests', async () => {
    const mockFetch = vi.fn();
    await expectHttpError(
      Promise.resolve(
        GET(makeEvent('https://example.com/a.png', mockFetch, { 'sec-fetch-site': 'cross-site' }))
      ),
      403
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('rejects missing or private/loopback URLs before fetching', async () => {
    const mockFetch = vi.fn();
    await expectHttpError(Promise.resolve(GET(makeEvent(null, mockFetch))), 400);
    await expectHttpError(
      Promise.resolve(GET(makeEvent('http://127.0.0.1/secret.png', mockFetch))),
      400
    );
    await expectHttpError(
      Promise.resolve(GET(makeEvent('http://169.254.169.254/latest/meta-data', mockFetch))),
      400
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('rejects redirects to private addresses', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'http://127.0.0.1/internal.png' }
      })
    );
    await expectHttpError(
      Promise.resolve(GET(makeEvent('https://example.com/bounce.png', mockFetch))),
      400
    );
  });

  it('proxies valid PNG, JPEG, GIF, and WebP images with sniffed MIME and hardened headers', async () => {
    const cases: [Uint8Array, string][] = [
      [PNG_BYTES, 'image/png'],
      [JPEG_BYTES, 'image/jpeg'],
      [GIF_BYTES, 'image/gif'],
      [WEBP_BYTES, 'image/webp']
    ];
    for (const [bytes, expectedMime] of cases) {
      // Upstream claims application/octet-stream — proxy still sniffs canonical MIME.
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(bytes as unknown as BodyInit, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' }
        })
      );
      const res = await GET(makeEvent('https://cdn.example.com/pic', mockFetch));
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe(expectedMime);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('content-security-policy')).toBe("default-src 'none'");
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
    }
  });

  it('rejects SVG/HTML even if upstream spoofs Content-Type: image/png', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(SVG_BYTES as unknown as BodyInit, {
        status: 200,
        headers: { 'content-type': 'image/png' }
      })
    );
    await expectHttpError(
      Promise.resolve(GET(makeEvent('https://example.com/evil.png', mockFetch))),
      415
    );
  });

  it('rejects images whose declared Content-Length exceeds 25 MB', async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(PNG_BYTES as unknown as BodyInit, {
        status: 200,
        headers: { 'content-length': String(MAX_REMOTE_IMAGE_BYTES + 1) }
      })
    );
    await expectHttpError(
      Promise.resolve(GET(makeEvent('https://example.com/huge.png', mockFetch))),
      413
    );
  });

  it('rejects chunked responses whose streamed body exceeds 25 MB', async () => {
    const chunk = new Uint8Array(5 * 1024 * 1024);
    chunk.set(PNG_BYTES, 0);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 6) {
          controller.close();
          return;
        }
        sent++;
        controller.enqueue(chunk);
      }
    });
    const mockFetch = vi.fn().mockResolvedValue(new Response(stream, { status: 200 }));
    await expectHttpError(
      Promise.resolve(GET(makeEvent('https://example.com/chunked-huge.png', mockFetch))),
      413
    );
  });
});
