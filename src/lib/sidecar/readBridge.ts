/**
 * Bridge between Monocomposer's Reads (longform) tab and zap.cooking's
 * NIP-23 (kind 30023) publishing, legacy Tiptap HTML → Markdown migration,
 * relay-hinted mentions, and slug collision checking.
 */
import { cleanArticleTag, isRecipeOnlyTag } from '$lib/articleTags';
import type NDK from '@nostr-dev-kit/ndk';
import { nip19 } from 'nostr-tools';
import TurndownService from 'turndown';
import { ARTICLE_TAG } from '$lib/articleEditor';
import { buildImetaTagWithAlt } from '$lib/feed/imeta';
import { getOutboxRelays } from '$lib/relayListCache';

const NPUB_MENTION_RE = /nostr:(npub1[023456789acdefghjklmnpqrstuvwxyz]{58})/g;
const ANY_MENTION_RE =
  /nostr:(npub1[023456789acdefghjklmnpqrstuvwxyz]{58}|nprofile1[023456789acdefghjklmnpqrstuvwxyz]+)/g;

const LEGACY_HTML_START_RE = /^\s*<(?:p|h[1-6]|ul|ol|li|blockquote|pre|div|img|hr|br)\b/i;
const LEGACY_HTML_TAG_RE = /<\/(?:p|h[1-6]|ul|ol|li|blockquote|pre|div|strong|em|a|span)>|data-type=["']mention["']/i;

let turndownSingleton: TurndownService | null = null;

function getTurndown(): TurndownService {
  if (turndownSingleton) return turndownSingleton;
  const service = new TurndownService({
    headingStyle: 'atx',
    hr: '---',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced'
  });

  // Preserve legacy Tiptap mention spans as NIP-27 nostr:npub1… references.
  service.addRule('mention', {
    filter: (node: HTMLElement) =>
      node.nodeName === 'SPAN' && node.getAttribute('data-type') === 'mention',
    replacement: (_content: string, node: Node) => {
      const el = node as HTMLElement;
      const id = (el.getAttribute('data-id') || '').trim();
      return id ? `nostr:${id}` : '';
    }
  });

  service.addRule('strikethrough', {
    filter: ['s', 'del', 'strike' as 'del'],
    replacement: (content: string) => (content.trim() ? `~~${content}~~` : content)
  });
  // Never words: a pasted page brings its styles along.
  service.remove(['style', 'script', 'title', 'head', 'noscript']);

  turndownSingleton = service;
  return service;
}

/**
 * Detect whether a stored article draft body is legacy HTML (from the old
 * Tiptap editor) rather than Markdown.
 */
export function isLegacyHtmlContent(content: string): boolean {
  if (!content || !content.trim()) return false;
  return LEGACY_HTML_START_RE.test(content) || LEGACY_HTML_TAG_RE.test(content);
}

/**
 * Convert HTML (either a legacy Tiptap draft or rich clipboard paste) to
 * clean NIP-23 Markdown.
 */
export function htmlToArticleMarkdown(html: string): string {
  if (!html || !html.trim()) return '';
  return getTurndown().turndown(html);
}

/** Pasted text that is Markdown as it stands (from an editor or a terminal, whose HTML
 *  is only colors): converting that HTML would escape its marks. HTML with formatting of
 *  its own is a page, whatever its words look like. */
export function isMarkdownSource(text: string, html: string): boolean {
  if (/<(?:a|b|strong|i|em|h[1-6]|ul|ol|blockquote)[\s>]/i.test(html)) return false;
  return /^#{1,6} \S|^```|\*\*\S[^*\n]*\*\*|\[[^\]\n]+\]\((?:https?:|nostr:)[^)\s]+\)/m.test(text);
}

const UPLOADING_PLACEHOLDER_RE = /(\n*)!\[Uploading [^\]]*\]\(\)(\n*)/g;

/**
 * Strip transient inline upload placeholder tokens (`![Uploading …]()`) that
 * were inserted into the article body while an image upload was still in flight.
 * Those in `keep` are still going up, and stay.
 */
export function stripArticleUploadingPlaceholders(
  markdown: string,
  keep?: ReadonlySet<string>
): string {
  if (!markdown || !markdown.includes('![Uploading ')) return markdown;
  return markdown.replace(
    UPLOADING_PLACEHOLDER_RE,
    (full, before: string, after: string, offset: number, source: string) => {
      if (keep?.has(full.trim())) return full;
      if (offset === 0 || offset + full.length === source.length) return '';
      if (before && after) return before.length >= 2 || after.length >= 2 ? '\n\n' : '\n';
      return before || after;
    }
  );
}

/**
 * One-time migration helper: converts legacy Tiptap HTML drafts into Markdown
 * while leaving native Markdown drafts untouched. Tiptap's HTML always starts
 * with a block tag; a tag further in may be Markdown showing an HTML sample. A
 * draft marked as Markdown may start with a tag too, and is left as it is.
 */
export function normalizeArticleContent(content: string, format?: 'markdown'): string {
  if (!content) return '';
  if (format === 'markdown') return content;
  return LEGACY_HTML_START_RE.test(content) ? htmlToArticleMarkdown(content) : content;
}

/**
 * Sanitize a user topic tag for NIP-23 `t` tags (lowercase `[a-z0-9-]`, max 50).
 */
export const sanitizeArticleTag = cleanArticleTag;

/**
 * Generate a URL-friendly NIP-23 `d` identifier from the article title.
 * Reusing the same identifier updates an existing article by design.
 */
export function generateArticleIdentifier(title: string, fallbackNow = Date.now()): string {
  if (!title || !title.trim()) {
    return `article-${fallbackNow}`;
  }
  const identifier = title
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .substring(0, 80);

  return identifier || `article-${fallbackNow}`;
}

/**
 * Sanitize a custom user-edited URL slug into a valid NIP-23 `d` tag value.
 */
export function sanitizeArticleSlug(slug: string): string {
  return slug
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .substring(0, 80);
}

/**
 * Rewrites `nostr:npub1…` mentions as `nostr:nprofile1…` with up to 2 outbox
 * relay hints (NIP-27). Best-effort: leaves bare `npub` intact if lookup fails.
 */
export async function addRelayHintsToMentions(
  markdown: string,
  lookupRelays: (pubkey: string) => Promise<string[]> = getOutboxRelays
): Promise<string> {
  const matches = [...markdown.matchAll(NPUB_MENTION_RE)];
  if (matches.length === 0) return markdown;

  const npubs = [...new Set(matches.map((m) => m[1]))];
  const replacements = new Map<string, string>();

  await Promise.all(
    npubs.map(async (npub) => {
      try {
        const decoded = nip19.decode(npub);
        if (decoded.type !== 'npub') return;
        const relays = await lookupRelays(decoded.data);
        if (!relays || relays.length === 0) return;
        replacements.set(
          npub,
          nip19.nprofileEncode({ pubkey: decoded.data, relays: relays.slice(0, 2) })
        );
      } catch {
        // Leave this mention as a bare npub.
      }
    })
  );

  if (replacements.size === 0) return markdown;
  return markdown.replace(NPUB_MENTION_RE, (full, npub) => {
    const nprofile = replacements.get(npub);
    return nprofile ? `nostr:${nprofile}` : full;
  });
}

/**
 * Extract all unique mentioned pubkeys (both `nostr:npub1…` and `nostr:nprofile1…`)
 * from article Markdown for NIP-23/NIP-27 `p` tags.
 */
export function extractMentionPubkeys(markdown: string): string[] {
  const matches = markdown.match(ANY_MENTION_RE);
  if (!matches) return [];
  const pubkeys = new Set<string>();
  for (const match of matches) {
    try {
      const decoded = nip19.decode(match.replace(/^nostr:/, ''));
      if (decoded.type === 'npub') {
        pubkeys.add(decoded.data);
      } else if (decoded.type === 'nprofile') {
        pubkeys.add(decoded.data.pubkey);
      }
    } catch {
      // Ignore malformed bech32 tokens
    }
  }
  return [...pubkeys];
}

export interface BuildArticleTagsInput {
  identifier: string;
  title: string;
  subtitle?: string;
  coverImage?: string;
  coverAlt?: string;
  tags: string[];
  markdownContent: string;
  nowSecs: number;
  sensitive?: boolean;
}

/**
 * Build the NIP-23 (kind 30023) tag array for a zap.cooking Read.
 * Preserves exact compatibility with the legacy LongformEditorModal:
 * - `d`, `title` (≤200), optional `summary` (≤300)
 * - validated `http:`/`https:` `image` + NIP-92 `imeta` with cover alt text
 * - `published_at`
 * - `['t', 'zapreads']` + up to 20 deduplicated sanitized topic tags
 * - `p` tags for all `nostr:npub`/`nostr:nprofile` mentions
 * - optional `content-warning` if NSFW is enabled
 */
export function buildArticleEventTags(input: BuildArticleTagsInput): string[][] {
  const tags: string[][] = [];
  const sanitizedTitle = input.title.trim().substring(0, 200);
  tags.push(['d', input.identifier]);
  tags.push(['title', sanitizedTitle]);

  const subtitle = (input.subtitle || '').trim();
  if (subtitle) {
    tags.push(['summary', subtitle.substring(0, 300)]);
  }

  const cover = (input.coverImage || '').trim();
  if (cover) {
    try {
      const { protocol } = new URL(cover);
      if (protocol === 'http:' || protocol === 'https:') {
        tags.push(['image', cover]);
        const alt = (input.coverAlt || '').trim();
        if (alt) {
          tags.push(buildImetaTagWithAlt(cover, alt));
        }
      }
    } catch {
      // Invalid cover URL — omit rather than publishing a broken tag.
    }
  }

  tags.push(['published_at', String(input.nowSecs)]);
  tags.push(['t', ARTICLE_TAG]);

  const seenTopics = new Set<string>([ARTICLE_TAG]);
  let topicCount = 0;
  for (const raw of input.tags) {
    if (topicCount >= 20) break;
    const clean = sanitizeArticleTag(raw);
    // A recipe tag would turn the article into a recipe.
    if (!clean || seenTopics.has(clean) || isRecipeOnlyTag(clean)) continue;
    seenTopics.add(clean);
    tags.push(['t', clean]);
    topicCount++;
  }

  for (const pk of extractMentionPubkeys(input.markdownContent)) {
    tags.push(['p', pk]);
  }

  if (input.sensitive) {
    tags.push(['content-warning', '']);
  }

  return tags;
}

/**
 * Best-effort check whether this author already has a published `kind 30023`
 * event with the given `d` slug. Times out quickly so offline/slow relays
 * never block typing.
 */
export async function checkArticleSlugCollision(
  ndk: NDK | null | undefined,
  pubkey: string,
  identifier: string,
  timeoutMs = 2000
): Promise<boolean> {
  if (!ndk || !pubkey || !identifier) return false;
  try {
    const existing = await Promise.race([
      ndk.fetchEvent({ kinds: [30023], authors: [pubkey], '#d': [identifier] }),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs))
    ]);
    return existing !== null;
  } catch {
    return false;
  }
}
