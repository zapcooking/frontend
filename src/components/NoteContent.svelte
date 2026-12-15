<script lang="ts">
  import { nip19 } from 'nostr-tools';
  import { scanNostrRefs, type ScannedRef } from '$lib/nostrRefScan';
  import { truncateAtUrlBoundary } from '$lib/noteTruncate';
  import { goto } from '$app/navigation';
  import type { NDKEvent } from '@nostr-dev-kit/ndk';
  import { ndk } from '$lib/nostr';
  import { GATED_RECIPE_KIND, RECIPE_TAGS } from '$lib/consts';
  import { VIDEO_KINDS } from '$lib/nip71';
  import ProfileLink from './ProfileLink.svelte';
  import NoteEmbed from './NoteEmbed.svelte';
  import NofferButton from './clink/NofferButton.svelte';
  import LinkPreview from './LinkPreview.svelte';
  import VideoPreview from './VideoPreview.svelte';
  import TwitterEmbed from './TwitterEmbed.svelte';
  import YouTubeEmbed from './YouTubeEmbed.svelte';
  import MediaCarousel from './MediaCarousel.svelte';
  import CheffyMediaReview from './CheffyMediaReview.svelte';
  import { processContentWithProfiles } from '$lib/contentProcessor';
  import { isImageUrl, isVideoUrl, filterImageUrls } from '$lib/imageUrls';
  import { isBlossomUri } from '$lib/blossomUri';
  import { resolveBlossomUri } from '$lib/blossomUriResolver';
  import { browser } from '$app/environment';
  import { imetaAltByUrl, parseImeta } from '$lib/feed/imeta';
  import MediaLightbox from './MediaLightbox.svelte';
  import LightningInvoiceCard from './LightningInvoiceCard.svelte';
  import QuotesIcon from 'phosphor-svelte/lib/Quotes';
  import { optimizeImageUrl } from '$lib/imageOptimizer';
  import { retryOriginal } from '$lib/imageRetry';
  import WarningIcon from 'phosphor-svelte/lib/Warning';
  import { getContentWarning } from '$lib/contentWarning';
  import { deletedEventIds } from '$lib/eventDeletion';
  import {
    noteTranslations,
    toggleNoteTranslationOriginal,
    clearNoteTranslation
  } from '$lib/noteTranslationStore';

  export let content: string;
  export let className: string = '';
  export let showLinkPreviews: boolean = true;
  export let showNostrEmbeds: boolean = true;
  export let embedDepth: number = 0; // Track nesting depth to prevent infinite recursion
  export let collapsible: boolean = true; // Enable collapsible long content
  export let maxLength: number = 1000; // Character limit before collapse — was 500, then 1500; 1000 keeps long recipes expandable without dominating the feed
  export let event: NDKEvent | undefined = undefined;

  let isExpanded: boolean = false;
  let cwRevealed = false;
  let lastCwEventId = '';
  $: if ((event?.id || '') !== lastCwEventId) {
    lastCwEventId = event?.id || '';
    cwRevealed = false;
  }
  $: contentWarning = getContentWarning(event);
  $: isDeletedLocally = Boolean(event?.id && $deletedEventIds.has(event.id));
  $: translationState = event?.id ? $noteTranslations.get(event.id) : undefined;

  // Image modal state — navigation, keyboard, and swipe live inside
  // MediaLightbox.
  let imageModalOpen = false;
  let allImageUrls: string[] = [];
  let selectedImageIndex = 0;

  function openImageModal(_imageUrl: string, index: number) {
    selectedImageIndex = index;
    imageModalOpen = true;
  }

  function closeImageModal() {
    imageModalOpen = false;
    selectedImageIndex = 0;
  }

  // Image URLs from parsed content, deduplicated ($lib/imageUrls is the
  // shared source of truth for detection). Dedup keeps the lightbox
  // correct for notes that post the same image twice: every open site
  // resolves its pane via allImageUrls.indexOf(url), so both rendered
  // occurrences land on the single pane that shows that image.
  $: allImageUrls = filterImageUrls(
    finalParsedContent
      .filter((part: any) => part.type === 'url' && part.url && !part.bare)
      .map((p: any) => p.url)
  );

  // NIP-92 imeta alt text, keyed by media URL, for screen readers.
  $: altByUrl = event ? imetaAltByUrl(event) : new Map();

  // BUD-10 `blossom:` URIs name no server — resolve each one to a concrete
  // https URL before any media tag uses it as src. Everything else stays
  // keyed by the original URI (alt text, lightbox pane indexing), so only
  // the src goes through `srcOf`.
  let resolvedBlossomUrls: Record<string, string> = {};
  let pendingBlossomResolutions: Record<string, Promise<string | null> | undefined> = {};
  $: srcOf = (url: string) => resolvedBlossomUrls[url] ?? url;
  $: blossomMediaUrls = [...new Set(allImageUrls.filter(isBlossomUri))];
  $: kickBlossomResolution(blossomMediaUrls);
  function kickBlossomResolution(urls: string[]) {
    if (!browser) return;
    for (const url of urls) {
      if (resolvedBlossomUrls[url] || pendingBlossomResolutions[url]) continue;
      const task = resolveBlossomUri(url).then((hit) => {
        delete pendingBlossomResolutions[url];
        if (hit && resolvedBlossomUrls[url] !== hit) {
          resolvedBlossomUrls = { ...resolvedBlossomUrls, [url]: hit };
        }
        return hit;
      });
      pendingBlossomResolutions[url] = task;
    }
  }

  $: parsedImeta = event ? parseImeta(event) : [];

  $: blurhashByUrl = new Map(
    parsedImeta.filter((m) => m.blurhash).map((m) => [m.url, m.blurhash as string])
  );

  $: dimByUrl = new Map(
    parsedImeta.filter((m) => m.dim).map((m) => [m.url, m.dim as { w: number; h: number }])
  );

  let rawFallbackUrls = new Set<string>();

  function optimizeCarouselUrl(url: string, kind: 'single' | 'tile'): string {
    return optimizeImageUrl(url, { width: kind === 'single' ? 960 : 540 });
  }


  function handleImageError(e: Event) {
    const target = e.target as HTMLImageElement;
    if (target) target.style.display = 'none';
  }

  // x.com/USER/status/ID or twitter.com/USER/status/ID, tolerating a
  // trailing /photo/1, /video/1, or query string.
  const TWITTER_STATUS_RE =
    /^https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/[^/]+\/status(?:es)?\/\d+/i;
  const isTwitterStatus = (url?: string): boolean => !!url && TWITTER_STATUS_RE.test(url);

  // Parse a start-time token (?t= / &start=) into seconds. Accepts a bare
  // number ("90") or a duration ("1m30s", "1h2m3s").
  function parseYouTubeStart(t: string | null): number {
    if (!t) return 0;
    if (/^\d+$/.test(t)) return parseInt(t, 10);
    const m = t.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
    if (!m || !m[0]) return 0;
    return (+(m[1] || 0)) * 3600 + (+(m[2] || 0)) * 60 + (+(m[3] || 0));
  }

  // Extract a YouTube video id (+ optional start offset) from the common URL
  // shapes: youtu.be/ID, youtube.com/watch?v=ID, /embed/ID, /shorts/ID,
  // /live/ID, /v/ID. Returns null for anything that isn't a YouTube video.
  function parseYouTube(url: string): { id: string; start: number } | null {
    let u: URL;
    try {
      // Notes sometimes carry HTML-escaped query separators (`&amp;t=`);
      // unescape them so searchParams sees `t`/`start` rather than `amp;t`.
      u = new URL(url.replace(/&amp;/g, '&'));
    } catch {
      return null;
    }
    const host = u.hostname.replace(/^www\./, '');
    let id = '';
    if (host === 'youtu.be') {
      id = u.pathname.slice(1).split('/')[0];
    } else if (
      host === 'youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'music.youtube.com' ||
      host === 'youtube-nocookie.com'
    ) {
      if (u.pathname === '/watch') {
        id = u.searchParams.get('v') || '';
      } else {
        const m = u.pathname.match(/^\/(?:embed|shorts|live|v)\/([^/?#]+)/);
        if (m) id = m[1];
      }
    }
    if (!/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
    return { id, start: parseYouTubeStart(u.searchParams.get('t') || u.searchParams.get('start')) };
  }

  const isYouTube = (url?: string): boolean => !!url && parseYouTube(url) !== null;

  function isMediaPart(part?: { type?: string; url?: string; bare?: boolean }): boolean {
    return Boolean(
      part?.type === 'url' && !part.bare && part.url && (isImageUrl(part.url) || isVideoUrl(part.url))
    );
  }

  // Collapse media URLs (and consecutive runs, ignoring whitespace between
  // them) into `media-gallery` parts so single photos and galleries share
  // the same full-width rendering and lightbox behavior.
  function groupMediaRuns(parts: any[]): any[] {
    const out: any[] = [];
    let i = 0;
    while (i < parts.length) {
      const part = parts[i];
      if (isMediaPart(part)) {
        const urls: string[] = [part.url];
        let j = i + 1;
        while (j < parts.length) {
          const next = parts[j];
          if (isMediaPart(next)) {
            urls.push(next.url);
            j++;
            continue;
          }
          // Swallow whitespace-only text that sits between two media
          // URLs (typically the newline separating pasted links).
          if (
            next.type === 'text' &&
            next.content.trim() === '' &&
            isMediaPart(parts[j + 1])
          ) {
            j++;
            continue;
          }
          break;
        }
        out.push({ type: 'media-gallery', urls, key: `gallery-${part.key ?? i}` });
        i = j;
        continue;
      }
      out.push(part);
      i++;
    }
    return out;
  }

  // A URL "on a bare line" owns its whole line: nothing but whitespace
  // before or after it on that line. Such a URL keeps its preview card in
  // place; a URL typed mid-sentence (#989) renders as an inline link and
  // its card moves to the end of the note (trailingPreviewUrls).
  function isOwnLineUrl(text: string, index: number, length: number): boolean {
    const lineStart = text.lastIndexOf('\n', index) + 1;
    const lineEndAt = text.indexOf('\n', index + length);
    const lineEnd = lineEndAt === -1 ? text.length : lineEndAt;
    return (
      WHITESPACE_ONLY.test(text.slice(lineStart, index)) &&
      WHITESPACE_ONLY.test(text.slice(index + length, lineEnd))
    );
  }

  function isBlockPart(part?: {
    type?: string;
    prefix?: string;
    url?: string;
    bare?: boolean;
    ownLine?: boolean;
  }) {
    if (!part?.type) return false;
    if (part.type === 'nostr') {
      // nevent1, note1, and naddr1 are all block-level embedded content
      return part.prefix === 'nevent1' || part.prefix === 'note1' || part.prefix === 'naddr1';
    }
    if (part.type === 'url') {
      if (!part.url) return false;
      // Bare domains stay inline links — a fuzzy match is an inference, and
      // it must never grow into a media gallery or a preview card.
      if (part.bare) return false;
      // Media and video embeds keep their block treatment wherever they
      // appear: authors nearly always put those on their own lines, and
      // shrinking them to inline text would hide the content.
      if (isImageUrl(part.url) || isVideoUrl(part.url) || isYouTube(part.url)) return true;
      // A link preview card stays in place only when the URL owns its line.
      // A URL typed mid-sentence (#989) renders as an inline link instead;
      // its card is collected at the end of the note (trailingPreviewUrls)
      // so it never interrupts the sentence.
      return showLinkPreviews && part.ownLine === true;
    }
    return false;
  }

  // Parse content and create clickable links for URLs, hashtags, and nostr references
  function parseContent(text: string, tags?: string[][]) {
    const hashtagRegex = /#[\w]+/g;

    const parts = [];
    let lastIndex = 0;
    let match;
    let keyCounter = 0;

    // Links + nostr references, with or without the `nostr:` prefix.
    // Lives in $lib/nostrRefScan so the regex is unit-testable.
    const urlMatches: ScannedRef[] = scanNostrRefs(text);

    // Helper to check if index is inside a URL/nostr reference
    function isInUrl(index: number): boolean {
      return urlMatches.some((m) => index >= m.index && index < m.index + m.content.length);
    }

    // Find all hashtags (excluding those inside URLs)
    const hashtagMatches: Array<{ index: number; content: string }> = [];
    hashtagRegex.lastIndex = 0;
    while ((match = hashtagRegex.exec(text)) !== null) {
      // Only include hashtag if it's not inside a URL
      if (!isInUrl(match.index)) {
        hashtagMatches.push({
          index: match.index,
          content: match[0]
        });
      }
    }

    // Combine and sort all matches by index
    const allMatches = [
      ...hashtagMatches.map((m) => ({ ...m, type: 'hashtag' as const })),
      ...urlMatches
    ].sort((a, b) => a.index - b.index);

    // Process matches in order
    for (const match of allMatches) {
      // Add text before this match
      if (match.index > lastIndex) {
        parts.push({
          type: 'text',
          content: text.substring(lastIndex, match.index),
          key: `text-${keyCounter++}`
        });
      }

      if (match.type === 'hashtag') {
        parts.push({
          type: 'hashtag',
          content: match.content,
          key: `hashtag-${keyCounter++}`
        });
      } else if (match.type === 'url') {
        parts.push({
          type: 'url',
          content: match.content,
          url: match.url,
          bare: match.bare,
          ownLine: isOwnLineUrl(text, match.index, match.content.length),
          key: `url-${keyCounter++}`
        });
      } else if (match.type === 'nostr') {
        parts.push({
          type: 'nostr',
          content: match.content,
          prefix: match.prefix,
          data: match.data,
          key: `nostr-${keyCounter++}`
        });
      } else if (match.type === 'legacy-mention') {
        // Legacy NIP-08 mention: `#[N]` points at tags[N] — the pre-NIP-27
        // convention (Damus-era 2023 clients) older notes still use, e.g.
        // badge posts listing people as #[1]…#[39]. A resolvable p tag
        // re-enters the pipeline as an ordinary npub part (profile link);
        // an e tag as a note part (embed). Anything else — out of range,
        // malformed, t-tags — stays literal text.
        const tag = tags?.[match.tagIndex ?? -1];
        const value = tag?.[1];
        if (tag?.[0] === 'p' && value) {
          const npub = nip19.npubEncode(value);
          parts.push({
            type: 'nostr',
            content: npub,
            prefix: 'npub1',
            data: npub.slice('npub1'.length),
            key: `nostr-${keyCounter++}`
          });
        } else if (tag?.[0] === 'e' && value) {
          const note = nip19.noteEncode(value);
          parts.push({
            type: 'nostr',
            content: note,
            prefix: 'note1',
            data: note.slice('note1'.length),
            key: `nostr-${keyCounter++}`
          });
        } else {
          parts.push({
            type: 'text',
            content: match.content,
            key: `text-${keyCounter++}`
          });
        }
      }

      lastIndex = match.index + match.content.length;
    }

    // Add any remaining text
    if (lastIndex < text.length) {
      parts.push({
        type: 'text',
        content: text.substring(lastIndex),
        key: `text-${keyCounter++}`
      });
    }

    // If no matches, return the whole text as a single part
    if (parts.length === 0) {
      parts.push({
        type: 'text',
        content: text,
        key: `text-${keyCounter++}`
      });
    }

    return parts;
  }

  function handleHashtagClick(hashtag: string) {
    // Navigate to tag page (remove #)
    const tag = hashtag.slice(1);
    goto(`/tag/${tag}`);
  }

  function handleNostrClick(nostrId: string) {
    // Navigate to the nostr reference. The parsed content keeps the
    // `nostr:` URI scheme on the string; the route doesn't take it, and
    // leaving it on lands the reader at /nostr:nevent1... instead.
    goto(`/${nostrId.replace(/^nostr:/i, '')}`);
  }

  // Addressable events don't go through the [nip19] route: recipes and
  // articles live on type-specific pages, and which one an naddr belongs
  // to isn't knowable from the address alone. NoteEmbed decides after
  // fetching the event; a compact chip has to do the same on click.
  async function openAddressable(ref: string) {
    const clean = ref.replace(/^nostr:/i, '');
    let decoded: ReturnType<typeof nip19.decode>;
    try {
      decoded = nip19.decode(clean);
    } catch {
      return;
    }
    if (decoded.type !== 'naddr') return;
    const { kind, pubkey, identifier } = decoded.data;
    // NIP-71 video lives on the generic note page (it renders video kinds
    // itself) — no fetch needed here, the kind says so.
    if (VIDEO_KINDS.includes(kind)) {
      goto(`/${clean}`);
      return;
    }
    if (kind === GATED_RECIPE_KIND) {
      goto(`/recipe/${clean}`);
      return;
    }
    let isRecipe = false;
    try {
      const fetched = await Promise.race([
        $ndk.fetchEvent({ kinds: [kind], authors: [pubkey], '#d': [identifier] }),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000))
      ]);
      isRecipe =
        !!fetched &&
        fetched.tags.some(
          (t) => t[0] === 't' && RECIPE_TAGS.includes((t[1] || '').toLowerCase())
        );
    } catch {
      // Relay unreachable: the article route still resolves the naddr.
    }
    goto(isRecipe ? `/recipe/${clean}` : `/reads/${clean}`);
  }

  // Check if content should be collapsed
  $: shouldCollapse = collapsible && content.length > maxLength;
  // Truncation lives in $lib/noteTruncate so it's unit-testable and shares
  // the scanner as its source of truth for what counts as a linkable token.
  $: displayContent = shouldCollapse && !isExpanded ? truncateAtUrlBoundary(content, maxLength) : content;
  $: finalParsedContent = splitLightningInvoices(parseContent(displayContent, event?.tags));
  // Whitespace, including zero-width / BOM characters that String.trim() leaves
  // behind but that still occupy a line box under white-space: pre-wrap.
  const WHITESPACE_ONLY = /^[\s\u200B\u200C\u200D\u2060\uFEFF]*$/;
  const isWhitespaceText = (p?: { type?: string; content?: string }) =>
    p?.type === 'text' && WHITESPACE_ONLY.test(p.content ?? '');
  const isBlockOrMedia = (p?: { type?: string; prefix?: string; url?: string }) =>
    p?.type === 'media-gallery' || isBlockPart(p);
  // Edge trims remove only *complete* blank lines (everything up to/from the
  // newline nearest the content, zero-width chars included) so same-line
  // indentation before the first character or after the last is preserved.
  const LEADING_BLANK_LINES = /^[\s\u200B\u200C\u200D\u2060\uFEFF]*\n/;
  const TRAILING_BLANK_LINES = /\n[\s\u200B\u200C\u200D\u2060\uFEFF]*$/;

  // Strip whitespace-only text parts that only add dead vertical space: the
  // ones at the very start/end of the note, and the blank lines authors leave
  // around images/embeds (which bring their own margins). Under pre-wrap those
  // render as full empty lines — e.g. the big gap between a trailing image and
  // the action bar. Blank lines strictly between two text runs are kept so
  // intentional paragraph breaks survive.
  function normalizeParts<T extends { type: string; content?: string }>(parts: T[]): T[] {
    const out = parts.filter((p, i) => {
      if (!isWhitespaceText(p)) return true;
      const atEdge = i === 0 || i === parts.length - 1;
      const nearBlock = isBlockOrMedia(parts[i - 1]) || isBlockOrMedia(parts[i + 1]);
      return !(atEdge || nearBlock);
    });
    if (out.length && out[0].type === 'text') {
      out[0] = { ...out[0], content: (out[0].content ?? '').replace(LEADING_BLANK_LINES, '') };
    }
    if (out.length && out[out.length - 1].type === 'text') {
      const last = out[out.length - 1];
      out[out.length - 1] = { ...last, content: (last.content ?? '').replace(TRAILING_BLANK_LINES, '') };
    }
    return out;
  }

  $: renderParts = normalizeParts(groupMediaRuns(finalParsedContent));
  $: firstMediaIndex = renderParts.findIndex((part: any) => part.type === 'media-gallery');
  // Preview-eligible URLs typed mid-sentence: their cards render in a
  // block at the end of the note (#989) so they never interrupt a
  // sentence. Images, videos, YouTube and tweet embeds keep their inline
  // treatment; bare domains are already inline links.
  $: trailingPreviewUrls = [
    ...new Set(
      finalParsedContent
        .filter(
          (p: any) =>
            p.type === 'url' &&
            p.url &&
            !p.bare &&
            p.ownLine === false &&
            !isImageUrl(p.url) &&
            !isVideoUrl(p.url) &&
            !isYouTube(p.url) &&
            !isTwitterStatus(p.url)
        )
        .map((p: any) => p.url)
    )
  ];

  const LIGHTNING_REGEX = /(?:(?:lightning|nostr):)?((lnbc|lntb|lnbcrt)[a-z0-9]{50,})/gi;

  function splitLightningInvoices(parts: any[]): any[] {
    const out: any[] = [];
    let keyCounter = 0;
    for (const part of parts) {
      if (part.type !== 'text') { out.push(part); continue; }
      LIGHTNING_REGEX.lastIndex = 0;
      const text: string = part.content;
      let last = 0;
      let m;
      while ((m = LIGHTNING_REGEX.exec(text)) !== null) {
        if (m.index > last) {
          out.push({ type: 'text', content: text.slice(last, m.index), key: `text-ln-${keyCounter++}` });
        }
        out.push({ type: 'lightning', invoice: m[0].replace(/^(?:lightning|nostr):/i, ''), key: `ln-${keyCounter++}` });
        last = m.index + m[0].length;
      }
      if (last === 0) {
        // No invoice matched — keep the original text part untouched.
        out.push(part);
      } else if (last < text.length) {
        // Trailing text after the final match.
        out.push({ type: 'text', content: text.slice(last), key: `text-ln-${keyCounter++}` });
      }
    }
    return out;
  }

  // Preload profiles when content changes
  $: if (content) {
    processContentWithProfiles(content);
  }

  function toggleExpanded() {
    isExpanded = !isExpanded;
  }
</script>

<!-- white-space: pre-wrap lives on the text spans, NOT this container. On the
     container it would also render the template's own inter-block whitespace
     (newlines/indentation between the {#each}/{#if} branches) as literal text,
     leaving a ~1-line dead gap after the last block element (e.g. below a
     trailing image) on every note. Per-span pre-wrap keeps the author's real
     newlines while letting the container collapse template whitespace. -->
<div class="break-words note-content {className} w-full">
  {#if isDeletedLocally}
    <p class="text-sm italic text-caption py-2">This note was deleted.</p>
  {:else}
    {#if contentWarning !== null && !cwRevealed}
      <div
        class="rounded-xl p-3.5 border flex items-center justify-between gap-3 my-1"
        style="background-color: var(--color-input-bg); border-color: var(--color-input-border);"
      >
        <div class="flex items-start gap-2 min-w-0">
          <WarningIcon size={18} class="text-amber-500 shrink-0 mt-0.5" weight="fill" />
          <div class="min-w-0">
            <p class="text-sm font-medium" style="color: var(--color-text-primary);">
              Content Warning{contentWarning ? `: ${contentWarning}` : ''}
            </p>
            <p class="text-xs text-caption">Marked sensitive by the author (NIP-36)</p>
          </div>
        </div>
        <button
          type="button"
          on:click|stopPropagation={() => (cwRevealed = true)}
          class="px-3 py-1.5 rounded-lg text-xs font-medium bg-accent-gray hover:opacity-80 shrink-0"
          style="color: var(--color-text-primary);"
        >
          Show
        </button>
      </div>
    {:else}
      {#if contentWarning !== null}
        <div class="flex items-center justify-between gap-2 text-xs text-amber-600 dark:text-amber-400 mb-1.5">
          <span class="inline-flex items-center gap-1">
            <WarningIcon size={13} weight="fill" />
            CW{contentWarning ? `: ${contentWarning}` : ''}
          </span>
          <button
            type="button"
            on:click|stopPropagation={() => (cwRevealed = false)}
            class="underline hover:opacity-80"
          >
            Hide
          </button>
        </div>
      {/if}

      {#if translationState && event?.id}
        <div
          class="mb-2 p-2.5 rounded-lg border text-sm"
          style="background-color: var(--color-input-bg); border-color: var(--color-input-border);"
        >
          {#if translationState.status === 'loading'}
            <p class="text-xs text-caption">Translating…</p>
          {:else if translationState.status === 'error'}
            <div class="flex items-center justify-between gap-2 text-xs text-red-500">
              <span>Could not translate: {translationState.error}</span>
              <button
                type="button"
                class="underline"
                on:click|stopPropagation={() => event?.id && clearNoteTranslation(event.id)}
              >
                Dismiss
              </button>
            </div>
          {:else if translationState.status === 'done'}
            <div class="flex items-center justify-between gap-2 text-[11px] text-caption mb-1">
              <span>
                Translated{translationState.sourceLang ? ` from ${translationState.sourceLang.toUpperCase()}` : ''}
                → {(translationState.targetLang || 'en').toUpperCase()}
              </span>
              <div class="flex items-center gap-2">
                <button
                  type="button"
                  class="text-primary hover:underline"
                  on:click|stopPropagation={() => event?.id && toggleNoteTranslationOriginal(event.id)}
                >
                  {translationState.showingOriginal ? 'Show translation' : 'Show original'}
                </button>
                <button
                  type="button"
                  class="hover:underline"
                  on:click|stopPropagation={() => event?.id && clearNoteTranslation(event.id)}
                >
                  ×
                </button>
              </div>
            </div>
            {#if !translationState.showingOriginal && translationState.text}
              <p class="whitespace-pre-wrap break-words" style="color: var(--color-text-primary);">
                {translationState.text}
              </p>
            {/if}
          {/if}
        </div>
      {/if}

      {#if !translationState || translationState.status !== 'done' || translationState.showingOriginal}
  <div class="note-content-body" class:collapsed={shouldCollapse && !isExpanded}>
  {#each renderParts as part, i (part.key)}
    {#if part.type === 'text'}<span class="whitespace-pre-wrap break-words">{part.content}</span>
    {:else if part.type === 'media-gallery'}
      <!-- Single photos fill the column; consecutive media URLs render
           as a swipeable carousel with peeking 4:5 tiles. -->
      <div class="my-1">
        {#if event && i === firstMediaIndex}
          <CheffyMediaReview {event}>
            <MediaCarousel
              items={part.urls}
              {altByUrl}
              srcOf={srcOf}
              optimizeUrl={optimizeCarouselUrl}
              onItemClick={(url) => {
                const index = allImageUrls.indexOf(url);
                openImageModal(url, index >= 0 ? index : 0);
              }}
            />
          </CheffyMediaReview>
        {:else}
          <MediaCarousel
            items={part.urls}
            {altByUrl}
            srcOf={srcOf}
            optimizeUrl={optimizeCarouselUrl}
            onItemClick={(url) => {
              const index = allImageUrls.indexOf(url);
              openImageModal(url, index >= 0 ? index : 0);
            }}
          />
        {/if}
      </div>
    {:else if part.type === 'hashtag'}
      <button
        class="hashtag-pill inline-flex items-center px-2 py-0.5 rounded-full font-medium transition-colors cursor-pointer"
        on:click={() => handleHashtagClick(part.content)}
      >
        {part.content}
      </button>
    {:else if part.type === 'url'}
      {#if part.bare && part.url}
        <!-- Scheme-less domain the author clearly meant as a link
             ("see zap.cooking/pow"). Inline only — no preview card, media
             or embed cascade — so a fuzzy false positive ("oven.to") costs
             at most a stray underline, never a loaded card. -->
        <a
          href={part.url}
          target="_blank"
          rel="noopener noreferrer"
          class="text-primary hover:text-[var(--color-text-primary)] hover:underline break-all"
        >
          {part.content}
        </a>
      {:else if part.url && isImageUrl(part.url)}
        {@const imageUrl = part.url || ''}
        {@const resolvedImageUrl = srcOf(imageUrl)}
        {@const imageDim = dimByUrl.get(imageUrl)}
        {@const imageIndex = allImageUrls.indexOf(imageUrl)}
        <div class="my-1">
          <button
            class="block cursor-pointer focus:outline-none focus:ring-2 focus:ring-primary rounded-lg"
            on:click={() => openImageModal(imageUrl, imageIndex >= 0 ? imageIndex : 0)}
          >
            <img
              src={rawFallbackUrls.has(resolvedImageUrl)
                ? resolvedImageUrl
                : optimizeImageUrl(resolvedImageUrl, { width: 960 })}
              alt={altByUrl.get(imageUrl) || ''}
              width={imageDim?.w}
              height={imageDim?.h}
              style={imageDim ? `aspect-ratio: ${imageDim.w} / ${imageDim.h};` : undefined}
              class="max-w-full rounded-lg max-h-96 object-contain hover:opacity-95 transition-opacity"
              loading="lazy"
              decoding="async"
              on:error={(e) => {
                const img = e.currentTarget;
                if (
                  img instanceof HTMLImageElement &&
                  retryOriginal(rawFallbackUrls, img.currentSrc || img.src, resolvedImageUrl)
                ) {
                  rawFallbackUrls = new Set(rawFallbackUrls);
                  return;
                }
                handleImageError(e);
              }}
            />
          </button>
        </div>
      {:else if part.url && isYouTube(part.url)}
        {@const yt = parseYouTube(part.url)}
        {#if yt}
          <YouTubeEmbed videoId={yt.id} start={yt.start} />
        {/if}
      {:else if part.url && isVideoUrl(part.url)}
        <VideoPreview url={part.url} />
      {:else if part.url && isTwitterStatus(part.url)}
        <TwitterEmbed tweetUrl={part.url} />
      {:else if showLinkPreviews && part.url && part.ownLine}
        <!-- Bare-line URL: the card stays in place. -->
        <LinkPreview url={part.url} />
      {:else}
        <a
          href={part.url}
          target="_blank"
          rel="noopener noreferrer"
          class="text-primary hover:text-[var(--color-text-primary)] hover:underline break-all"
        >
          {part.content}
        </a>
      {/if}
    {:else if part.type === 'nostr'}
      {#if part.prefix === 'nprofile1' || part.prefix === 'npub1'}
        <ProfileLink
          nostrString={part.content}
          colorClass="text-primary hover:text-[var(--color-text-primary)]"
        />
      {:else if part.prefix === 'nevent1' || part.prefix === 'note1'}
        {#if showNostrEmbeds}
          <NoteEmbed nostrString={part.content} depth={embedDepth} />
        {:else}
          <div class="my-1">
            <button
              class="quoted-chip"
              on:click|stopPropagation|preventDefault={() => handleNostrClick(part.content)}
            >
              <QuotesIcon size={12} weight="fill" />
              Quoted note
            </button>
          </div>
        {/if}
      {:else if part.prefix === 'naddr1'}
        <!-- Addressable event (recipe, article, etc.) - render as embedded content -->
        {#if showNostrEmbeds}
          <NoteEmbed nostrString={part.content} depth={embedDepth} />
        {:else}
          <div class="my-1">
            <button
              class="quoted-chip"
              on:click|stopPropagation|preventDefault={() => openAddressable(part.content)}
            >
              <QuotesIcon size={12} weight="fill" />
              Quoted post
            </button>
          </div>
        {/if}
      {:else if part.prefix === 'noffer1'}
        <!-- CLINK static offer — render an inline "⚡ Pay" pill that opens
             NofferPayModal. Matches the bxrd.app affordance. -->
        <NofferButton noffer={part.content} />
      {:else}
        <button
          class="text-primary hover:text-[var(--color-text-primary)] hover:underline cursor-pointer"
          on:click={() => handleNostrClick(part.content)}
        >
          {part.content}
        </button>
      {/if}
    {:else if part.type === 'lightning'}
      <LightningInvoiceCard invoice={part.invoice} {event} />
    {/if}
  {/each}

  {#if trailingPreviewUrls.length}
    <!-- Preview cards for URLs typed mid-sentence: collected here so they
         never split a sentence (see isOwnLineUrl / #989). -->
    {#each trailingPreviewUrls as previewUrl (previewUrl)}
      <div class="mt-2">
        <LinkPreview url={previewUrl} />
      </div>
    {/each}
  {/if}
  </div>

  {#if shouldCollapse}
    <div class="mt-3 flex justify-center">
      <button
        on:click={toggleExpanded}
        class="text-sm font-medium transition-colors inline-flex items-center gap-1"
        style="color: var(--color-primary);"
      >
        {isExpanded ? 'View less' : 'View more'}
        <svg
          class="w-4 h-4 transition-transform {isExpanded ? 'rotate-180' : ''}"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" />
        </svg>
      </button>
    </div>
  {/if}
      {/if}
    {/if}
  {/if}
</div>

<!-- Image Modal -->
{#if imageModalOpen}
  <MediaLightbox
    images={allImageUrls.map((url) => ({ url: srcOf(url), alt: altByUrl.get(url) || '' }))}
    blurhashByUrl={blurhashByUrl}
    bind:index={selectedImageIndex}
    onClose={closeImageModal}
  />
{/if}

<style>
  /* Collapsed previews fade the last ~2 lines out under the "View more"
     toggle instead of ending on a hard half-line: the fade tells the
     reader text continues, and (with the line-complete cut) never hides
     the start of a sentence, only its tail. */
  .note-content-body.collapsed {
    max-height: 30rem;
    overflow: hidden;
    -webkit-mask-image: linear-gradient(to bottom, black calc(100% - 5.5rem), transparent);
    mask-image: linear-gradient(to bottom, black calc(100% - 5.5rem), transparent);
  }

  /* First block element gets more top margin */
  .note-content :global(> div:first-of-type),
  .note-content :global(> a:first-of-type) {
    margin-top: 0.5rem;
  }

  /* Reduce space between consecutive block elements */
  .note-content :global(> div + div),
  .note-content :global(> a + div),
  .note-content :global(> div + a) {
    margin-top: 0.125rem;
  }

  /* Hashtag pill - light mode (default) */
  .hashtag-pill {
    background-color: var(--color-hashtag-bg);
    color: var(--color-hashtag-text);
  }
  .hashtag-pill:hover {
    background-color: var(--color-hashtag-hover-bg);
    color: var(--color-hashtag-hover-text);
  }

  /* Hashtag pill - dark mode */
  :global(html.dark) .hashtag-pill {
    background-color: var(--color-hashtag-bg);
    color: var(--color-hashtag-text);
  }
  :global(html.dark) .hashtag-pill:hover {
    background-color: var(--color-hashtag-hover-bg);
    color: var(--color-hashtag-hover-text);
  }

  /* Stand-in for a quote where the full embed is suppressed — thread
     ancestors and reply rows keep their rows compact by passing
     showNostrEmbeds={false}, and the reference used to render as nothing
     at all, so the quote silently vanished from the note. */
  .quoted-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    padding: 0.125rem 0.5rem;
    border: 1px solid var(--color-input-border);
    border-radius: 9999px;
    color: var(--color-caption);
    font-size: 0.75rem;
    font-weight: 500;
    cursor: pointer;
    transition:
      color 120ms ease,
      border-color 120ms ease;
  }
  .quoted-chip:hover {
    color: var(--color-text-primary);
    border-color: var(--color-text-caption);
  }
</style>
