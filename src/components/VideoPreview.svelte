<script lang="ts">
  /**
   * A video in a post. It shows a picture and a play button, and plays only
   * once this one is tapped: not on scroll, and not after a tap elsewhere.
   */
  import { onMount, onDestroy, tick } from 'svelte';
  import PlayIcon from 'phosphor-svelte/lib/Play';
  import VideoIcon from 'phosphor-svelte/lib/Video';

  export let url: string;
  /**
   * Fill the parent container instead of using the intrinsic 16:9
   * preview box. Used by MediaCarousel where the tile dictates the
   * size (4:5) and clips its own corners.
   */
  export let fill = false;

  let video: HTMLVideoElement | null = null;
  let containerEl: HTMLDivElement;
  let observer: IntersectionObserver | null = null;
  /** Has been on screen, so the video may load its first frame. */
  let isVisible = false;
  let isInViewport = false;

  let tapped = false;
  let frameReady = false;
  let thumbnail: 'loading' | 'loaded' | 'failed' = 'loading';
  let hasError = false;

  // Try to get thumbnail URL for known video hosts
  function getThumbnailUrl(videoUrl: string): string | null {
    try {
      const urlObj = new URL(videoUrl);

      // e.g., https://v.nostr.build/av/xxx.mp4 -> https://image.nostr.build/av/xxx.jpg
      if (urlObj.hostname.includes('nostr.build')) {
        const path = urlObj.pathname;
        if (path.includes('/av/') || path.includes('/video/')) {
          const baseName = path.replace(/\.(mp4|webm|mov)$/i, '');
          return `https://image.nostr.build${baseName}.jpg`;
        }
      }

      return null;
    } catch {
      return null;
    }
  }

  // A tap counts for the video it was on, not for one that takes its place.
  let current = url;
  $: if (url !== current) {
    current = url;
    tapped = false;
    frameReady = false;
    thumbnail = 'loading';
    hasError = false;
  }

  $: thumbnailUrl = getThumbnailUrl(url);
  $: showThumbnail = !!thumbnailUrl && thumbnail !== 'failed' && !tapped;
  $: hasPicture = frameReady || (showThumbnail && thumbnail === 'loaded');

  async function play() {
    tapped = true;
    if (!video) {
      isVisible = true;
      await tick();
    }
    if (!video) return;
    // Back from the frame shown as the picture.
    if (video.currentTime > 0) video.currentTime = 0;
    // Called from the tap itself, or iPhone Safari won't play it with sound.
    // If it still can't, the controls are there.
    video.play().catch(() => {});
  }

  /** Safari draws nothing for a video that hasn't played until it seeks. */
  function showFirstFrame() {
    if (video && !tapped && !hasPicture) video.currentTime = 0.1;
  }

  /** Pause once it's less than half visible, or gone if it was tapped while less than that. */
  function seen({ isIntersecting, intersectionRatio }: IntersectionObserverEntry) {
    if (isIntersecting) isVisible = true;
    const inViewport = isIntersecting && intersectionRatio >= 0.5;
    if (!isIntersecting || (isInViewport && !inViewport)) video?.pause();
    isInViewport = inViewport;
  }

  onMount(() => {
    if (typeof IntersectionObserver === 'undefined') {
      isVisible = true;
      return;
    }
    observer = new IntersectionObserver((entries) => entries.forEach(seen), {
      // The app's scroll container (from the layout)
      root: document.getElementById('app-scroll'),
      threshold: [0, 0.25, 0.5, 0.75, 1.0]
    });
    observer.observe(containerEl);
  });

  onDestroy(() => {
    observer?.disconnect();
    video?.pause();
  });
</script>

<div class="relative {fill ? 'h-full' : 'my-1'}" bind:this={containerEl}>
  <div
    class="relative group overflow-hidden {tapped ? '' : 'bg-gray-800'} {fill
      ? 'h-full'
      : 'rounded-lg'}"
    style={fill || tapped ? '' : 'min-height: 200px; aspect-ratio: 16/9;'}
  >
    {#if isVisible}
      <!-- One element for the picture and for playing. In fill mode the player
           is letterboxed (contain) so the native controls stay visible inside
           the tile. A tap on it is for the player: in a feed it would also
           open the post. -->
      <!-- svelte-ignore a11y-click-events-have-key-events a11y-no-noninteractive-element-interactions -->
      <video
        bind:this={video}
        src={url}
        preload="metadata"
        playsinline
        controls={tapped}
        class={!tapped
          ? 'absolute inset-0 w-full h-full object-cover'
          : fill
            ? 'w-full h-full object-contain bg-black'
            : 'max-w-full rounded-lg max-h-96 w-full'}
        class:opacity-0={!tapped && !frameReady}
        on:click|stopPropagation
        on:loadedmetadata={showFirstFrame}
        on:seeked={() => (frameReady = true)}
        on:error={() => (hasError = true)}
      >
        <track kind="captions" />
      </video>
      {#if showThumbnail}
        <img
          src={thumbnailUrl}
          alt=""
          class="absolute inset-0 w-full h-full object-cover"
          class:opacity-0={thumbnail !== 'loaded'}
          on:load={() => (thumbnail = 'loaded')}
          on:error={() => {
            thumbnail = 'failed';
            if (video?.readyState) showFirstFrame();
          }}
        />
      {/if}
    {/if}

    {#if !tapped}
      {#if !hasPicture}
        <div class="absolute inset-0 flex flex-col items-center justify-center gap-2 text-gray-400">
          <VideoIcon size={48} weight="thin" />
          {#if hasError}<span class="text-sm">Video</span>{/if}
        </div>
      {/if}
      <button
        type="button"
        class="absolute inset-0 w-full h-full flex items-center justify-center cursor-pointer bg-black/30 group-hover:bg-black/40 transition-colors"
        aria-label="Tap to play"
        title="Tap to play"
        on:click={play}
      >
        <span
          class="bg-white/90 hover:bg-white rounded-full p-4 shadow-lg group-hover:scale-110 transition-transform"
        >
          <PlayIcon size={32} weight="fill" class="text-gray-900 ml-1" />
        </span>
      </button>
    {/if}
  </div>
</div>
