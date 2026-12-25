/**
 * Which clips belong in /bites, and which copy of a clip counts.
 * The contract for web, Android and iOS is docs/bites-contract.md: change both.
 */
import { formatCoordinate } from '$lib/coordinate';
import { KIND_ADDRESSABLE_SHORT, KIND_VIDEO_SHORT, dTagOf, parseVideoEvent } from '$lib/nip71';
import type { VideoVariant } from '$lib/nip71';
import type { NostrEvent } from '$lib/relayCollect';
import { isBlockedEvent } from '$lib/blockedAccounts';
import { HIDDEN_BITES } from './hidden';

const list = (words: string) => words.split(' ');

/** A clip needs one of these. `food`, `foodie` and `chef` alone never qualify. */
export const COOKING_TAGS = list(
  'foodstr zapcooking cookstr cooking homecooking homecook recipe recipes baking breadbaking ' +
    'sourdough bbq grilling mealprep fermentation cookingtips cookingvideo'
);
const OFF_TOPIC_TAGS = new Set(
  list(
    'comedy funny meme memes memestr goblin ufc sports localsports news newspaper media politics'
  )
);
const ADULT_TAGS = new Set(
  list(
    'nsfw porn gayporn sex nude nudity xxx hentai anal blowjob cum cumshot fellatio pussy tits breasts'
  )
);
/** Short on purpose: "chicken breasts" in a title is fine. */
const ADULT_WORDS = new Set(list('nsfw porn xxx hentai blowjob cumshot'));
const COOKING = new Set(COOKING_TAGS);

export const MAX_TAGS = 15;
export const MAX_SECONDS = 60;
export const MAX_FUTURE_SECONDS = 10 * 60;

export type ClipEvent = Pick<
  NostrEvent,
  'id' | 'kind' | 'pubkey' | 'created_at' | 'tags' | 'content'
>;

export const tooLong = (seconds: number) => Math.round(seconds) > MAX_SECONDS;

/** Crop a clip to fill its frame only if at least this much of the picture still shows. */
const MIN_SHOWN = 0.85;
type Size = { width: number; height: number };
export function fillsFrame(clip: Size | null, frame: Size | null): boolean {
  if (!clip?.width || !clip.height || !frame?.width || !frame.height) return false;
  const ratio = clip.width / clip.height / (frame.width / frame.height);
  return Math.min(ratio, 1 / ratio) >= MIN_SHOWN;
}

/** What identifies a clip across versions: its address, or its id for kind 22. */
export function clipKey(event: ClipEvent): string {
  return event.kind === KIND_ADDRESSABLE_SHORT
    ? formatCoordinate({ kind: event.kind, pubkey: event.pubkey, identifier: dTagOf(event.tags) })
    : event.id;
}

/** The URLs in `imeta` that could be video, best first. */
export function videoVariants(event: ClipEvent): VideoVariant[] {
  const declared = event.tags.some(
    (t) => t[0] === 'imeta' && t.slice(1).some((slot) => slot.startsWith('url '))
  );
  if (!declared) return [];
  return (parseVideoEvent(event)?.variants ?? []).filter(
    (v) =>
      /^https:\/\//i.test(v.url) &&
      // `image/*` is the parser's guess for a URL it can't place: still worth a try.
      (!v.mime?.toLowerCase().startsWith('image/') || v.mime === 'image/*')
  );
}

export const hasWarning = (event: ClipEvent) => event.tags.some((t) => t[0] === 'content-warning');

export const isHidden = (event: ClipEvent, hidden: typeof HIDDEN_BITES = HIDDEN_BITES) =>
  hidden.pubkeys.includes(event.pubkey) ||
  hidden.ids.includes(event.id) ||
  hidden.addresses.includes(clipKey(event)) ||
  isBlockedEvent(event);

/** Why a clip is left out of /bites, or null if it belongs. */
export function whyNotABite(
  event: ClipEvent,
  now: number,
  hidden: typeof HIDDEN_BITES = HIDDEN_BITES
): string | null {
  if (event.kind !== KIND_VIDEO_SHORT && event.kind !== KIND_ADDRESSABLE_SHORT) return 'kind';
  if (!videoVariants(event).length) return 'no video';

  const tags = new Set(
    event.tags.filter((t) => t[0] === 't' && t[1]).map((t) => t[1].trim().toLowerCase())
  );
  const has = (words: Set<string>) => [...tags].some((t) => words.has(t));
  if (!has(COOKING)) return 'no cooking tag';
  if (has(OFF_TOPIC_TAGS)) return 'off topic';

  const title = event.tags.find((t) => t[0] === 'title')?.[1] ?? '';
  const words = `${title} ${event.content}`.toLowerCase().split(/[^a-z]+/);
  if (hasWarning(event) || has(ADULT_TAGS) || words.some((w) => ADULT_WORDS.has(w))) return 'adult';

  if (tags.size > MAX_TAGS) return 'too many tags';
  const seconds = parseVideoEvent(event)?.duration;
  if (seconds !== undefined && tooLong(seconds)) return 'too long';
  if (event.created_at > now + MAX_FUTURE_SECONDS) return 'future';
  return isHidden(event, hidden) ? 'hidden' : null;
}

/** The title, unless the caption already starts with it: ours is its first line. */
export function titleToShow(title: string | undefined, caption: string): string {
  const shown = title?.trim() ?? '';
  return caption.trim().startsWith(shown) ? '' : shown;
}

/** Not a blank, a word, one character repeated, or the hash of an empty file. */
const isFileHash = (x: string) =>
  /^[0-9a-f]{64}$/.test(x) &&
  !/^(.)\1*$/.test(x) &&
  !x.startsWith('e3b0c44298fc1c149afbf4c8996fb924');

/**
 * What marks two events of one creator as the same video: file hash, or URL.
 * A deletion goes by this, so only the video's own `imeta` counts: a logo or
 * cover shared by two clips doesn't make them one.
 */
function sameVideoKeys(event: ClipEvent): string[] {
  const files = event.tags
    .filter((t) => t[0] === 'imeta')
    .map((tag) => ({ tag, variants: videoVariants({ ...event, tags: [tag] }) }))
    .filter((f) => f.variants.length);
  const videos = files.filter((f) =>
    f.variants.some((v) => v.isHLS || /^video\//i.test(v.mime ?? ''))
  );
  // None says it's a video: go by the one that plays.
  return (videos.length ? videos : files.slice(0, 1))
    .flatMap(({ tag, variants }) => [
      ...tag
        .filter((slot) => slot.startsWith('x '))
        .map((slot) => slot.slice(2).trim().toLowerCase())
        .filter(isFileHash),
      ...variants.map((v) => v.url)
    ])
    .map((k) => `${event.pubkey} ${k}`);
}

export function isSameVideo(a: ClipEvent, b: ClipEvent): boolean {
  const keys = sameVideoKeys(a);
  return sameVideoKeys(b).some((k) => keys.includes(k));
}

export const newestFirst = (a: ClipEvent, b: ClipEvent) =>
  b.created_at - a.created_at || (a.id < b.id ? -1 : 1);

/** One entry per video per creator (a 34236 copy beats a 22), newest first. */
export function withoutRepeats<T extends ClipEvent>(events: T[]): T[] {
  const seen = new Set<string>();
  return [...events]
    .sort((a, b) => b.kind - a.kind || newestFirst(a, b))
    .filter((event) => {
      const keys = sameVideoKeys(event);
      if (keys.some((k) => seen.has(k))) return false;
      keys.forEach((k) => seen.add(k));
      return true;
    })
    .sort(newestFirst);
}

/** Does this deletion request (already verified) take this version down? */
export function isDeletedBy(deletion: ClipEvent, event: ClipEvent): boolean {
  if (deletion.kind !== 5 || deletion.pubkey !== event.pubkey) return false;
  return deletion.tags.some(
    (t) =>
      (t[0] === 'e' && t[1] === event.id) ||
      (t[0] === 'a' &&
        event.kind === KIND_ADDRESSABLE_SHORT &&
        t[1] === clipKey(event) &&
        deletion.created_at >= event.created_at)
  );
}
