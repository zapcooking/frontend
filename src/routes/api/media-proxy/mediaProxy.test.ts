import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GET, __resetMediaProxyBudgetForTests } from './+server';
import { MAX_REMOTE_IMAGE_BYTES } from '$lib/sidecar/imageSniff';

const rateCounterMock = vi.hoisted(() => ({
  countRequest: vi.fn(async () => null as null | 'unavailable' | { error: 'rate_limited'; retryAfter: number; scope: 'per-hour' | 'per-day' })
}));
vi.mock('$lib/rateCounter.server', () => rateCounterMock);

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
    fetch: fetchImpl,
    platform: { env: {} },
    getClientAddress: () => '203.0.113.10'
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
  beforeEach(() => {
    __resetMediaProxyBudgetForTests();
    rateCounterMock.countRequest.mockReset().mockResolvedValue(null);
  });

  it('rejects cross-site requests', async () => {
    const mockFetch = vi.fn();
    await expectHttpError(
      Promise.resolve(
        GET(makeEvent('https://image.nostr.build/a.png', mockFetch, { 'sec-fetch-site': 'cross-site' }))
      ),
      403
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('rejects missing, private/loopback, or unapproved hosts before fetching', async () => {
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
    await expectHttpError(
      Promise.resolve(GET(makeEvent('https://unapproved.example.com/rebind.png', mockFetch))),
      403
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('rejects redirects to private addresses or unapproved hosts', async () => {
    const mockPrivateRedirect = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'http://127.0.0.1/internal.png' }
      })
    );
    await expectHttpError(
      Promise.resolve(GET(makeEvent('https://image.nostr.build/bounce.png', mockPrivateRedirect))),
      400
    );

    const mockUnapprovedRedirect = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'https://evil-rebind.example.com/internal.png' }
      })
    );
    await expectHttpError(
      Promise.resolve(GET(makeEvent('https://image.nostr.build/bounce2.png', mockUnapprovedRedirect))),
      400
    );
    expect(mockUnapprovedRedirect).toHaveBeenCalledTimes(1);
  });

  it('enforces per-client rate limiting before fetching', async () => {
    rateCounterMock.countRequest.mockResolvedValue({
      error: 'rate_limited',
      retryAfter: 3600,
      scope: 'per-hour'
    });
    const mockFetch = vi.fn();
    const res = await GET(makeEvent('https://image.nostr.build/a.png', mockFetch));
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('3600');
    expect(mockFetch).not.toHaveBeenCalled();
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
      const res = await GET(makeEvent('https://image.nostr.build/pic', mockFetch));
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
      Promise.resolve(GET(makeEvent('https://image.nostr.build/evil.png', mockFetch))),
      415
    );
  });

  it('cancels body and aborts signal on non-OK and declared oversize responses', async () => {
    let nonOkAborted = false;
    let nonOkCancelled = false;
    const nonOkStream = new ReadableStream<Uint8Array>({
      cancel() {
        nonOkCancelled = true;
      }
    });
    const mockNonOk = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => {
        nonOkAborted = true;
      });
      return Promise.resolve(new Response(nonOkStream, { status: 500 }));
    });
    await expectHttpError(
      Promise.resolve(GET(makeEvent('https://image.nostr.build/fail.png', mockNonOk))),
      502
    );
    expect(nonOkCancelled).toBe(true);
    expect(nonOkAborted).toBe(true);

    let bigAborted = false;
    let bigCancelled = false;
    const bigStream = new ReadableStream<Uint8Array>({
      cancel() {
        bigCancelled = true;
      }
    });
    const mockBig = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => {
        bigAborted = true;
      });
      return Promise.resolve(
        new Response(bigStream, {
          status: 200,
          headers: { 'content-length': String(MAX_REMOTE_IMAGE_BYTES + 1) }
        })
      );
    });
    await expectHttpError(
      Promise.resolve(GET(makeEvent('https://image.nostr.build/huge.png', mockBig))),
      413
    );
    expect(bigCancelled).toBe(true);
    expect(bigAborted).toBe(true);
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
      Promise.resolve(GET(makeEvent('https://image.nostr.build/chunked-huge.png', mockFetch))),
      413
    );
  });

  it('rejects excess concurrent proxy requests with 503', async () => {
    const resolvers: (() => void)[] = [];
    const slowFetch = vi.fn().mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(() =>
            resolve(
              new Response(PNG_BYTES as unknown as BodyInit, {
                status: 200,
                headers: { 'content-type': 'image/png' }
              })
            )
          );
        })
    );
    const inFlight = Array.from({ length: 4 }, (_, i) =>
      GET(makeEvent(`https://image.nostr.build/p${i}.png`, slowFetch))
    );
    // Allow the 4 requests to enter fetch
    await Promise.resolve();
    await Promise.resolve();
    const fifth = await GET(makeEvent('https://image.nostr.build/p5.png', slowFetch));
    expect(fifth.status).toBe(503);
    expect(fifth.headers.get('retry-after')).toBe('5');

    resolvers.forEach((r) => r());
    const results = await Promise.all(inFlight);
    expect(results.every((r) => r.status === 200)).toBe(true);
  });

  it('releases slot on client abort and expires stale leases so the proxy never wedges at 503', async () => {
    vi.useFakeTimers();
    try {
      const neverFetch = vi.fn().mockImplementation(
        () => new Promise<Response>(() => {})
      );
      // 4 requests hang without resolving (simulating dropped CF Worker handlers)
      for (let i = 0; i < 4; i++) {
        void GET(makeEvent(`https://image.nostr.build/stuck${i}.png`, neverFetch));
      }
      await Promise.resolve();
      await Promise.resolve();

      const busy = await GET(makeEvent('https://image.nostr.build/next.png', neverFetch));
      expect(busy.status).toBe(503);

      // Advance past the 25s lease TTL — stale slots expire automatically
      vi.advanceTimersByTime(26_000);

      const okFetch = vi.fn().mockResolvedValue(
        new Response(PNG_BYTES as unknown as BodyInit, {
          status: 200,
          headers: { 'content-type': 'image/png' }
        })
      );
      const recovered = await GET(makeEvent('https://image.nostr.build/recovered.png', okFetch));
      expect(recovered.status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });
});
