import type { NDKEvent } from '@nostr-dev-kit/ndk';

export interface Nip68Image {
  url: string;
  mime?: string;
  alt?: string;
  blurhash?: string;
  width?: number;
  height?: number;
}

export interface Nip68Picture {
  title?: string;
  caption: string;
  images: Nip68Image[];
  hashtags: string[];
}

const IMAGE_EXT_RE = /\.(jpe?g|png|gif|webp|avif|heic)(\?[^\s]*)?$/i;
const VIDEO_EXT_RE = /\.(mp4|mov|webm|m3u8|ogg)(\?[^\s]*)?$/i;
const URL_RE = /https?:\/\/[^\s"'<>)]+/gi;

/**
 * Parse a single NIP-92/NIP-68 `imeta` tag (`["imeta", "url https://...", "dim 1200x800", ...]`).
 */
export function parseImetaTag(tag: string[]): Nip68Image | null {
  if (!Array.isArray(tag) || tag[0] !== 'imeta') return null;

  let url = '';
  let mime: string | undefined;
  let alt: string | undefined;
  let blurhash: string | undefined;
  let width: number | undefined;
  let height: number | undefined;

  for (let i = 1; i < tag.length; i++) {
    const entry = tag[i];
    if (typeof entry !== 'string') continue;
    const spaceIdx = entry.indexOf(' ');
    if (spaceIdx <= 0) continue;
    const key = entry.slice(0, spaceIdx).trim().toLowerCase();
    const val = entry.slice(spaceIdx + 1).trim();
    if (!val) continue;

    switch (key) {
      case 'url':
        if (val.startsWith('http://') || val.startsWith('https://')) {
          url = val;
        }
        break;
      case 'm':
        mime = val;
        break;
      case 'alt':
        alt = val;
        break;
      case 'blurhash':
        blurhash = val;
        break;
      case 'dim': {
        const match = /^(\d+)x(\d+)$/i.exec(val);
        if (match) {
          width = Number(match[1]);
          height = Number(match[2]);
        }
        break;
      }
    }
  }

  if (!url) return null;
  return { url, mime, alt, blurhash, width, height };
}

/**
 * Parse a NIP-68 (`kind:20`) picture event into title, caption, imeta images, and hashtags.
 */
export function parseNip68PictureEvent(
  event: Pick<NDKEvent, 'content' | 'tags'>
): Nip68Picture {
  const tags = event.tags || [];
  const title = tags.find((t) => t[0] === 'title')?.[1]?.trim() || undefined;
  const hashtags = Array.from(
    new Set(
      tags
        .filter((t) => t[0] === 't' && typeof t[1] === 'string' && t[1].trim().length > 0)
        .map((t) => t[1].trim().toLowerCase())
    )
  );

  const images: Nip68Image[] = [];
  const seenUrls = new Set<string>();

  for (const tag of tags) {
    if (tag[0] === 'imeta') {
      const img = parseImetaTag(tag);
      if (img && !seenUrls.has(img.url)) {
        seenUrls.add(img.url);
        images.push(img);
      }
    }
  }

  // Fallback: extract bare image URLs from content if no imeta tags exist
  const content = event.content || '';
  if (images.length === 0) {
    const matches = content.match(URL_RE) || [];
    for (const url of matches) {
      if (IMAGE_EXT_RE.test(url) && !seenUrls.has(url)) {
        seenUrls.add(url);
        images.push({ url });
      }
    }
  }

  return {
    title,
    caption: content.trim(),
    images,
    hashtags
  };
}

/**
 * Returns true if an event is a NIP-68 picture event (`kind:20`) or contains
 * at least one image/video URL or `imeta` attachment (used by the Media-Only feed mode).
 */
export function eventHasMedia(
  event: Pick<NDKEvent, 'kind' | 'content' | 'tags'>
): boolean {
  if (event.kind === 20) return true;

  const tags = event.tags || [];
  for (const tag of tags) {
    if (tag[0] === 'imeta' && parseImetaTag(tag)) {
      return true;
    }
  }

  const content = event.content || '';
  const urls = content.match(URL_RE);
  if (!urls) return false;
  return urls.some((u) => IMAGE_EXT_RE.test(u) || VIDEO_EXT_RE.test(u));
}
