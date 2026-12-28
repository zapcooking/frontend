<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { nip19 } from 'nostr-tools';
  import { browser } from '$app/environment';
  import { ndk } from '$lib/nostr';
  import { mutedPubkeys } from '$lib/muteListStore';
  import { hiddenPosts, reportedPosts } from '$lib/deletedPosts';
  import { isHiddenRecipeEvent } from '$lib/consts';
  import CustomAvatar from './CustomAvatar.svelte';
  import AuthorName from './AuthorName.svelte';
  import { formatDistanceToNow } from 'date-fns';
  import { goto } from '$app/navigation';
  import type { NDKEvent } from '@nostr-dev-kit/ndk';
  import ClientAttribution from './ClientAttribution.svelte';
  import LightningIcon from 'phosphor-svelte/lib/Lightning';
  import { decode } from '@gandlaf21/bolt11-decode';
  import { extractZapAmountSats } from '$lib/zapAmount';
  import { formatAmount } from '$lib/utils';
  import NoteContent from './NoteContent.svelte';
  import SensitiveCover from './SensitiveCover.svelte';
  import { getImageOrPlaceholder } from '$lib/placeholderImages';
  import { parseClientTag } from '$lib/clientTag';
  import { CLIENT_TAG_IDENTIFIER, RECIPE_TAGS } from '$lib/consts';
  import { eventPath } from '$lib/utils/eventUrl';
  import { rememberNote } from '$lib/shownNotes';
  import { isVideoKind, isAddressableVideoKind } from '$lib/nip71';
  import { fetchVideoByCoordinate } from '$lib/videoFetch';
  import VideoEmbedCard from './VideoEmbedCard.svelte';

  export let nostrString: string;
  export let boostAmount: number = 0; // Optional boost amount in sats (passed from parent)
  export let depth: number = 0; // Prevent infinite recursion with nested embeds

  const MAX_EMBED_DEPTH = 2; // Maximum nesting depth for embedded content

  let event: NDKEvent | null = null;
  let loading = true;
  let error = false;
  let eventId = '';
  let naddrData: { identifier: string; pubkey: string; kind: number; relays: string[] } | null =
    null;
  let fetchedBoostAmount = 0; // Fetched from zap receipts if not provided
  let boostFetchDone = false; // Prevent multiple boost fetches

  let subscription: any = null;
  let fetching = false;
  let previousNostrString = ''; // Track previous value to detect actual changes
  let isContentExpanded = true; // Default to expanded for kind 1 notes
  let contentLines: number = 0; // Track estimated line count

  // Extract event ID from nostr string (nevent) or naddr data - only when nostrString actually changes
  function parseNostrString(nostrStr: string) {
    // Clean up previous subscription
    if (subscription) {
      subscription.stop();
      subscription = null;
    }

    // Reset state
    event = null;
    eventId = '';
    naddrData = null;
    error = false;
    loading = true;
    fetching = false;
    fetchedBoostAmount = 0;
    boostFetchDone = false;
    isContentExpanded = true; // Default to expanded for kind 1 notes
    contentLines = 0;

    try {
      const cleanString = nostrStr.replace(/^nostr:/, '');
      if (cleanString.startsWith('nevent1')) {
        const decoded = nip19.decode(cleanString);
        if (decoded.type === 'nevent') {
          eventId = decoded.data.id;
          naddrData = null;
        }
      } else if (cleanString.startsWith('naddr1')) {
        const decoded = nip19.decode(cleanString);
        if (decoded.type === 'naddr') {
          naddrData = {
            identifier: decoded.data.identifier,
            pubkey: decoded.data.pubkey,
            kind: decoded.data.kind || 30023,
            relays: (decoded.data.relays ?? []).filter((r) => r.startsWith('wss://')).slice(0, 3)
          };
          eventId = '';
        }
      } else {
        loading = false;
        error = true;
      }
    } catch (err) {
      console.error('Failed to decode nostr string:', err);
      error = true;
      loading = false;
      eventId = '';
      naddrData = null;
    }
  }

  // Only re-parse when nostrString actually changes
  $: if (nostrString !== previousNostrString) {
    previousNostrString = nostrString;
    parseNostrString(nostrString);
  }

  // Fetch event when eventId or naddrData changes and we're in browser
  $: if (browser && $ndk && (eventId || naddrData) && loading && !fetching) {
    fetchEvent();
  }

  async function fetchEvent() {
    if (!$ndk || (!eventId && !naddrData) || fetching || event) return;
    fetching = true;

    // Addressable video (34235/34236): fetch through the NIP-71 relay
    // ladder — naddr hints first, app pool next, diVine's relay on the
    // retry. The default pool alone misses diVine's videos entirely.
    if (naddrData && isAddressableVideoKind(naddrData.kind)) {
      try {
        const got = await fetchVideoByCoordinate($ndk, naddrData, naddrData.relays);
        if (got && !isHiddenRecipeEvent(got)) {
          event = got;
          loading = false;
          fetching = false;
          return;
        }
      } catch (err) {
        console.error('Failed to fetch embedded video:', err);
      }
      error = true;
      loading = false;
      fetching = false;
      return;
    }

    try {
      let filter: any;

      if (eventId) {
        // Fetch by event ID (nevent)
        filter = { ids: [eventId] };
      } else if (naddrData) {
        // Fetch by naddr (recipe/replaceable event)
        filter = {
          kinds: [naddrData.kind],
          '#d': [naddrData.identifier],
          authors: [naddrData.pubkey]
        };
      } else {
        loading = false;
        return;
      }

      subscription = $ndk.subscribe(filter, { closeOnEose: false });
      let resolved = false;

      subscription.on('event', (receivedEvent: NDKEvent) => {
        if (isHiddenRecipeEvent(receivedEvent)) return;
        if (!event) {
          event = receivedEvent;
          loading = false;
          fetching = false;
          // Don't fetch boost here - wait for eose to avoid double fetch
        }
      });

      subscription.on('eose', () => {
        if (!resolved) {
          resolved = true;
          subscription.stop();
          subscription = null;
          fetching = false;
          if (!event) {
            error = true;
          }
          loading = false;
          // Fetch boost amount only once after event is loaded
          if (event) {
            fetchBoostAmount();
          }
        }
      });

      // Handle timeout - resolve with whatever we have
      setTimeout(() => {
        if (!resolved) {
          resolved = true;
          fetching = false;
          if (subscription) {
            subscription.stop();
            subscription = null;
          }
          if (!event) {
            error = true;
          }
          loading = false;
        }
      }, 5000);
    } catch (err) {
      console.error('Failed to fetch embedded event:', err);
      error = true;
      loading = false;
      fetching = false;
    }
  }

  onDestroy(() => {
    if (subscription) {
      subscription.stop();
      subscription = null;
    }
  });

  // Extract boost amount from Fountain boost events
  function extractBoostAmountFromEvent(boostEvent: NDKEvent): number {
    // Debug: log the event to see its structure
    const authorName = boostEvent.author?.profile?.name || boostEvent.pubkey?.slice(0, 8);
    if (
      authorName?.toLowerCase().includes('fountain') ||
      boostEvent.content?.toLowerCase().includes('boost')
    ) {
      console.log('[NoteEmbed] Potential boost event:', {
        author: authorName,
        content: boostEvent.content?.slice(0, 200),
        tags: boostEvent.tags
      });
    }

    // Check for amount in tags (some clients use this)
    const amountTag = boostEvent.tags.find((tag) => tag[0] === 'amount');
    if (amountTag?.[1]) {
      const amount = parseInt(amountTag[1], 10);
      if (!isNaN(amount) && amount > 0) {
        return amount / 1000; // Often in millisats
      }
    }

    // Check for bolt11 in tags
    const bolt11Tag = boostEvent.tags.find((tag) => tag[0] === 'bolt11');
    if (bolt11Tag?.[1]) {
      try {
        const decoded = decode(bolt11Tag[1]);
        const amountSection = decoded.sections.find((section) => section.name === 'amount');
        if (amountSection?.value) {
          const amount = Number(amountSection.value);
          if (!isNaN(amount) && amount > 0) {
            return amount / 1000; // Convert millisats to sats
          }
        }
      } catch {
        // Ignore decode errors
      }
    }

    // Check description tag for structured amount data only (not text patterns)
    const descTag = boostEvent.tags.find((tag) => tag[0] === 'description');
    if (descTag?.[1]) {
      try {
        const descData = JSON.parse(descTag[1]);
        // Look for amount in parsed JSON description only
        if (descData.amount) {
          const amount = parseInt(descData.amount, 10);
          if (!isNaN(amount) && amount > 0) {
            return amount / 1000;
          }
        }
      } catch {
        // Not JSON - don't try to extract from text content
        // to avoid duplicating amounts already shown in note content
      }
    }

    // Don't extract from content text - it causes duplication when
    // the note content itself mentions sats amounts
    return 0;
  }

  // Fetch zaps for this event to get boost amount
  async function fetchBoostAmount() {
    // Prevent duplicate fetches
    if (boostFetchDone) return;
    boostFetchDone = true;

    const idToUse = event?.id || eventId;
    if (!idToUse || !$ndk || boostAmount > 0) return;

    // First check if the embedded event itself contains boost info (Fountain style)
    if (event) {
      const eventAmount = extractBoostAmountFromEvent(event);
      if (eventAmount > 0) {
        fetchedBoostAmount = eventAmount;
        return;
      }
    }

    try {
      const zapFilter = {
        kinds: [9735],
        '#e': [idToUse],
        limit: 50
      };

      // Add timeout to prevent hanging
      const fetchPromise = $ndk.fetchEvents(zapFilter);
      const timeoutPromise = new Promise<Set<any>>((resolve) =>
        setTimeout(() => resolve(new Set()), 5000)
      );
      const zapEvents = await Promise.race([fetchPromise, timeoutPromise]);
      let totalAmount = 0;

      for (const zapEvent of zapEvents) {
        const { sats } = extractZapAmountSats(zapEvent);
        if (sats > 0) totalAmount += sats;
      }

      if (totalAmount > 0) {
        fetchedBoostAmount = totalAmount;
      }
    } catch (err) {
      console.error('Failed to fetch boost amount:', err);
    }
  }

  // Display amount (prefer passed prop, fallback to fetched)
  $: displayBoostAmount = boostAmount > 0 ? boostAmount : fetchedBoostAmount;

  function formatTimeAgo(timestamp: number): string {
    return formatDistanceToNow(new Date(timestamp * 1000), { addSuffix: true });
  }

  // ── Long-form (kind 30023) cards ──────────────────────────────────
  //
  // A long-form event's `content` is a full markdown document. Rendering
  // it through NoteContent (a kind-1 plaintext renderer) dumps the whole
  // recipe into the embed, headings and all. Render the event's metadata
  // tags as a compact card instead — the same information other Nostr
  // clients show for a quoted article.

  function tagValue(e: NDKEvent, name: string): string {
    return e.tags.find((t) => t[0] === name)?.[1]?.trim() || '';
  }

  function isRecipeEvent(e: NDKEvent): boolean {
    return e.tags.some(
      (t) => t[0] === 't' && RECIPE_TAGS.includes((t[1] || '').toLowerCase())
    );
  }

  // Only render the card when there's a title to show. Long-form events
  // from other clients without one fall back to the previous rendering
  // rather than showing an empty card.
  $: isLongform = !!event && event.kind === 30023 && !!tagValue(event, 'title');
  // NIP-89 branding: when the embedded event was published by Zap Cooking
  // (its `client` tag), badge the cover so the source is identifiable at a
  // glance inside our own embeds — the same treatment the handler
  // headlight (see nip89Headlight.ts) asks of other clients.
  $: isZapCookingEmbed = event ? parseClientTag(event.tags)?.name === CLIENT_TAG_IDENTIFIER : false;
  $: articleTitle = event && isLongform ? tagValue(event, 'title') : '';
  $: articleSummary = event && isLongform ? tagValue(event, 'summary') : '';
  $: articleImage =
    event && isLongform
      ? getImageOrPlaceholder(tagValue(event, 'image'), event.id)
      : '';
  $: articleHashtags =
    event && isLongform
      ? event.tags
          .filter((t) => t[0] === 't' && t[1])
          .map((t) => t[1])
          .slice(0, 3)
      : [];

  function getNoteUrl(): string | null {
    if (!event) return null;

    // Long-form (kind 30023) covers both recipes and reads, which live on
    // different routes. A recipe carries a nostrcooking `t` tag; anything
    // else is an article and belongs on /r/.
    if (event.kind === 30023) {
      const dTag = event.tags.find((t) => t[0] === 'd')?.[1];
      if (dTag && event.author?.hexpubkey) {
        try {
          const naddr = nip19.naddrEncode({
            identifier: dTag,
            kind: 30023,
            pubkey: event.author.hexpubkey
          });
          return isRecipeEvent(event) ? `/recipe/${naddr}` : `/r/${naddr}`;
        } catch (e) {
          console.warn('Failed to encode long-form naddr:', e);
        }
      }
    }

    // For regular notes, an nevent link carries relay hints (where this
    // event was seen) so the thread page can find thinly-relayed notes.
    try {
      return eventPath(event);
    } catch (e) {
      console.warn('Failed to encode note ID:', e);
      return null;
    }
  }

  function handleCardClick() {
    const url = getNoteUrl();
    if (url) {
      rememberNote(event);
      goto(url);
    }
  }

  function handleCardClickEvent(e: MouseEvent) {
    if (e.target instanceof Element && e.target.closest('a, button')) return;
    handleCardClick();
  }

  function getImageUrls(event: NDKEvent): string[] {
    // Extract image URLs from event content (not tags)
    const content = event.content || '';
    const urlRegex = /(https?:\/\/[^\s]+)/g;
    const urls = content.match(urlRegex) || [];

    // Filter for image and video URLs
    return urls.filter((url) => isImageUrl(url) || isVideoUrl(url));
  }

  function isImageUrl(url: string): boolean {
    const imageExtensions = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.svg'];
    const lowercaseUrl = url.toLowerCase();
    return imageExtensions.some((ext) => lowercaseUrl.includes(ext));
  }

  function isVideoUrl(url: string): boolean {
    const videoExtensions = ['.mp4', '.webm', '.mov', '.avi', '.mkv', '.m4v'];
    const lowercaseUrl = url.toLowerCase();
    return (
      videoExtensions.some((ext) => lowercaseUrl.includes(ext)) ||
      lowercaseUrl.includes('youtube.com') ||
      lowercaseUrl.includes('youtu.be') ||
      lowercaseUrl.includes('vimeo.com')
    );
  }

  function getContentWithoutMedia(content: string): string {
    // Remove image and video URLs from content to avoid duplication
    const urlRegex = /(https?:\/\/[^\s]+)/g;
    return content
      .replace(urlRegex, (url) => {
        // Only remove URLs that are images or videos
        if (isImageUrl(url) || isVideoUrl(url)) {
          return '';
        }
        return url; // Keep other URLs (like marketplace links)
      })
      .replace(/nostr:[^\s]+/g, '') // Remove nostr: references (shown as embeds or links, not raw text)
      .replace(/\s+/g, ' ')
      .trim(); // Clean up extra spaces
  }

  function handleImageError(e: Event) {
    const target = e.target;
    if (target && 'style' in target) {
      (target as any).style.display = 'none';
    }
  }

  function handleVideoError(e: Event) {
    const target = e.target;
    if (target && 'style' in target) {
      (target as any).style.display = 'none';
    }
  }

  // Estimate line count for content (rough approximation)
  function estimateLineCount(content: string, containerWidth: number = 400): number {
    if (!content) return 0;
    // Rough estimation: ~50-70 characters per line depending on font size
    // Using 60 as average for text-sm (14px font)
    const charsPerLine = 60;
    const lines = Math.ceil(content.length / charsPerLine);
    return lines;
  }

  // Toggle expanded state
  function toggleExpanded() {
    isContentExpanded = !isContentExpanded;
  }
</script>

{#if event && $mutedPubkeys.has(event.pubkey)}
  <!-- Don't render embedded notes from muted users -->
{:else if event && $hiddenPosts.has(event.id)}
  <div class="parent-quote-embed my-2">
    <div class="parent-quote-header">
      <span class="parent-quote-author italic"
        >{$reportedPosts.has(event.id) ? 'reported note' : 'deleted note'}</span
      >
    </div>
  </div>
{:else if loading}
  <!-- Loading state with orange bracket style -->
  <div class="parent-quote-embed my-2">
    <div class="parent-quote-loading">
      <div class="w-4 h-4 bg-accent-gray rounded-full animate-pulse"></div>
      <div class="h-3 bg-accent-gray rounded w-20 animate-pulse"></div>
    </div>
  </div>
{:else if error}
  <div class="parent-quote-embed my-2">
    <div class="parent-quote-header">
      <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path
          stroke-linecap="round"
          stroke-linejoin="round"
          stroke-width="2"
          d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
        ></path>
      </svg>
      <span class="parent-quote-author">Failed to load note</span>
    </div>
  </div>
{:else if event && isVideoKind(event.kind)}
  <!-- NIP-71 video: a compact player card (poster, play affordance,
       duration, SHORT/VIDEO badge, title, author), not the note frame —
       the card owns its own navigation to the video page. -->
  <VideoEmbedCard {event} />
{:else if event}
  <div
    class="parent-quote-embed my-2 cursor-pointer hover:opacity-90 transition-opacity"
    on:click|stopPropagation={handleCardClickEvent}
    role="link"
    tabindex="0"
    on:keydown|self={(e) => e.key === 'Enter' && handleCardClick()}
  >
    <div class="parent-quote-header">
      <CustomAvatar pubkey={event.author.hexpubkey} size={16} />
      <span class="parent-quote-author">
        <AuthorName {event} />
      </span>
    </div>

    <!-- Boost amount -->
    {#if displayBoostAmount > 0}
      <div class="flex items-center gap-1 text-yellow-500 font-semibold text-xs mt-1">
        <LightningIcon size={12} weight="fill" />
        <span>{formatAmount(displayBoostAmount)} sats boost</span>
      </div>
    {/if}

    {#if isLongform}
      <SensitiveCover {event}>
      <!-- Long-form card: metadata tags, not the markdown body -->
      <div class="article-embed">
        <div class="article-embed-media">
          <img
            class="article-embed-image"
            src={articleImage}
            alt=""
            loading="lazy"
            on:error={handleImageError}
          />
          {#if isZapCookingEmbed}
            <img
              src="/zapcooking-text-dark.svg"
              alt="Zap Cooking"
              class="zap-source-mark"
              loading="lazy"
            />
          {/if}
        </div>
        <div class="article-embed-body">
          <p class="article-embed-title">{articleTitle}</p>
          {#if articleSummary}
            <p class="article-embed-summary">{articleSummary}</p>
          {/if}
          {#if articleHashtags.length > 0}
            <div class="article-embed-tags">
              {#each articleHashtags as tag}
                <span class="article-embed-tag">#{tag}</span>
              {/each}
            </div>
          {/if}
        </div>
      </div>
      </SensitiveCover>
    {:else if event.content.trim()}
      <!-- Full note content with truncation for long posts -->
      <div class="parent-quote-content" on:click|stopPropagation>
        <SensitiveCover {event}>
          <NoteContent content={event.content} emojiTags={event.tags} collapsible={true} embedDepth={depth + 1} showLinkPreviews={false} />
        </SensitiveCover>
      </div>
    {/if}
  </div>
{:else}
  <div class="parent-quote-embed my-2">
    <div class="parent-quote-header">
      <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path
          stroke-linecap="round"
          stroke-linejoin="round"
          stroke-width="2"
          d="M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 5v-5z"
        ></path>
      </svg>
      <span class="parent-quote-author">Note not found</span>
    </div>
  </div>
{/if}

<style>
  /* Orange bracket style for embedded notes */
  .parent-quote-embed {
    padding: 0.5rem 0.75rem;
    background: var(--color-light-input-bg, var(--color-input));
    border-left: 3px solid var(--color-primary);
    border-radius: 0.25rem;
  }

  .parent-quote-header {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin-bottom: 0.25rem;
  }

  .parent-quote-author {
    font-size: 0.75rem;
    font-weight: 500;
    color: var(--color-text-secondary);
  }

  .parent-quote-content {
    font-size: 0.875rem;
    margin-top: 0.375rem;
  }

  /* Long-form card: thumbnail beside title/summary/tags. */
  /* Phones: the cover spans the card on top at a wide crop, title/summary
     below. Desktop: the cover moves to a left column (1.91:1, the social
     image aspect) with the text beside it — Jumble's stacked/side split.
     object-cover keeps every crop edge-to-edge, no letterboxing. */
  .article-embed {
    display: flex;
    flex-direction: column;
    gap: 0.625rem;
    margin-top: 0.5rem;
  }

  .article-embed-media {
    position: relative;
  }

  /* Source mark for Zap Cooking embeds — the white wordmark (orange dot
     included), small enough to sit inside the cover comfortably. The
     drop shadow keeps it legible on light photos. Mirrors what other
     clients can do with our kind-31990 handler headlight. */
  .zap-source-mark {
    position: absolute;
    left: 0.4rem;
    bottom: 0.4rem;
    /* The masthead wordmark is very wide (917x123): size by the cover's
       width so it spans a comfortable chunk of the thumbnail at any embed
       size. The filter stack draws a hard 1px black copy of the wordmark's
       own shape offset beneath it (so light photos can't swallow the white
       text) plus a soft ambient shadow. */
    width: clamp(60px, 42%, 108px);
    height: auto;
    filter: drop-shadow(0 1px 0 rgba(0, 0, 0, 0.85)) drop-shadow(0 0 3px rgba(0, 0, 0, 0.45));
    pointer-events: none;
  }

  .article-embed-image {
    width: 100%;
    aspect-ratio: 16 / 9;
    object-fit: cover;
    border-radius: 0.5rem;
    background: var(--color-bg-secondary);
  }

  .article-embed-body {
    min-width: 0;
  }

  @media (min-width: 768px) {
    .article-embed {
      flex-direction: row;
      align-items: center;
      gap: 0.75rem;
    }
    /* The cover lives inside the branding wrapper (the NIP-89 source mark
       anchors to it), so the fixed column belongs to the wrapper. */
    .article-embed-media {
      width: 11rem;
      flex-shrink: 0;
    }
    .article-embed-image {
      width: 100%;
      aspect-ratio: 1.91 / 1;
    }
    .article-embed-body {
      flex: 1;
    }
  }

  .article-embed-title {
    font-size: 0.9375rem;
    font-weight: 600;
    color: var(--color-text-primary);
    line-height: 1.3;
    margin: 0;
    /* Two-line clamp keeps the embed compact regardless of title length. */
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }

  .article-embed-summary {
    font-size: 0.8125rem;
    color: var(--color-caption);
    line-height: 1.5;
    margin: 0.25rem 0 0;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }

  .article-embed-tags {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem;
    margin-top: 0.375rem;
  }

  .article-embed-tag {
    font-size: 0.6875rem;
    color: var(--color-caption);
    background: var(--color-bg-secondary);
    border-radius: 9999px;
    padding: 0.0625rem 0.4375rem;
    max-width: 10rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .parent-quote-loading {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
</style>
