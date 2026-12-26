<script lang="ts">
  /**
   * Compact card for a NIP-71 video (21/22/34235/34236): poster from the
   * imeta `image` entry with a play affordance, duration badge, SHORT vs
   * VIDEO badge, title, and author row. The embed form of the plan's
   * render contract — used inside NoteEmbed (a `nostr:naddr`/`nevent`
   * quote) and the feeds' quote slot. Tap opens the video page
   * (`/v/{naddr}` for addressable kinds, the note page for 21/22).
   */
  import { onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import { nip19 } from 'nostr-tools';
  import type { NDKEvent } from '@nostr-dev-kit/ndk';
  import { ndk } from '$lib/nostr';
  import {
    parseVideoEvent,
    formatVideoDuration,
    isAddressableVideoKind,
    coordinateOf
  } from '$lib/nip71';
  import { SENSITIVE_LABEL, isCovered, revealedPosts } from '$lib/contentWarning';
  import { fetchVideoByCoordinate } from '$lib/videoFetch';
  import { eventPath } from '$lib/utils/eventUrl';
  import CustomAvatar from './CustomAvatar.svelte';
  import AuthorName from './AuthorName.svelte';
  import { formatDistanceToNow } from 'date-fns';
  import PlayIcon from 'phosphor-svelte/lib/PlayCircle';
  import VideoIcon from 'phosphor-svelte/lib/VideoCamera';
  import { optimizeImageUrl } from '$lib/imageOptimizer';
  import { retryOriginal } from '$lib/imageRetry';

  /** An event already in hand (embed fetch upstream, quote resolution). */
  export let event: NDKEvent | null = null;
  /** Fetch-by-coordinate fallback when only an address is known (a `q`
   *  tag's coordinate). One of `event` / `coordinate` must be set. */
  export let coordinate: { kind: number; pubkey: string; identifier: string } | null = null;
  /** Relay hints carried by the naddr / q tag that named the video. */
  export let relayHints: string[] = [];

  let fetched: NDKEvent | null = null;
  let loading = !!(!event && coordinate);
  let missing = false;
  let posterFallback = new Set<string>();

  $: video = event ?? fetched;
  $: meta = video ? parseVideoEvent(video) : null;
  $: covered = isCovered(video, $revealedPosts);
  $: pubkey = video?.author?.hexpubkey || video?.pubkey || coordinate?.pubkey || '';

  onMount(() => {
    if (event || !coordinate) return;
    loadCoordinate();
  });

  async function loadCoordinate() {
    if (!coordinate || !$ndk) return;
    loading = true;
    missing = false;
    try {
      const got = await fetchVideoByCoordinate($ndk, coordinate, relayHints);
      if (got) {
        fetched = got;
      } else {
        missing = true;
      }
    } catch {
      missing = true;
    } finally {
      loading = false;
    }
  }

  function videoPath(): string | null {
    if (!video) return null;
    // Addressable kinds are keyed by their coordinate, not their id; they
    // live on the generic note page, which renders video itself.
    if (isAddressableVideoKind(video.kind)) {
      const coord = coordinateOf(video);
      if (!coord) return null;
      try {
        return `/${nip19.naddrEncode({
          kind: coord.kind,
          pubkey: coord.pubkey,
          identifier: coord.identifier
        })}`;
      } catch {
        return null;
      }
    }
    try {
      return eventPath(video);
    } catch {
      return null;
    }
  }

  function open() {
    const path = videoPath();
    if (path) goto(path);
  }

  function handleKey(e: KeyboardEvent) {
    if (e.key === 'Enter') open();
  }

  /** Poster box: portrait sources clamp to 4:5 so a 9:16 short doesn't
   *  tower over the feed; everything else stays 16:9. */
  $: aspect = meta?.dim && meta.dim.w > 0 ? Math.max(meta.dim.w / meta.dim.h, 4 / 5) : 16 / 9;

  $: timestamp = video?.created_at
    ? formatDistanceToNow(new Date(video.created_at * 1000), { addSuffix: true })
    : '';
</script>

{#if loading}
  <div class="video-embed-card video-embed-loading my-1" role="status">
    <div class="w-4 h-4 bg-accent-gray rounded-full animate-pulse"></div>
    <span class="text-xs" style="color: var(--color-caption)">Loading video…</span>
  </div>
{:else if !video}
  <div class="video-embed-card video-embed-missing my-1">
    <VideoIcon size={16} weight="regular" />
    <span class="text-xs" style="color: var(--color-caption)">Video not found</span>
    {#if missing && coordinate}
      <button class="video-retry" on:click|stopPropagation={loadCoordinate}>Retry</button>
    {/if}
  </div>
{:else}
  <div
    class="video-embed-card my-1 cursor-pointer hover:opacity-90 transition-opacity"
    on:click|stopPropagation={open}
    role="link"
    tabindex="0"
    on:keydown={handleKey}
  >
    <div class="video-poster" style="aspect-ratio: {aspect};">
      {#if meta?.poster && !covered}
        <img
          src={posterFallback.has(meta.poster)
            ? meta.poster
            : optimizeImageUrl(meta.poster, { width: 640 })}
          alt={meta?.alt || meta?.title || ''}
          loading="lazy"
          decoding="async"
          on:error={(e) => {
            const img = e.currentTarget;
            if (
              img instanceof HTMLImageElement &&
              meta?.poster &&
              retryOriginal(posterFallback, img.currentSrc || img.src, meta.poster)
            ) {
              posterFallback = new Set(posterFallback);
            }
          }}
        />
      {:else}
        <div class="video-poster-blank"></div>
      {/if}
      <div class="video-play">
        <PlayIcon size={40} weight="fill" />
      </div>
      {#if meta?.duration}
        <span class="video-duration">{formatVideoDuration(meta.duration)}</span>
      {/if}
    </div>
    <div class="video-embed-body">
      <div class="flex items-center gap-2 min-w-0">
        <span class="video-kind-badge">{meta?.isShort ? 'SHORT' : 'VIDEO'}</span>
        <span class="video-title truncate">
          {covered ? SENSITIVE_LABEL : meta?.title || meta?.alt || 'Video'}
        </span>
      </div>
      <div class="flex items-center gap-1.5 mt-1.5 min-w-0">
        <CustomAvatar {pubkey} size={16} />
        <span class="video-author">
          <AuthorName event={video} interactive={false} />
        </span>
        {#if timestamp}
          <span class="video-time">· {timestamp}</span>
        {/if}
      </div>
    </div>
  </div>
{/if}

<style>
  .video-embed-card {
    border-left: 3px solid var(--color-primary);
    background: var(--color-light-input-bg, var(--color-input));
    border-radius: 0.25rem;
    padding: 0.5rem 0.75rem;
  }

  .video-embed-loading {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }

  .video-embed-missing {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    color: var(--color-caption);
  }

  .video-retry {
    margin-left: auto;
    font-size: 0.75rem;
    color: var(--color-primary);
    background: none;
    border: none;
    padding: 0;
    cursor: pointer;
  }

  .video-poster {
    position: relative;
    width: 100%;
    border-radius: 0.5rem;
    overflow: hidden;
    background: var(--color-bg-secondary);
  }

  .video-poster img,
  .video-poster-blank {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  .video-play {
    position: absolute;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    color: rgba(255, 255, 255, 0.92);
    filter: drop-shadow(0 1px 4px rgba(0, 0, 0, 0.5));
    display: flex;
  }

  .video-duration {
    position: absolute;
    right: 0.4rem;
    bottom: 0.4rem;
    font-size: 0.6875rem;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    color: #fff;
    background: rgba(0, 0, 0, 0.65);
    border-radius: 0.25rem;
    padding: 0.0625rem 0.375rem;
  }

  .video-embed-body {
    margin-top: 0.5rem;
    min-width: 0;
  }

  .video-kind-badge {
    flex-shrink: 0;
    font-size: 0.625rem;
    font-weight: 700;
    letter-spacing: 0.03em;
    color: var(--color-primary);
    background: var(--color-bg-secondary);
    border-radius: 0.25rem;
    padding: 0.0625rem 0.375rem;
  }

  .video-title {
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--color-text-primary);
    line-height: 1.3;
    min-width: 0;
  }

  .video-author {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    min-width: 0;
    max-width: 12rem;
    overflow: hidden;
    font-size: 0.75rem;
    font-weight: 500;
    color: var(--color-text-secondary);
  }

  .video-time {
    font-size: 0.75rem;
    color: var(--color-caption);
    white-space: nowrap;
  }
</style>
