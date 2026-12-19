<script lang="ts">
  /**
   * The NIP-71 video player block: a plain <video> with the imeta poster,
   * looping shorts, variant fallback (primary imeta url, then its
   * fallbacks), and a content-warning cover that clears on tap. Aspect
   * follows the imeta `dim` when there is one (portrait shorts render
   * portrait, Jumble-style), 16:9 otherwise. Shared by the note page's
   * video rendering.
   */
  import { parseVideoEvent, type VideoMeta } from '$lib/nip71';
  import type { NDKEvent } from '@nostr-dev-kit/ndk';

  export let event: NDKEvent;

  let variantIndex = 0;
  let videoEl: HTMLVideoElement | null = null;
  let warningDismissed = false;
  let meta: VideoMeta | null = null;

  $: meta = parseVideoEvent(event);
  $: isShort = meta?.isShort ?? false;
  $: isPortraitDim = !!(meta?.dim && meta.dim.h > meta.dim.w);
  $: currentVariant =
    meta?.variants[Math.min(variantIndex, Math.max((meta?.variants.length ?? 1) - 1, 0))] ?? null;
  $: aspect =
    meta?.dim && meta.dim.w > 0 && meta.dim.h > 0 ? `${meta.dim.w} / ${meta.dim.h}` : '16 / 9';

  function handleVideoError() {
    if (meta && variantIndex < meta.variants.length - 1) {
      variantIndex += 1;
      videoEl?.load();
    }
  }
</script>

{#if currentVariant}
  <div class="video-player-frame" style="aspect-ratio: {aspect};" class:portrait={isPortraitDim}>
    {#if meta?.contentWarning && !warningDismissed}
      <div class="video-warning-cover">
        <p class="text-sm font-medium mb-2">{meta.contentWarning}</p>
        <button class="warning-ok" on:click={() => (warningDismissed = true)}>Show video</button>
      </div>
    {/if}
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
     the 16:9 fallback shape, contains the source, and hosts the
     content-warning cover. A portrait short is phone-format media: on sm+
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

  .video-warning-cover {
    position: absolute;
    inset: 0;
    z-index: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.25rem;
    text-align: center;
    padding: 1rem;
    background: rgba(0, 0, 0, 0.85);
    color: #fff;
    backdrop-filter: blur(18px);
  }

  .warning-ok {
    margin-top: 0.5rem;
    padding: 0.375rem 1rem;
    border-radius: 9999px;
    border: 1px solid rgba(255, 255, 255, 0.4);
    background: transparent;
    color: #fff;
    font-size: 0.8125rem;
    font-weight: 600;
    cursor: pointer;
  }
</style>
