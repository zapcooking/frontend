import { describe, it, expect, vi } from 'vitest';
import { sniffImageMime, MAX_REMOTE_IMAGE_BYTES } from './imageSniff';
import {
  filenameFromUrl,
  isRemoteMemeableSlot,
  fetchRemoteImageForMemeify
} from './remoteImage';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const GIF_BYTES = new TextEncoder().encode('GIF89a\x01\x00\x01\x00');
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50
]);

describe('sniffImageMime', () => {
  it('recognizes JPEG, PNG, GIF, and WebP from magic bytes', () => {
    expect(sniffImageMime(JPEG_BYTES)).toBe('image/jpeg');
    expect(sniffImageMime(PNG_BYTES)).toBe('image/png');
    expect(sniffImageMime(GIF_BYTES)).toBe('image/gif');
    expect(sniffImageMime(WEBP_BYTES)).toBe('image/webp');
  });

  it('rejects SVG, HTML, and truncated payloads', () => {
    expect(sniffImageMime(new TextEncoder().encode('<svg></svg>'))).toBeNull();
    expect(sniffImageMime(new TextEncoder().encode('<html></html>'))).toBeNull();
    expect(sniffImageMime(new Uint8Array([0xff, 0xd8]))).toBeNull();
  });
});

describe('isRemoteMemeableSlot', () => {
  it('accepts non-video http(s) URL slots without localId or quote', () => {
    expect(isRemoteMemeableSlot({ url: 'https://example.com/photo.jpg', isVideo: false })).toBe(true);
    expect(isRemoteMemeableSlot({ url: 'http://cdn.example.com/a.gif' })).toBe(true);
  });

  it('excludes videos, quotes, staged slots, and non-http URLs', () => {
    expect(isRemoteMemeableSlot({ url: 'https://example.com/clip.mp4', isVideo: true })).toBe(false);
    expect(isRemoteMemeableSlot({ quote: 'nostr:nevent1abc' })).toBe(false);
    expect(isRemoteMemeableSlot({ localId: 'loc-1', mime: 'image/png' })).toBe(false);
    expect(isRemoteMemeableSlot({ url: 'blob:https://zap.cooking/123' })).toBe(false);
    expect(isRemoteMemeableSlot(null)).toBe(false);
  });
});

describe('filenameFromUrl', () => {
  it('extracts a clean stem and matches the sniffed extension', () => {
    expect(filenameFromUrl('https://cdn.example.com/path/my%20photo.jpeg?w=800', 'image/jpeg')).toBe(
      'my-photo.jpg'
    );
    expect(filenameFromUrl('https://cdn.example.com/hash12345', 'image/webp')).toBe('hash12345.webp');
    expect(filenameFromUrl('https://cdn.example.com/', 'image/gif')).toBe('image.gif');
  });
});

describe('fetchRemoteImageForMemeify', () => {
  it('uses direct CORS fetch without calling the proxy when the host allows CORS', async () => {
    const mockFetch = vi.fn().mockResolvedValueOnce(
      new Response(PNG_BYTES as unknown as BodyInit, {
        status: 200,
        headers: { 'content-type': 'image/png' }
      })
    );
    const res = await fetchRemoteImageForMemeify('https://blossom.example/pic.png', {
      fetchImpl: mockFetch
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][0]).toBe('https://blossom.example/pic.png');
    expect(res.mime).toBe('image/png');
    expect(res.name).toBe('pic.png');
    expect(res.file.type).toBe('image/png');
  });

  it('falls back to /api/media-proxy when direct CORS fetch fails', async () => {
    const mockFetch = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(
        new Response(GIF_BYTES as unknown as BodyInit, {
          status: 200,
          headers: { 'content-type': 'image/gif' }
        })
      );
    const res = await fetchRemoteImageForMemeify('https://nocors.example/reaction.gif', {
      fetchImpl: mockFetch
    });
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls[1][0]).toBe(
      '/api/media-proxy?url=https%3A%2F%2Fnocors.example%2Freaction.gif'
    );
    expect(res.mime).toBe('image/gif');
    expect(res.name).toBe('reaction.gif');
  });

  it('does not retry via proxy when a direct 200 response is an unsupported format or oversize', async () => {
    const svgFetch = vi.fn().mockResolvedValueOnce(
      new Response('<svg></svg>', { status: 200, headers: { 'content-type': 'image/svg+xml' } })
    );
    await expect(
      fetchRemoteImageForMemeify('https://example.com/vector.svg', { fetchImpl: svgFetch })
    ).rejects.toThrow(/JPEG, PNG, WebP, and GIF/);
    expect(svgFetch).toHaveBeenCalledTimes(1);

    const bigFetch = vi.fn().mockResolvedValueOnce(
      new Response(PNG_BYTES as unknown as BodyInit, {
        status: 200,
        headers: { 'content-length': String(MAX_REMOTE_IMAGE_BYTES + 1) }
      })
    );
    await expect(
      fetchRemoteImageForMemeify('https://example.com/giant.png', { fetchImpl: bigFetch })
    ).rejects.toThrow(/25 MB/);
    expect(bigFetch).toHaveBeenCalledTimes(1);
  });

  it('surfaces clear error messages from proxy 413 and 415 statuses', async () => {
    const fetch415 = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('CORS'))
      .mockResolvedValueOnce(new Response('Unsupported', { status: 415 }));
    await expect(
      fetchRemoteImageForMemeify('https://example.com/file.avif', { fetchImpl: fetch415 })
    ).rejects.toThrow(/JPEG, PNG, WebP, and GIF/);

    const fetch413 = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('CORS'))
      .mockResolvedValueOnce(new Response('Too large', { status: 413 }));
    await expect(
      fetchRemoteImageForMemeify('https://example.com/huge.jpg', { fetchImpl: fetch413 })
    ).rejects.toThrow(/25 MB/);
  });

  it('cancels direct chunked responses as soon as streamed bytes exceed 25 MB', async () => {
    const chunk = new Uint8Array(6 * 1024 * 1024);
    chunk.set(PNG_BYTES, 0);
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      }
    });
    const mockFetch = vi.fn().mockResolvedValueOnce(new Response(stream, { status: 200 }));
    await expect(
      fetchRemoteImageForMemeify('https://blossom.example/stream.png', { fetchImpl: mockFetch })
    ).rejects.toThrow(/25 MB/);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThanOrEqual(6);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
