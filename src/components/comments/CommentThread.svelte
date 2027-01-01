<script lang="ts">
  /**
   * CommentThread — unified thread container for comments on a root event.
   *
   * Final consolidation of Task 6: merges the pre-Stage-5 Comments.svelte
   * (recipe context) and FeedComments.svelte (feed context) into one
   * component with a variant prop. All shared infrastructure
   * (subscription, post publishing, card rendering, composer) already
   * lives in /lib/comments and sibling components from earlier stages.
   */
  import { onMount, onDestroy } from 'svelte';
  import { ndk, userPublickey } from '$lib/nostr';
  import { requireAuth, signedIn } from '$lib/auth/requireAuth';
  import { NDKEvent } from '@nostr-dev-kit/ndk';
  import { writable, type Readable } from 'svelte/store';
  import CommentCard from './CommentCard.svelte';
  import CustomAvatar from '../CustomAvatar.svelte';
  import { openMonoReply } from '$lib/monoComposerStore';
  import { replyDraftsStore, replyPublishingStore } from '$lib/replyDraftStore';
  import { sendingPosts } from '$lib/stores/sendingPosts';
  import SendingPosts from '../SendingPosts.svelte';
  import {
    createCommentSubscription,
    type CommentSubscription
  } from '$lib/comments/subscription';
  import { isReply } from '$lib/replyContext';

  /**
   * The root event being commented on.
   *  - 'recipe' variant: expected kind 30023 addressable recipe.
   *  - 'feed' variant: expected kind 1 note (or kind 1068 poll).
   */
  export let event: NDKEvent;

  /**
   * Visual + behavioral variant:
   *
   *  - 'recipe': semantic <section> root with h2/h3 headings, eager
   *    subscription on mount, no mute filter, optimistic-add via
   *    onPosted. No collapse.
   *
   *  - 'feed':   <div class="inline-comments" data-event-id> root
   *    (required by the NoteTotalComments DOM-event bridge),
   *    collapsed by default, lazy subscription opened when the bridge
   *    fires a `toggleComments` CustomEvent, mute filter applied, no
   *    optimistic add.
   */
  export let variant: 'recipe' | 'feed';

  /**
   * Optional subscription owned by the caller (Recipe.svelte shares one
   * with the Plated row). When set, this thread reads it and never stops
   * it — the owner controls its lifecycle. When null, the thread opens and
   * stops its own, as before.
   */
  export let subscription: CommentSubscription | null = null;

  let sub: CommentSubscription | null = null;
  let events: Readable<NDKEvent[]> = writable([]);

  // Recipe opens immediately; feed stays collapsed until NoteTotalComments
  // fires the toggle CustomEvent.
  let showComments = variant === 'recipe';

  // Feed-only: NoteTotalComments bridge. The query selector pattern is
  // preserved verbatim from the pre-Stage-5 FeedComments.svelte —
  // NoteTotalComments' click handler uses the same selector + closest()
  // to locate this root and dispatches 'toggleComments' here. Do not
  // migrate the bridge to bind:this / props during this stage; that's a
  // separate scope.
  onMount(() => {
    if (variant !== 'feed') return;
    const handleToggleEvent = () => {
      showComments = !showComments;
    };
    const element = document.querySelector(`[data-event-id="${event.id}"]`);
    if (element) {
      element.addEventListener('toggleComments', handleToggleEvent);
      return () => {
        element.removeEventListener('toggleComments', handleToggleEvent);
      };
    }
  });

  onDestroy(() => {
    sub?.stop();
    sub = null;
  });

  // Recipe: eager (showComments is true from init). Feed: lazy
  // (showComments toggles from the bridge). `sub` nulled in onDestroy
  // so reconnect paths re-subscribe cleanly.
  $: if (subscription) {
    // An own subscription opened before the shared one arrived is redundant.
    sub?.stop();
    sub = null;
    events = subscription.events;
  }

  $: if (!subscription && $ndk && !sub && showComments) {
    sub = createCommentSubscription($ndk, event, {
      closeOnEose: false,
      applyMuteFilter: variant === 'feed'
    });
    events = sub.events;
  }

  function handlePosted(posted: NDKEvent) {
    // Optimistic add for recipe; feed relies on subscription round-trip.
    if (variant === 'recipe') (subscription ?? sub)?.addLocal(posted);
  }

  // On its way out, it's shown among the comments instead.
  $: draftPreview = $replyPublishingStore.has(event.id)
    ? ''
    : ($replyDraftsStore.find((d) => d.targetId === event.id && d.pubkey === $userPublickey)?.preview ?? '');
  $: sendingTargets = [event.id, ...$events.map((e) => e.id)];
  $: sendingHere = $sendingPosts.some((p) => !!p.targetId && sendingTargets.includes(p.targetId));

  async function openCommentComposer() {
    if (!(await requireAuth({ kind: 'reply', reason: variant === 'recipe' ? 'Sign in to comment' : 'Sign in to reply' }))) return;
    openMonoReply({
      parentEvent: event,
      placeholder: variant === 'recipe' ? 'Write a comment...' : 'Write a reply...',
      submitLabel: variant === 'recipe' ? 'Comment' : 'Reply',
      onPosted: handlePosted
    });
  }
</script>

{#if variant === 'recipe'}
  <section id="comments-section" class="space-y-6">
    <h2 class="text-2xl font-bold">Comments</h2>

    <div class="comments-list comments-list--recipe">
      {#if $events.length === 0}
        {#if !sendingHere}
          <p class="text-caption">No comments yet. Be the first to comment!</p>
        {/if}
      {:else}
        {#each $events as comment (comment.id)}
          <CommentCard
            variant="recipe"
            event={comment}
            allComments={$events}
            rootEvent={event}
            onPosted={handlePosted}
          />
        {/each}
      {/if}
      <SendingPosts targets={sendingTargets} arrived={$events} />
    </div>

    <div class="space-y-3 pt-4 border-t">
      <h3 class="text-lg font-semibold">Add a comment</h3>
      {#if $signedIn}
        <button type="button" class="comment-trigger-bar" on:click={openCommentComposer}>
          <span class="flex-shrink-0">
            <CustomAvatar pubkey={$userPublickey} size={36} />
          </span>
          <span class="comment-trigger-placeholder">
            {#if draftPreview}
              Continue your comment — {draftPreview}
            {:else}
              Write a comment...
            {/if}
          </span>
        </button>
      {:else}
        <p class="text-sm text-caption">Sign in to comment.</p>
        <button type="button" class="text-sm underline hover:opacity-80" on:click={openCommentComposer}>Sign in</button>
      {/if}
    </div>
  </section>
{:else}
  <div class="inline-comments" data-event-id={event.id}>
    {#if showComments}
      <div class="mt-3 space-y-4 pt-3" style="border-top: 1px solid var(--color-input-border)">
        <div class="comments-list">
          {#if $events.length === 0}
            {#if !isReply(event) && !sendingHere}
              <!-- Top-level posts get the empty-state nudge; a reply's
                   inline thread stays quiet when it has no children. -->
              <p class="text-sm text-caption">
                No replies yet.
                {#if !$signedIn}
                  <button type="button" class="underline hover:opacity-80" on:click={openCommentComposer}>Sign in</button>
                  to reply!
                {:else}
                  Be the first to reply!
                {/if}
              </p>
            {/if}
          {:else}
            {#each $events as comment (comment.id)}
              <CommentCard
                variant="feed"
                event={comment}
                allComments={$events}
                rootEvent={event}
              />
            {/each}
          {/if}
          <SendingPosts targets={sendingTargets} arrived={$events} />
        </div>

        {#if $signedIn}
          <button type="button" class="comment-trigger-bar comment-trigger-bar--compact" on:click={openCommentComposer}>
            <span class="flex-shrink-0">
              <CustomAvatar pubkey={$userPublickey} size={32} />
            </span>
            <span class="comment-trigger-placeholder">
              {#if draftPreview}
                Continue your reply — {draftPreview}
              {:else}
                Write a reply...
              {/if}
            </span>
          </button>
        {:else}
          <div
            class="text-sm text-caption pt-2"
            style="border-top: 1px solid var(--color-input-border)"
          >
            <button type="button" class="text-primary hover:underline" on:click={openCommentComposer}>Log in</button> to reply
          </div>
        {/if}
      </div>
    {/if}
  </div>
{/if}

<style>
  .comments-list {
    display: flex;
    flex-direction: column;
    gap: 0;
  }

  /* Recipe comments are sunken cards — space them out. */
  .comments-list--recipe {
    gap: 0.75rem;
  }

  .comment-trigger-bar {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    width: 100%;
    padding: 0.75rem 0.875rem;
    border-radius: 0.75rem;
    border: 1px solid var(--color-input-border);
    background-color: var(--color-bg-secondary);
    text-align: left;
    cursor: pointer;
    transition: border-color 0.15s ease;
  }

  .comment-trigger-bar--compact {
    padding: 0.625rem 0.75rem;
  }

  .comment-trigger-bar:hover {
    border-color: var(--color-primary);
  }

  .comment-trigger-placeholder {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.875rem;
    color: var(--color-caption);
  }
</style>
