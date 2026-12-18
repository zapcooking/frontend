/**
 * NIP-71 video: kinds, playback metadata, and the relay ladder for
 * fetch-by-coordinate.
 *
 * Four kinds matter: 21 (regular video), 22 (short/vertical), and their
 * addressable twins 34235 / 34236 — NIP-33 replaceable events keyed by
 * `kind:author:d` that diVine mints. The addressable variants carry an
 * often-empty `content` and a `title` tag as the display text, with every
 * playback fact in `imeta` tags plus top-level `title`, `alt`, `duration`,
 * `published_at`, and `t` tags.
 *
 * "Short" = kind 22 or 34236, or an imeta `dim` taller than wide.
 *
 * Framework-free and synchronous; safe to import anywhere. The NDK fetch
 * that uses the relay ladder lives in `$lib/videoFetch`.
 */
import { formatCoordinate, type Coordinate } from './coordinate';
import { parseImeta } from './feed/imeta';

export const KIND_VIDEO = 21;
export const KIND_VIDEO_SHORT = 22;
export const KIND_ADDRESSABLE_VIDEO = 34235;
export const KIND_ADDRESSABLE_SHORT = 34236;

export const VIDEO_KINDS: readonly number[] = [
  KIND_VIDEO,
  KIND_VIDEO_SHORT,
  KIND_ADDRESSABLE_VIDEO,
  KIND_ADDRESSABLE_SHORT
];

export const ADDRESSABLE_VIDEO_KINDS: readonly number[] = [
  KIND_ADDRESSABLE_VIDEO,
  KIND_ADDRESSABLE_SHORT
];

export function isVideoKind(kind?: number | null): boolean {
  return kind != null && VIDEO_KINDS.includes(kind);
}

export function isAddressableVideoKind(kind?: number | null): boolean {
  return kind != null && ADDRESSABLE_VIDEO_KINDS.includes(kind);
}

export function dTagOf(tags: string[][]): string {
  return tags.find((t) => t[0] === 'd')?.[1] ?? '';
}

function firstTag(tags: string[][], name: string): string | undefined {
  const v = tags.find((t) => t[0] === name)?.[1];
  return v && v.trim() !== '' ? v : undefined;
}

/** The event's own coordinate; null for non-video kinds and for videos
 *  without a `d` tag (regular 21/22 posts). */
export function coordinateOf(event: {
  kind?: number | null;
  pubkey?: string | null;
  tags: string[][];
}): Coordinate | null {
  if (!isVideoKind(event.kind)) return null;
  const d = dTagOf(event.tags);
  const pubkey = event.pubkey;
  if (!d || !pubkey) return null;
  return { kind: event.kind as number, pubkey, identifier: d };
}

/** NIP-33 coordinate string for a video event (`kind:pubkey:d`). */
export function coordinateStringOf(event: Parameters<typeof coordinateOf>[0]): string | null {
  const c = coordinateOf(event);
  return c ? formatCoordinate(c) : null;
}

export interface VideoVariant {
  url: string;
  mime?: string;
  isHLS: boolean;
}

export interface VideoMeta {
  /** Playback URLs, best first: mp4/quicktime, then other direct video,
   *  then HLS, then no-mime URLs. `fallback` URLs trail their imeta's own. */
  variants: VideoVariant[];
  /** The variant the player should use first. */
  primary: VideoVariant;
  /** imeta `image` (or `thumb`) — the poster frame. */
  poster?: string;
  blurhash?: string;
  dim?: { w: number; h: number };
  title?: string;
  alt?: string;
  /** Top-level `duration` tag, else the primary variant's imeta `duration`. */
  duration?: number;
  /** Top-level `published_at`, else the event's `created_at`. */
  publishedAt?: number;
  hashtags: string[];
  contentWarning?: string;
  isShort: boolean;
}

export interface ParsedVideoEvent {
  kind?: number | null;
  pubkey?: string | null;
  created_at?: number | null;
  tags: string[][];
  content?: string;
}

function isHls(mime: string | undefined): boolean {
  if (!mime) return false;
  const m = mime.toLowerCase();
  return m === 'application/x-mpegurl' || m === 'application/vnd.apple.mpegurl';
}

/** Ranking class for a variant's mime: lower is better (mp4 first, HLS
 *  late, unknown last — matching the cross-client plan's preference). */
function variantClass(mime: string | undefined): number {
  if (!mime) return 3;
  if (isHls(mime)) return 2;
  const m = mime.toLowerCase();
  if (m.startsWith('video/mp4') || m.startsWith('video/quicktime')) return 0;
  if (m.startsWith('video/')) return 1;
  return 3;
}

/** `duration <seconds>` inside an imeta tag, keyed by that imeta's url. */
function imetaDurations(tags: string[][]): Map<string, number> {
  const out = new Map<string, number>();
  for (const tag of tags) {
    if (!Array.isArray(tag) || tag[0] !== 'imeta') continue;
    let url: string | undefined;
    let duration: number | undefined;
    for (const slot of tag.slice(1)) {
      if (typeof slot !== 'string') continue;
      if (slot.startsWith('url ')) url = slot.slice(4).trim();
      else if (slot.startsWith('duration ')) {
        const n = Number(slot.slice(9).trim());
        if (Number.isFinite(n) && n > 0) duration = n;
      }
    }
    if (url && duration !== undefined) out.set(url, duration);
  }
  return out;
}

/**
 * Parse a video event's playback metadata. Null for non-video kinds and
 * for events with no imeta at all — a bare content-URL video is the
 * gallery path's job, not this.
 */
export function parseVideoEvent(event: ParsedVideoEvent): VideoMeta | null {
  if (!isVideoKind(event.kind)) return null;
  const tags = event.tags ?? [];
  if (!tags.some((t) => Array.isArray(t) && t[0] === 'imeta')) return null;

  const items = parseImeta({ tags });
  if (items.length === 0) return null;

  // One variant per imeta url; each item's fallbacks trail it. Stable sort
  // keeps the author's own imeta order inside a preference class.
  const variants: VideoVariant[] = [];
  for (const item of items) {
    variants.push({ url: item.url, mime: item.mime, isHLS: isHls(item.mime) });
    for (const fb of item.fallback ?? []) {
      variants.push({ url: fb, mime: item.mime, isHLS: isHls(item.mime) });
    }
  }
  const ranked = variants
    .map((v, i) => ({ v, i }))
    .sort((a, b) => {
      const ca = variantClass(a.v.mime);
      const cb = variantClass(b.v.mime);
      return ca === cb ? a.i - b.i : ca - cb;
    })
    .map(({ v }) => v);

  const primary = ranked[0];
  const primaryItem = items.find((it) => it.url === primary.url);
  const durations = imetaDurations(tags);
  const durationTag = firstTag(tags, 'duration');
  const duration = durationTag ? Number(durationTag) : durations.get(primary.url);
  const publishedAtTag = firstTag(tags, 'published_at');

  const dim = primaryItem?.dim;
  const dimIsPortrait = !!(dim && dim.h > dim.w);
  const isShort =
    event.kind === KIND_VIDEO_SHORT || event.kind === KIND_ADDRESSABLE_SHORT || dimIsPortrait;

  return {
    variants: ranked,
    primary,
    poster: primaryItem?.poster,
    blurhash: primaryItem?.blurhash,
    dim,
    title: firstTag(tags, 'title'),
    alt: firstTag(tags, 'alt'),
    duration: duration != null && Number.isFinite(duration) && duration > 0 ? duration : undefined,
    publishedAt: publishedAtTag ? Number(publishedAtTag) : (event.created_at ?? undefined),
    hashtags: tags
      .filter((t) => Array.isArray(t) && t[0] === 't' && t[1])
      .map((t) => t[1] as string),
    contentWarning: firstTag(tags, 'content-warning'),
    isShort
  };
}

/** `6` → `"0:06"`, `75` → `"1:15"`. */
export function formatVideoDuration(seconds: number): string {
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

// ── Relay ladder ─────────────────────────────────────────────────

export const DIVINE_VIDEO_RELAY = 'wss://relay.divine.video';

/**
 * Never queried for a video coordinate — dead for this app's account set
 * or explicitly excluded by the cross-client plan.
 */
export function isForbiddenVideoRelay(url: string): boolean {
  const u = url.toLowerCase();
  return u.includes('relay.damus.io') || u.includes('nostr.band');
}

export interface VideoRelayLadderOptions {
  /** Relay hints carried by the naddr / `q` tag that named the video. */
  hints?: (string | null | undefined)[] | null;
  /** The app pool's connected relays (the user's read relays). */
  poolUrls?: (string | null | undefined)[] | null;
  /** Second pass after an empty first: widens the set, adding diVine's
   *  own relay for addressable video kinds only. */
  retry?: boolean;
  /** Whether the coordinate names an addressable video (34235/34236). */
  addressable?: boolean;
  /** Output cap, so a fat hint list can't explode the fan-out. */
  cap?: number;
}

/**
 * The fetch-by-coordinate relay order from the shared contract: the naddr's
 * hint relays first, then the app's defaults; the retry adds
 * `wss://relay.divine.video` for addressable video kinds only. Never damus,
 * never nostr.band.
 */
export function videoRelayLadder(opts: VideoRelayLadderOptions = {}): string[] {
  const cap = opts.cap ?? (opts.retry ? 12 : 8);
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (url?: string | null) => {
    if (!url || !url.startsWith('wss://')) return;
    const normalized = url.replace(/\/+$/, '');
    if (isForbiddenVideoRelay(normalized) || seen.has(normalized)) return;
    seen.add(normalized);
    out.push(normalized);
  };
  for (const h of opts.hints ?? []) push(h);
  for (const p of opts.poolUrls ?? []) push(p);
  if (opts.retry && opts.addressable) push(DIVINE_VIDEO_RELAY);
  return out.slice(0, cap);
}
