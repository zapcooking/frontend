<script lang="ts">
  import type { NDKEvent } from '@nostr-dev-kit/ndk';
  import CommentIcon from 'phosphor-svelte/lib/ChatTeardropText';
  import { onMount } from 'svelte';
  import { readable } from 'svelte/store';
  import { getAddressableCommentCount } from '$lib/countQuery';
  import type { CommentSubscription } from '$lib/comments/subscription';

  export let event: NDKEvent;
  /** What the thread below shows, so the two can't disagree. */
  export let comments: CommentSubscription | null;

  /** A relay's quick answer, until the comments themselves are in. */
  let quick: number | null = null;

  const none = readable<NDKEvent[]>([]);
  const notYet = readable(false);
  $: events = comments?.events ?? none;
  $: eosed = comments?.eosed ?? notYet;
  $: count = $eosed ? $events.length : Math.max(quick ?? 0, $events.length);
  $: loading = !$eosed && quick === null && $events.length === 0;

  onMount(async () => {
    const dTag = event.tags.find((t) => t[0] === 'd')?.[1];
    const pubkey = event.author?.pubkey || event.author?.hexpubkey || event.pubkey;
    if (event.kind !== 30023 || !dTag || !pubkey) return;
    try {
      quick = await getAddressableCommentCount(event.kind, pubkey, dTag, { timeout: 2000 });
    } catch {
      // The comments give the number.
    }
  });
</script>

<button
  class="flex items-center gap-1.5 cursor-pointer self-center"
  on:click={() => {
    // Scroll to comments section
    const commentsSection = document.getElementById('comments-section');
    if (commentsSection) {
      commentsSection.scrollIntoView({ behavior: 'smooth', block: 'start' });

      // Auto-focus the comment input after scroll completes
      setTimeout(() => {
        const commentInput = document.getElementById('comment-input');
        if (commentInput) {
          commentInput.focus();
        }
      }, 500); // Wait for smooth scroll to complete
    }
  }}
  title="View comments"
>
  <CommentIcon size={24} class="text-caption" />
  <span class="text-caption"
    >{#if loading}...{:else}{count}{/if}</span
  >
</button>
