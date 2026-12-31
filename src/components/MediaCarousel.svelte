<script lang="ts">
  /**
   * Horizontal media carousel for posts with multiple inline images /
   * videos. Tiles take ~72% of the container width at a 4:5 aspect
   * with uniform height, 14px corners and a 6px gap, so the next tile
   * peeks in from the right edge — making it obvious there's more to
   * swipe without any chrome. Paging is native scroll-snap and the
   * indicator is a "current / total" capsule bottom-centre rather than
   * dots. Desktop gets hover-revealed chevrons plus mouse drag-to-swipe
   * since there's no touch gesture there.
   *
   * A single photo fills the content column in a cropped 4:3 preview;
   * tapping it opens the complete image in the lightbox.
   */
  import { retryOriginal } from '$lib/imageRetry';
  import { onDestroy } from 'svelte';
  import ArrowsOutSimpleIcon from 'phosphor-svelte/lib/ArrowsOutSimple';
  import VideoPreview from './VideoPreview.svelte';
  import Modal from './Modal.svelte';

  export let items: string[] = [];
  /** Called when an image tile is tapped (videos play inline). */
  export let onItemClick: (url: string, index: number) => void = () => {};
  /** Optional CDN/proxy rewrite applied to tile image sources. */
  /** The URL to load for a tile; `kind` says how wide it will be shown. */
  export let optimizeUrl: (url: string, kind: 'single' | 'tile') => string = (url) => url;
  /**
   * BUD-10 `blossom:` URIs resolve to concrete https URLs upstream
   * (NoteContent's resolver); tiles fetch through this mapping so the
   * original URI stays the identity used for alt text and dedup.
   */
  export let srcOf: (url: string) => string = (url) => url;
  /** The first image of the first post on screen: load it eagerly, with high priority (it is the LCP). */
  export let priority = false;
  /** NIP-92 imeta alt text keyed by media URL (accessibility). */
  export let altByUrl: Map<string, string> = new Map();

  // Matches the detection used by the feed/NoteContent extractors
  // (file extensions plus video platforms) so a URL classified as
  // video upstream is never mistaken for an image here; any non-video
  // media URL is treated as an image.
  const VIDEO_EXTENSIONS = /\.(mp4|webm|mov|avi|mkv|m4v)(\?.*)?$/i;
  const VIDEO_HOSTS = ['youtube.com', 'youtu.be', 'vimeo.com'];

  function isVideo(url: string): boolean {
    try {
      const parsed = new URL(url);
      if (VIDEO_EXTENSIONS.test(parsed.pathname)) return true;
      return VIDEO_HOSTS.some((host) => parsed.hostname.includes(host));
    } catch {
      return false;
    }
  }

  // 6px gap between tiles — keep in sync with the CSS `gap` below.
  const TILE_GAP_PX = 6;

  let scroller: HTMLDivElement;
  let currentIndex = 0;

  // Reader-facing alt text viewer: the ALT badge on a tile opens a
  // dialog with the description — alt text should be inspectable, not
  // just announced to screen readers.
  let altDialogOpen = false;
  let altDialogText = '';

  function showAlt(e: Event, url: string) {
    e.stopPropagation();
    e.preventDefault();
    altDialogText = altByUrl.get(url) || '';
    if (altDialogText) altDialogOpen = true;
  }

  function tileStep(): number {
    const tile = scroller?.firstElementChild as HTMLElement | null;
    return tile ? tile.offsetWidth + TILE_GAP_PX : 0;
  }

  function handleScroll() {
    const step = tileStep();
    if (!step) return;
    currentIndex = Math.max(
      0,
      Math.min(items.length - 1, Math.round(scroller.scrollLeft / step))
    );
  }

  function scrollToIndex(index: number) {
    const step = tileStep();
    if (!step) return;
    scroller.scrollTo({ left: index * step, behavior: 'smooth' });
  }

  /**
   * On the first error, fall back to the original URL once (the tile loads a
   * rewritten one; some hosts reject it, the lightbox never did). The
   * fallback is component state, not an imperative `img.src` write: Svelte
   * re-applies the `src` binding on every re-render (the feed reassigns its
   * post arrays constantly), which silently undid an imperative swap and
   * hid the tile on the next error. Only a second error hides the tile.
   */
  let fallback = new Set<string>();
  function srcFor(url: string, kind: 'single' | 'tile'): string {
    return fallback.has(url) ? url : optimizeUrl(srcOf(url), kind);
  }
  function handleImageError(e: Event, original: string) {
    const target = e.target as HTMLImageElement;
    if (!target) return;
    if (retryOriginal(fallback, target.getAttribute('src') ?? target.src, original)) {
      fallback = fallback; // re-render: the binding now yields the original
      return;
    }
    target.style.display = 'none';
  }

  // ── Mouse drag-to-swipe ─────────────────────────────────────────
  // Native scroll containers only pan via touch / trackpad; a mouse
  // gets no swipe gesture. Translate mouse drags into scrollLeft so
  // desktop users can grab the gallery like on mobile. Touch input is
  // ignored here (native scrolling already handles it).
  let isPointerDown = false;
  let dragActive = false; // styling + snap state; true once threshold crossed
  let dragMoved = false; // suppresses the post-drag click
  let dragStartX = 0;
  let dragStartY = 0;
  let dragStartScrollLeft = 0;
  let dragStartIndex = 0;
  // Snap must stay off while we drag and while the release animation
  // runs — mandatory snap would fight both.
  let snapDisabled = false;
  let snapRestoreTimer: ReturnType<typeof setTimeout> | null = null;

  function handlePointerDown(e: PointerEvent) {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    isPointerDown = true;
    dragMoved = false;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    dragStartScrollLeft = scroller.scrollLeft;
    dragStartIndex = currentIndex;
    // Deliberately NOT capturing the pointer here: capture (and the
    // drag styling) only engage once the move threshold is crossed,
    // otherwise a plain click would be retargeted away from the tile
    // button and never open the modal.
  }

  function handlePointerMove(e: PointerEvent) {
    if (!isPointerDown) return;
    // The button was released somewhere we couldn't see it (e.g. the
    // pointerup landed outside the gallery before the drag engaged and
    // captured the pointer). Without this check the armed state sticks
    // and the next hover resumes "dragging" with no button pressed.
    if (!(e.buttons & 1)) {
      endDrag(e);
      return;
    }
    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;
    // Engage only on a clearly horizontal pull — a click with a little
    // wobble (or a mostly-vertical movement) shouldn't grab the gallery.
    if (!dragMoved && Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy)) {
      dragMoved = true;
      dragActive = true;
      scroller.setPointerCapture(e.pointerId);
    }
    if (dragMoved) scroller.scrollLeft = dragStartScrollLeft - dx;
  }

  function endDrag(e: PointerEvent) {
    if (!isPointerDown) return;
    isPointerDown = false;
    dragActive = false;
    if (!dragMoved) return; // plain click — let it through untouched
    const step = tileStep();
    if (!step) return;

    const dx = e.clientX - dragStartX;
    const nearest = Math.round(scroller.scrollLeft / step);
    let target = nearest;
    // Flick: a short-but-decisive drag advances one tile in the drag
    // direction even if the nearest snap point is still the start.
    if (Math.abs(dx) > 40) {
      target =
        dx < 0 ? Math.max(dragStartIndex + 1, nearest) : Math.min(dragStartIndex - 1, nearest);
    }
    target = Math.max(0, Math.min(items.length - 1, target));

    // Keep snap off until the release animation settles, otherwise
    // mandatory snap jumps instantly and kills the smooth scroll.
    snapDisabled = true;
    scroller.scrollTo({ left: target * step, behavior: 'smooth' });
    if (snapRestoreTimer) clearTimeout(snapRestoreTimer);
    snapRestoreTimer = setTimeout(() => {
      snapDisabled = false;
    }, 350);
    currentIndex = target;
  }

  // After a drag the browser still fires a click on whatever's under
  // the cursor — swallow it (capture phase) so releasing a drag over a
  // tile doesn't open the image modal or toggle a video.
  function suppressClickAfterDrag(e: MouseEvent) {
    if (dragMoved) {
      e.stopPropagation();
      e.preventDefault();
      dragMoved = false;
    }
  }

  onDestroy(() => {
    if (snapRestoreTimer) clearTimeout(snapRestoreTimer);
  });
</script>

{#if items.length === 1}
  {#if isVideo(items[0])}
    <VideoPreview url={items[0]} />
  {:else}
    <div class="single-media-wrap">
      <button
        type="button"
        class="single-media-button"
        aria-label={altByUrl.get(items[0]) || 'View image'}
        on:click={() => onItemClick(items[0], 0)}
      >
        <img
          src={srcFor(items[0], 'single')}
          alt={altByUrl.get(items[0]) || ''}
          class="single-media-image"
          loading={priority ? 'eager' : 'lazy'}
          fetchpriority={priority ? 'high' : 'auto'}
          decoding="async"
          draggable="false"
          on:error={(e) => handleImageError(e, items[0])}
        />
        <span class="expand-badge" title="Expand image" aria-hidden="true">
          <ArrowsOutSimpleIcon size={18} weight="bold" />
        </span>
      </button>
      {#if altByUrl.get(items[0])}
        <button
          type="button"
          class="alt-badge"
          aria-label="View image description"
          on:click={(e) => showAlt(e, items[0])}
        >
          ALT
        </button>
      {/if}
    </div>
  {/if}
{:else if items.length > 1}
  <div class="relative group gallery-bleed">
    <!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
    <div
      bind:this={scroller}
      class="media-carousel"
      class:is-dragging={dragActive}
      class:no-snap={dragActive || snapDisabled}
      on:scroll={handleScroll}
      on:pointerdown={handlePointerDown}
      on:pointermove={handlePointerMove}
      on:pointerup={endDrag}
      on:pointercancel={endDrag}
      on:lostpointercapture={endDrag}
      on:click|capture={suppressClickAfterDrag}
    >
      {#each items as url, index}
        <div class="media-tile">
          {#if isVideo(url)}
            <VideoPreview {url} fill />
          {:else}
            <button
              type="button"
              class="tile-button"
              aria-label={altByUrl.get(url) || `View image ${index + 1} of ${items.length}`}
              on:click={() => onItemClick(url, index)}
            >
              <img
                src={srcFor(url, 'tile')}
                alt={altByUrl.get(url) || ''}
                loading={priority && index === 0 ? 'eager' : 'lazy'}
                fetchpriority={priority && index === 0 ? 'high' : 'auto'}
                decoding="async"
                draggable="false"
                on:error={(e) => handleImageError(e, url)}
              />
            </button>
            {#if altByUrl.get(url)}
              <button
                type="button"
                class="alt-badge"
                aria-label="View image description"
                on:click={(e) => showAlt(e, url)}
              >
                ALT
              </button>
            {/if}
          {/if}
        </div>
      {/each}
    </div>

    <!-- Desktop chevrons — touch users swipe, so these only appear on
         hover-capable viewports and fade in when the gallery is
         hovered. -->
    {#if currentIndex > 0}
      <button
        type="button"
        class="carousel-arrow carousel-arrow--left"
        aria-label="Previous media"
        on:click={() => scrollToIndex(currentIndex - 1)}
      >
        <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 19l-7-7 7-7" />
        </svg>
      </button>
    {/if}
    {#if currentIndex < items.length - 1}
      <button
        type="button"
        class="carousel-arrow carousel-arrow--right"
        aria-label="Next media"
        on:click={() => scrollToIndex(currentIndex + 1)}
      >
        <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7" />
        </svg>
      </button>
    {/if}

    <div class="count-badge" aria-hidden="true">
      {currentIndex + 1} / {items.length}
    </div>
  </div>
{/if}

{#if altDialogOpen}
  <Modal bind:open={altDialogOpen} compact autoHeight floatingClose>
    <span slot="title" class="alt-dialog-title">Description</span>
    <p class="alt-dialog-text">{altDialogText}</p>
  </Modal>
{/if}

<style>
  /* ── Single media item ───────────────────────────────────────────
     A consistent full-column preview keeps single-photo posts from
     collapsing to the source image's intrinsic width. The lightbox
     remains the complete, uncropped view. */
  .single-media-wrap {
    position: relative;
  }
  .single-media-button {
    position: relative;
    display: block;
    width: 100%;
    aspect-ratio: 4 / 3;
    border: none;
    padding: 0;
    background: transparent;
    border-radius: 14px;
    overflow: hidden;
    cursor: pointer;
  }
  .single-media-image {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
    object-position: center 25%;
    -webkit-user-drag: none;
    user-select: none;
    transition: opacity 0.15s ease-out;
  }
  .single-media-button:hover .single-media-image {
    opacity: 0.95;
  }

  .expand-badge {
    position: absolute;
    top: 0.75rem;
    right: 0.75rem;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 34px;
    height: 34px;
    border-radius: 50%;
    background: rgba(0, 0, 0, 0.58);
    color: #fff;
    opacity: 0.88;
    pointer-events: none;
    transition: opacity 0.15s ease-out;
  }

  .single-media-button:hover .expand-badge,
  .single-media-button:focus-visible .expand-badge {
    opacity: 1;
  }

  /* ── Multi-item gallery ──────────────────────────────────────── */
  /* Bleed the gallery out to the card edges by the host's horizontal padding
     (exposed as --media-bleed-x), but pad the scroller's left so the first
     tile rests INSET (rounded corners + left margin preserved) at rest. The
     right side reaches the card edge so the peek shows, and as you scroll the
     images slide past both edges. Falls back to no bleed outside a card. */
  .gallery-bleed {
    margin-inline: calc(-1 * var(--media-bleed-x, 0px));
  }
  .gallery-bleed .media-carousel {
    /* Equal inset on both ends: first tile rests inset-left, last tile rests
       inset-right. The right padding is trailing content (off-screen at rest),
       so the initial peek still reaches the right card edge. */
    padding-inline: var(--media-bleed-x, 0px);
    scroll-padding-inline: var(--media-bleed-x, 0px);
  }

  .media-carousel {
    display: flex;
    gap: 6px; /* keep in sync with TILE_GAP_PX */
    overflow-x: auto;
    scroll-snap-type: x mandatory;
    -webkit-overflow-scrolling: touch;
    overscroll-behavior-x: contain;
    /* Both directions allowed — the browser disambiguates the gesture,
       so vertical feed scrolling still works when the touch starts on
       a tile. */
    touch-action: pan-y pan-x;
    scrollbar-width: none;
    -ms-overflow-style: none;
  }
  .media-carousel::-webkit-scrollbar {
    display: none;
  }

  /* Mouse drag-to-swipe states. Snap is disabled during the drag and
     the release animation; while dragging, kill child pointer events
     so image hover/cursor styles don't flicker mid-drag. */
  @media (hover: hover) {
    .media-carousel {
      cursor: grab;
    }
  }
  .media-carousel.is-dragging {
    cursor: grabbing;
    user-select: none;
  }
  .media-carousel.is-dragging :global(*) {
    pointer-events: none;
  }
  .media-carousel.no-snap {
    scroll-snap-type: none;
  }

  .media-tile {
    /* Containing block for the per-tile ALT badge. */
    position: relative;
    /* ~72% of the container so the next tile peeks from the right
       edge, signalling there's more to swipe. */
    flex: 0 0 72%;
    aspect-ratio: 4 / 5;
    border-radius: 14px;
    overflow: hidden;
    scroll-snap-align: start;
    scroll-snap-stop: always;
    background: var(--color-light-input-bg, var(--color-input, #1f2937));
  }

  .tile-button {
    display: block;
    width: 100%;
    height: 100%;
    border: none;
    padding: 0;
    background: transparent;
    cursor: pointer;
  }
  .tile-button img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    object-position: center 25%;
    -webkit-touch-callout: none;
    -webkit-user-select: none;
    user-select: none;
    -webkit-user-drag: none;
    transition: opacity 0.15s ease-out;
  }
  .tile-button:hover img {
    opacity: 0.95;
  }

  /* ── ALT badge (bottom-left — the Cheffy review button owns the
     bottom-right corner of the media area) ────────────────────────── */
  /* Visible affordance to read an image's description; opens the
     alt-text dialog. Sits above the tile click target. */
  .alt-badge {
    position: absolute;
    bottom: 8px;
    left: 8px;
    z-index: 11;
    padding: 2px 7px;
    border: none;
    border-radius: 6px;
    background: rgba(0, 0, 0, 0.6);
    color: rgba(255, 255, 255, 0.92);
    font-size: 0.6875rem;
    font-weight: 700;
    letter-spacing: 0.04em;
    line-height: 1.4;
    cursor: pointer;
    transition: background-color 0.15s ease-out;
  }
  .alt-badge:hover,
  .alt-badge:focus-visible {
    background: rgba(0, 0, 0, 0.9);
  }

  /* Modal header kicker — quiet all-caps label instead of a page-level
     heading; the alt text itself is the content of this dialog. Flex
     (block-level inside the h2) so the label escapes the h2's 18px
     line-box strut — inline, the small text rides the strut baseline
     and sits ~4px below the close button's center — and centers itself
     in the same 32px box instead. */
  .alt-dialog-title {
    display: flex;
    align-items: center;
    min-height: 2rem;
    font-size: 12px;
    font-weight: 500;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--color-caption);
  }

  .alt-dialog-text {
    white-space: pre-wrap;
    overflow-wrap: break-word;
    font-size: 0.9375rem;
    line-height: 1.5;
    color: var(--color-text-primary);
  }

  /* ── Count badge ("1 / 2" capsule, bottom-centre) ──────────────── */
  .count-badge {
    position: absolute;
    bottom: 10px;
    left: 50%;
    transform: translateX(-50%);
    padding: 2px 10px;
    border-radius: 9999px;
    background: rgba(0, 0, 0, 0.65);
    color: #fff;
    font-size: 0.75rem;
    font-weight: 600;
    line-height: 1.25rem;
    pointer-events: none;
    z-index: 10;
  }

  /* ── Desktop chevrons ────────────────────────────────────────── */
  .carousel-arrow {
    display: none;
    position: absolute;
    top: 50%;
    transform: translateY(-50%);
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    border: none;
    border-radius: 9999px;
    background: rgba(0, 0, 0, 0.5);
    color: #fff;
    cursor: pointer;
    z-index: 10;
    opacity: 0;
    transition: opacity 0.15s ease-out, background-color 0.15s ease-out;
  }
  .carousel-arrow--left {
    left: 8px;
  }
  .carousel-arrow--right {
    right: 8px;
  }
  .carousel-arrow:hover {
    background: rgba(0, 0, 0, 0.7);
  }
  @media (hover: hover) and (min-width: 640px) {
    .carousel-arrow {
      display: flex;
    }
    .group:hover .carousel-arrow,
    .carousel-arrow:focus-visible {
      opacity: 1;
    }
  }
</style>
