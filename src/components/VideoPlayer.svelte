<script lang="ts">
  /**
   * The NIP-71 video player block: a plain <video> with the imeta poster,
   * looping shorts, and variant fallback (primary imeta url, then its
   * fallbacks). VideoNoteBody covers a video with a content warning, and
   * /bites leaves those out. Aspect follows the imeta `dim` when there is one (portrait shorts render
   * portrait, Jumble-style), 16:9 otherwise. Shared by the note page's
   * video rendering.
   *
   * With `feed` (/bites) it fills its box instead, has no browser controls,
   * and plays only while `active`: after a tap on this clip, or by itself with
   * `playOn`. It says `unplayable` when no URL works, nothing has loaded in
   * LOAD_TIMEOUT_MS after it was to play, or the video is longer than a Bite.
   */
  import { createEventDispatcher, onDestroy, tick } from 'svelte';
  import { tooLong } from '$lib/bites/rules';
  import { parseVideoEvent, type VideoMeta } from '$lib/nip71';
  import type { NDKEvent } from '@nostr-dev-kit/ndk';
  import PlayIcon from 'phosphor-svelte/lib/Play';

  export let event: NDKEvent;
  export let feed = false;
  export let active = false;
  export let muted = true;
  /** Start without a tap. Looked at only when the clip becomes `active`. */
  export let playOn = false;
  /** Crop the picture to fill the box, instead of showing all of it. */
  export let crop = false;

  const LOAD_TIMEOUT_MS = 10_000;
  const dispatch = createEventDispatcher<{
    unplayable: void;
    mutedByBrowser: void;
    tapped: void;
    size: { width: number; height: number };
  }>();
  let paused = true;
  /** Waiting for a tap: the first one, or another if the browser refused to play. */
  let blocked = false;
  /** It may play: tapped, or started by `playOn`. */
  let started = false;
  let wasActive = false;
  /** The viewer paused it. */
  let stopped = false;
  let loadTimer: ReturnType<typeof setTimeout> | undefined;

  let variantIndex = 0;
  let videoEl: HTMLVideoElement | null = null;
  let meta: VideoMeta | null = null;

  $: meta = parseVideoEvent(event);
  $: isShort = meta?.isShort ?? false;
  $: isPortraitDim = !!(meta?.dim && meta.dim.h > meta.dim.w);
  $: currentVariant =
    meta?.variants[Math.min(variantIndex, Math.max((meta?.variants.length ?? 1) - 1, 0))] ?? null;
  $: aspect =
    meta?.dim && meta.dim.w > 0 && meta.dim.h > 0 ? `${meta.dim.w} / ${meta.dim.h}` : '16 / 9';

  async function handleVideoError() {
    if (meta && variantIndex < meta.variants.length - 1) {
      variantIndex += 1;
      videoEl?.load();
      if (!feed) return;
      // Loading another URL leaves it paused.
      await tick();
      if (active && !blocked && !stopped) void start();
    } else if (feed && navigator.onLine) {
      dispatch('unplayable');
    }
  }

  // ── In the feed ────────────────────────────────────────────────

  function watchLoading() {
    clearTimeout(loadTimer);
    if (!active || blocked || !videoEl || videoEl.readyState > 0) return;
    loadTimer = setTimeout(() => {
      if (active && !blocked && videoEl?.readyState === 0 && navigator.onLine)
        dispatch('unplayable');
    }, LOAD_TIMEOUT_MS);
  }

  async function start() {
    if (!videoEl) return;
    blocked = false;
    stopped = false;
    videoEl.muted = muted;
    watchLoading();
    try {
      await videoEl.play();
    } catch (error) {
      if ((error as Error)?.name !== 'NotAllowedError' || !active) return;
      if (!videoEl.muted) {
        // Sound needs a tap on this clip. Playing it muted beats not playing.
        dispatch('mutedByBrowser');
        return;
      }
      blocked = true;
      clearTimeout(loadTimer);
    }
  }

  function follow(el: HTMLVideoElement | null, on: boolean, quiet: boolean) {
    if (!feed || !el) return;
    el.muted = quiet;
    if (!on) {
      started = false;
      // In another tab or app: what waited or was paused still does on return.
      stopped = document.hidden && (stopped || blocked);
      clearTimeout(loadTimer);
      el.pause();
    } else {
      if (!wasActive && playOn) started = true;
      if (el.paused) {
        if (!started) blocked = true;
        else if (!stopped) void start();
      }
    }
    wasActive = on;
  }
  $: follow(videoEl, active, muted);

  function togglePlay(click: MouseEvent) {
    if (!videoEl || click.defaultPrevented) return;
    if (videoEl.paused) {
      started = true;
      dispatch('tapped');
      void start();
    } else {
      stopped = true;
      videoEl.pause();
    }
  }

  function onMetadata() {
    clearTimeout(loadTimer);
    // Safari draws nothing for a video that hasn't played until it seeks.
    if (feed && videoEl && !started && !meta?.poster) videoEl.currentTime = 0.1;
    if (feed && videoEl?.videoWidth)
      dispatch('size', { width: videoEl.videoWidth, height: videoEl.videoHeight });
    if (feed && videoEl && Number.isFinite(videoEl.duration) && tooLong(videoEl.duration))
      dispatch('unplayable');
  }

  function backOnline() {
    if (!feed || !videoEl || videoEl.readyState > 0) return;
    variantIndex = 0;
    videoEl.load();
    if (active && !blocked && !stopped) void start();
  }

  onDestroy(() => clearTimeout(loadTimer));
</script>

<svelte:window on:online={backOnline} />

{#if currentVariant && feed}
  <div class="video-feed-frame">
    <!-- svelte-ignore a11y-media-has-caption -->
    <video
      bind:this={videoEl}
      on:play={() => (paused = false)}
      on:pause={() => (paused = true)}
      src={currentVariant.url}
      poster={meta?.poster}
      muted
      playsinline
      loop
      preload="auto"
      class:crop
      on:error={handleVideoError}
      on:loadedmetadata={onMetadata}
    ></video>
    <button
      type="button"
      class="feed-play"
      aria-label={paused ? 'Play' : 'Pause'}
      tabindex={active ? 0 : -1}
      on:click={togglePlay}
    >
      {#if paused && active && (blocked || stopped)}
        <span class="feed-play-icon"><PlayIcon size={32} weight="fill" /></span>
      {/if}
    </button>
  </div>
{:else if currentVariant}
  <div class="video-player-frame" style="aspect-ratio: {aspect};" class:portrait={isPortraitDim}>
    <video
      bind:this={videoEl}
      src={currentVariant.url}
      poster={meta?.poster}
      controls
      playsinline
      loop={isShort}
      preload="metadata"
      on:error={handleVideoError}
    >
      <track kind="captions" />
    </video>
  </div>
{/if}

<style>
  /* Aspect-ratio comes from the imeta dim (inline style); this frame keeps
     the 16:9 fallback shape, and contains the source. A portrait short is phone-format media: on sm+
     it renders at a phone-like width, centered in the column (height
     follows the dim ratio — a 9:16 at full column width towers over the
     page, a 40vh height cap shrinks it to a stamp). Landscape videos on
     sm+ cap at 40vh like Jumble's — width follows the aspect, centered. */
  .video-player-frame {
    position: relative;
    width: 100%;
    border-radius: 0.75rem;
    overflow: hidden;
    background: #000;
    margin-inline: auto;
  }

  @media (min-width: 640px) {
    /* Landscape caps at 40vh like Jumble's; portraits keep the
       phone-width box (a 40vh cap shrinks them to a stamp). */
    .video-player-frame {
      width: auto;
      height: 40vh;
      max-width: 100%;
    }
    .video-player-frame.portrait {
      width: 360px;
      height: auto;
      max-width: 100%;
    }
  }

  .video-player-frame video {
    width: 100%;
    height: 100%;
    object-fit: contain;
    display: block;
  }

  .video-feed-frame,
  .video-feed-frame video,
  .feed-play {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
  }
  .video-feed-frame video {
    object-fit: contain;
  }
  .video-feed-frame video.crop {
    object-fit: cover;
  }
  .feed-play {
    display: flex;
    align-items: center;
    justify-content: center;
    background: none;
    border: 0;
    cursor: pointer;
    /* Its own layer, or iPhone Safari paints the video over it. */
    transform: translateZ(0);
  }
  .feed-play-icon {
    padding: 1.125rem;
    border-radius: 9999px;
    color: #fff;
    background: rgba(0, 0, 0, 0.55);
  }
</style>
