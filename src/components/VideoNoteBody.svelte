<script lang="ts">
  /**
   * A NIP-71 video event rendered as note body: title (addressable kinds
   * carry it as a tag, not as content), the event's own text when it has
   * any, then hashtag chips (capped at six, lowercased — Jumble's shape),
   * then the player. Kinds 21/22/34235/34236.
   */
  import { goto } from '$app/navigation';
  import type { NDKEvent } from '@nostr-dev-kit/ndk';
  import { titleToShow } from '$lib/bites/rules';
  import { isAddressableVideoKind, parseVideoEvent } from '$lib/nip71';
  import NoteContent from './NoteContent.svelte';
  import SensitiveCover from './SensitiveCover.svelte';
  import VideoPlayer from './VideoPlayer.svelte';

  export let event: NDKEvent;

  const MAX_HASHTAGS = 6;

  $: addressable = isAddressableVideoKind(event.kind);
  $: meta = addressable ? parseVideoEvent(event) : null;
  $: title = titleToShow(meta?.title, event.content ?? '');
  $: hashtags = meta?.hashtags ?? [];
</script>

<SensitiveCover {event}>
  <div class="video-note-body">
    {#if title}
      <h1
        class="text-[19px] font-semibold leading-snug mb-1"
        style="color: var(--color-text-primary)"
      >
        {title}
      </h1>
    {/if}

    {#if event.content?.trim()}
      <NoteContent content={event.content} {event} />
    {/if}

    {#if hashtags.length > 0}
      <div class="flex flex-wrap gap-1.5 mt-1.5">
        {#each hashtags.slice(0, MAX_HASHTAGS) as tag (tag)}
          <button class="video-hashtag" on:click={() => goto(`/tag/${tag.toLowerCase()}`)}>
            #{tag.toLowerCase()}
          </button>
        {/each}
      </div>
    {/if}

    <div class="mt-2">
      <VideoPlayer {event} />
    </div>
  </div>
</SensitiveCover>

<style>
  .video-hashtag {
    font-size: 0.8125rem;
    color: var(--color-primary);
    background: var(--color-bg-secondary);
    border-radius: 9999px;
    padding: 0.0625rem 0.5rem;
    border: none;
    cursor: pointer;
  }

  .video-hashtag:hover {
    text-decoration: underline;
  }
</style>
