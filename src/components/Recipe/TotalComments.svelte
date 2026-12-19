<script lang="ts">
  import { ndk, userPublickey } from '$lib/nostr';
  import type { NDKEvent } from '@nostr-dev-kit/ndk';
  import CommentIcon from 'phosphor-svelte/lib/ChatTeardropText';
  import { onMount, onDestroy } from 'svelte';
  import { createCommentFilter } from '$lib/commentFilters';
  import { getAddressableCommentCount, fetchCount } from '$lib/countQuery';

  export let event: NDKEvent;
  let loading = true;
  let totalCommentAmount: number = 0;
  let subscription: any = null;
  let countFetched = false;
  let eoseReceived = false;
  let destroyed = false;

  onMount(async () => {
    // FAST PATH: Try NIP-45 COUNT query first
    try {
      let fastCount: number | null = null;
      
      if (event.kind === 30023) {
        // For recipes, use addressable comment count
        const dTag = event.tags.find((t) => t[0] === 'd')?.[1];
        const pubkey = event.author?.pubkey || event.author?.hexpubkey || event.pubkey;
        if (dTag && pubkey) {
          fastCount = await getAddressableCommentCount(event.kind, pubkey, dTag, { timeout: 2000 });
        }
      } else {
        // For regular notes, use event ID
        const result = await fetchCount({ kinds: [1], '#e': [event.id] }, { timeout: 2000 });
        fastCount = result?.count ?? null;
      }

      if (destroyed) return;
      
      if (fastCount !== null) {
        totalCommentAmount = fastCount;
        loading = false;
        countFetched = true;
      }
    } catch {
      // Fast count failed, will fall back to subscription
    }

    if (destroyed) return;

    // FULL PATH: Subscribe for accurate count + real-time updates
    const filter = createCommentFilter(event);
    subscription = $ndk.subscribe(filter, { closeOnEose: true });

    // Dedup by event id. The NDK subscription pool fans the same event
    // in from every connected relay that holds it; without this Set
    // we'd `eventCount++` once per arrival, inflating the recipe
    // comment count to roughly `N_comments * N_relays`. The shared
    // createCommentSubscription in $lib/comments/subscription.ts uses
    // the same pattern — this component is the outlier.
    const processedIds = new Set<string>();
    let eventCount = 0;
    subscription.on('event', (ev: NDKEvent) => {
      if (destroyed || !ev.id || processedIds.has(ev.id)) return;
      // The thread filters include kind-5 deletions (NIP-09) so the page
      // can apply them; a deletion is not a comment to count.
      if (ev.kind === 5) return;
      processedIds.add(ev.id);
      eventCount++;
      // Only update if:
      // - We didn't get a fast count, OR
      // - EOSE has been received (subscription is authoritative), OR
      // - Subscription count is higher than fast count
      if (!countFetched || eoseReceived || eventCount > totalCommentAmount) {
        totalCommentAmount = eventCount;
      }
      loading = false;
    });

    subscription.on('eose', () => {
      if (destroyed) return;
      eoseReceived = true;
      loading = false;
      // Subscription count is authoritative after EOSE, even if 0
      // This ensures accuracy over potentially stale fast count
      totalCommentAmount = eventCount;
    });
  });

  onDestroy(() => {
    destroyed = true;
    if (subscription) {
      subscription.stop();
      subscription = null;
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
  <span class="text-caption">{#if loading}...{:else}{totalCommentAmount}{/if}</span>
</button>
