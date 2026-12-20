import type { DraftMedia } from '$lib/composerDrafts';
import {
  extForImageMime,
  MAX_REMOTE_IMAGE_BYTES,
  sniffImageMime,
  type MemeableImageMime
} from './imageSniff';

/**
 * Helpers for editing remote URL image attachments in Memeify.
 *
 * A URL slot stays untouched as a remote URL until the user actually applies
 * edits in Memeify; only then is the clean original staged in IndexedDB and
 * rehosted to the user's media server on upload/post.
 */

export function isRemoteMemeableSlot(m: DraftMedia | null | undefined): boolean {
  return !!(
    m &&
    !m.quote &&
    !m.isVideo &&
    !m.localId &&
    typeof m.url === 'string' &&
    /^https?:\/\//i.test(m.url)
  );
}

export function filenameFromUrl(rawUrl: string, mime: string): string {
  const ext = extForImageMime(mime);
  try {
    const pathname = new URL(rawUrl).pathname;
    const seg = decodeURIComponent(pathname.split('/').filter(Boolean).pop() || '');
    const cleaned = seg
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 120);
    if (!cleaned) return `image.${ext}`;
    const dot = cleaned.lastIndexOf('.');
    const stem = dot > 0 ? cleaned.slice(0, dot) : cleaned;
    return `${stem || 'image'}.${ext}`;
  } catch {
    return `image.${ext}`;
  }
}

export interface FetchedRemoteImage {
  blob: Blob;
  file: File;
  mime: MemeableImageMime;
  name: string;
}

class RemoteImageFormatError extends Error {}
class RemoteImageSizeError extends Error {}

async function readResponseAsMemeImage(
  res: Response,
  rawUrl: string
): Promise<FetchedRemoteImage> {
  const declared = Number(res.headers.get('content-length') || '');
  if (Number.isFinite(declared) && declared > MAX_REMOTE_IMAGE_BYTES) {
    throw new RemoteImageSizeError('Image is too large to edit (max 25 MB).');
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > MAX_REMOTE_IMAGE_BYTES) {
    throw new RemoteImageSizeError('Image is too large to edit (max 25 MB).');
  }
  const mime = sniffImageMime(buf);
  if (!mime) {
    throw new RemoteImageFormatError('Only JPEG, PNG, WebP, and GIF images can be edited.');
  }
  const blob = new Blob([buf], { type: mime });
  const name = filenameFromUrl(rawUrl, mime);
  const file = new File([blob], name, { type: mime });
  return { blob, file, mime, name };
}

/**
 * Download a remote image URL into a local Blob/File suitable for Memeify.
 *
 * Tries a direct CORS fetch first (Blossom and many Nostr CDNs allow it,
 * saving a round-trip through our server). Falls back to our SSRF-guarded
 * same-origin `/api/media-proxy` when CORS or hotlink rules block direct
 * browser access.
 */
export async function fetchRemoteImageForMemeify(
  rawUrl: string,
  opts: { fetchImpl?: typeof fetch; proxyPath?: string } = {}
): Promise<FetchedRemoteImage> {
  if (!/^https?:\/\//i.test(rawUrl)) {
    throw new Error('Only http(s) image URLs can be edited.');
  }
  const doFetch = opts.fetchImpl ?? fetch;
  const proxyPath = opts.proxyPath ?? '/api/media-proxy';

  // 1. Direct CORS fetch first.
  try {
    const direct = await doFetch(rawUrl, {
      mode: 'cors',
      credentials: 'omit',
      referrerPolicy: 'no-referrer'
    });
    if (direct.ok) {
      return await readResponseAsMemeImage(direct, rawUrl);
    }
  } catch (e) {
    // Format or size rejections from an already-downloaded 200 OK body are
    // definitive — don't waste a proxy round-trip on an SVG or 40 MB file.
    if (e instanceof RemoteImageFormatError || e instanceof RemoteImageSizeError) {
      throw e;
    }
    // Otherwise (CORS error, network error) fall through to same-origin proxy.
  }

  // 2. Same-origin SSRF-guarded proxy fallback.
  const proxyUrl = `${proxyPath}?url=${encodeURIComponent(rawUrl)}`;
  let proxied: Response;
  try {
    proxied = await doFetch(proxyUrl, { credentials: 'same-origin' });
  } catch {
    throw new Error('Could not load this image for editing.');
  }

  if (!proxied.ok) {
    if (proxied.status === 413) {
      throw new Error('Image is too large to edit (max 25 MB).');
    }
    if (proxied.status === 415) {
      throw new Error('Only JPEG, PNG, WebP, and GIF images can be edited.');
    }
    throw new Error('Could not load this image for editing.');
  }

  return await readResponseAsMemeImage(proxied, rawUrl);
}
