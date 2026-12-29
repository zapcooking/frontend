import { nip19 } from 'nostr-tools';
import { RECIPE_TAGS } from '$lib/consts';
import { isEventMutedBy, type MuteList } from '$lib/muteFilter';
import { isBlockedEvent } from '$lib/blockedAccounts';
import { isDiscoveryExcluded } from '$lib/discovery/exclusion';
import { parseCoordinate } from '$lib/coordinate';
import { isAddressableVideoKind } from '$lib/nip71';
import { FREE_WINDOW_SECONDS, type RelayEvent } from './relay';
import { eventIdPath, parseEventRef } from '$lib/utils/eventUrl';

/**
 * What the Fresh feed shows, and how. Pure functions so they can be tested
 * without a component; the helpers marked "from FoodstrFeedOptimized" are
 * copies (that file can't change during the beta), kept byte-for-byte in
 * behavior.
 */

export type PostKind = 'note' | 'poll' | 'recipe' | 'article';

/** Kind 35000, or a long-form post tagged as a Zap Cooking recipe. */
export function isRecipe(e: Pick<RelayEvent, 'kind' | 'tags'>): boolean {
  if (e.kind === 35000) return true;
  if (e.kind !== 30023) return false;
  return e.tags.some((t) => t[0] === 't' && RECIPE_TAGS.includes((t[1] || '').toLowerCase()));
}

export function postKind(e: Pick<RelayEvent, 'kind' | 'tags'>): PostKind {
  if (e.kind === 1068) return 'poll';
  if (isRecipe(e)) return 'recipe';
  if (e.kind === 30023) return 'article';
  return 'note';
}

/** `published_at`, when the post has a sane one. */
export function publishedAt(e: Pick<RelayEvent, 'tags'>): number | null {
  const v = e.tags.find((t) => t[0] === 'published_at')?.[1];
  const n = v ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * A long-form post first published before the free window and edited since:
 * an edit, not a new post. Kept out of the newest-first feed (the recipe box
 * shows old recipes); `now` in seconds.
 */
export function isOldEdit(e: Pick<RelayEvent, 'kind' | 'tags'>, now: number): boolean {
  if (e.kind !== 30023 && e.kind !== 35000) return false;
  const p = publishedAt(e);
  return p !== null && p < now - FREE_WINDOW_SECONDS;
}

export interface FilterContext {
  /** The reader's mute list (null when signed out or not loaded). */
  muteList: MuteList | null | undefined;
  /** The member's hellthread rule ($lib/notificationUtils). */
  isHellthread: (e: RelayEvent) => boolean;
  now: number;
}

/**
 * The one question before showing a Fresh post. Mutes and the hellthread
 * threshold always apply, as in OnlyFood; OnlyFood's food test, hashtag cap
 * and ytmeta4 stopgap don't (the relay is curated). Kind 5 deletions never
 * reach here (Fresh doesn't ask for them).
 */
export function passesFreshFilters(e: RelayEvent, ctx: FilterContext): boolean {
  if (!passesReaderFilters(e, ctx)) return false;
  if (isOldEdit(e, ctx.now)) return false;
  return true;
}

/**
 * Blocked accounts (a trusted cook can still repost one), recipes by authors
 * held out of discovery ($lib/discovery/config), and the reader's own rules
 * (mutes, hellthread), without the age rule: for recipe-box picks, topics and
 * the time machine.
 */
export function passesReaderFilters(
  e: RelayEvent,
  ctx: Pick<FilterContext, 'muteList' | 'isHellthread'>
): boolean {
  if (isBlockedEvent(e)) return false;
  if (isRecipe(e) && isDiscoveryExcluded(e.pubkey)) return false;
  if (
    isEventMutedBy(ctx.muteList, { id: e.id, pubkey: e.pubkey, content: e.content, tags: e.tags })
  )
    return false;
  return !ctx.isHellthread(e);
}

// --- From FoodstrFeedOptimized (formatTimeAgo, media helpers) ---

/** Compact "10m", "3h", "2d", "1y"; `now` in seconds. */
export function formatTimeAgo(timestamp: number, now = Math.floor(Date.now() / 1000)): string {
  const seconds = now - timestamp;
  if (seconds < 60) return 'now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 365) return `${days}d`;
  return `${Math.floor(days / 365)}y`;
}

const URL_REGEX = /(https?:\/\/[^\s]+)/g;
const IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.svg'];
const VIDEO_EXTENSIONS = ['.mp4', '.webm', '.mov', '.avi', '.mkv', '.m4v'];

export function isImageUrl(url: string): boolean {
  const lower = url.toLowerCase();
  return IMAGE_EXTENSIONS.some((ext) => lower.includes(ext));
}

export function isVideoUrl(url: string): boolean {
  const lower = url.toLowerCase();
  return (
    VIDEO_EXTENSIONS.some((ext) => lower.includes(ext)) ||
    lower.includes('youtube.com') ||
    lower.includes('youtu.be') ||
    lower.includes('vimeo.com')
  );
}

/** Image and video URLs in a note, in order. */
export function mediaUrls(content: string): string[] {
  const urls = (content || '').match(URL_REGEX) || [];
  return urls.filter((url) => isImageUrl(url) || isVideoUrl(url));
}

function deduplicateText(text: string): string {
  if (!text || text.length < 40) return text;
  const trimmed = text.trim();
  const halfLen = Math.floor(trimmed.length / 2);
  if (halfLen > 20) {
    const firstHalf = trimmed.substring(0, halfLen).trim();
    const secondHalf = trimmed.substring(halfLen).trim();
    if (firstHalf === secondHalf) return firstHalf;
  }
  return text;
}

/** The note's text with media URLs removed (they render in the carousel). */
export function contentWithoutMedia(content: string): string {
  const cleaned = (content || '')
    .replace(URL_REGEX, (url) => (isImageUrl(url) || isVideoUrl(url) ? '' : url))
    .trim();
  return deduplicateText(cleaned);
}

// --- From FoodstrFeedOptimized (quotes and note links) ---

const HEX_RE = /^[0-9a-f]+$/i;

function normalizeEventIdHex(input: string): string | null {
  let s = (input || '').trim();
  if (!s) return null;
  if (s.startsWith('0x') || s.startsWith('0X')) s = s.slice(2);
  if (!HEX_RE.test(s)) return null;
  if (s.length > 64) return null;
  s = s.toLowerCase();
  if (s.length % 2 === 1) s = `0${s}`;
  if (s.length < 64) s = s.padStart(64, '0');
  return s.length === 64 ? s : null;
}

/** A note id from hex, `note1…`, `nevent1…` or a `nostr:` URI. */
export function decodeToEventIdHex(input: string): string | null {
  const raw = (input || '').trim();
  if (!raw) return null;
  const s = raw.startsWith('nostr:') ? raw.slice('nostr:'.length) : raw;
  if (s.startsWith('note1') || s.startsWith('nevent1')) {
    try {
      const decoded = nip19.decode(s);
      if (decoded.type === 'note') return normalizeEventIdHex(decoded.data as string);
      if (decoded.type === 'nevent') return normalizeEventIdHex(decoded.data.id);
    } catch {
      // Fall through to hex normalization
    }
  }
  return normalizeEventIdHex(s);
}

/** `/nevent1…` for a note id — hint from `relayHint` (e.g. a `q` tag's
 *  third element) when offered. Null when `id` isn't an event id. */
export function noteHref(id: string | null | undefined, relayHint?: string | null): string | null {
  const hex = id ? normalizeEventIdHex(id) : null;
  if (!hex) return null;
  try {
    return eventIdPath(hex, relayHint ? [relayHint] : null);
  } catch {
    return null;
  }
}

/** The quoted note: a `q` tag first, then the first `nostr:note1/nevent1`
 *  in the text. The `q` tag's relay hint (or the nevent's first wss://
 *  relay) rides along when present.
 *
 * A `q` tag may also hold a NIP-18 coordinate (`kind:pubkey:d`) instead of
 * an event id — how clients quote addressable videos, diVine's 3423x
 * included. Coordinates for addressable VIDEO kinds come back as
 * `address`; the quote slot renders them with the video embed card. Any
 * other coordinate (a recipe, an article) returns null so the content scan
 * runs as before and the inline `nostr:naddr` embed keeps rendering it —
 * only the video path can fetch-and-render by bare address today.
 */
export interface QuotedNoteRef {
  /** The quoted event's id, when the quote names an event. */
  id?: string;
  /** The quoted event's address, when the `q` tag holds an
   *  addressable-video coordinate. */
  address?: { kind: number; pubkey: string; identifier: string };
  /** The q tag's / nevent's relay hint, when offered. */
  relayHint?: string;
}

export function getQuotedNote(e: Pick<RelayEvent, 'tags' | 'content'>): QuotedNoteRef | null {
  try {
    const q = e.tags.find((t) => Array.isArray(t) && t[0] === 'q');
    const qHint = typeof q?.[2] === 'string' && q[2].startsWith('wss://') ? q[2] : undefined;
    const qRef = q?.[1] ? String(q[1]) : null;
    const coordinate = qRef ? parseCoordinate(qRef) : null;
    // An addressable-video coordinate: the quote slot fetches and renders
    // it as a video card (the one kind a bare address can resolve today).
    if (coordinate && isAddressableVideoKind(coordinate.kind)) {
      return { address: coordinate, relayHint: qHint };
    }
    const qId = qRef ? decodeToEventIdHex(qRef) : null;
    if (qId) return { id: qId, relayHint: qHint };
    if (!e.content) return null;
    const match = e.content.match(
      /nostr:(nevent1[023456789acdefghjklmnpqrstuvwxyz]+|note1[023456789acdefghjklmnpqrstuvwxyz]+)/
    );
    const contentId = match?.[1] ? decodeToEventIdHex(match[1]) : null;
    if (!contentId) return null;
    const contentHint = parseEventRef(match![1])?.hints[0];
    return contentHint ? { id: contentId, relayHint: contentHint } : { id: contentId };
  } catch {
    return null;
  }
}

export function getQuotedNoteId(e: Pick<RelayEvent, 'tags' | 'content'>): string | null {
  return getQuotedNote(e)?.id ?? null;
}
