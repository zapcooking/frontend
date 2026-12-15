<script lang="ts">
  import { onMount } from 'svelte';
  import { ndk, userPublickey } from '$lib/nostr';
  import type { NDKEvent } from '@nostr-dev-kit/ndk';
  import type { TargetType } from '$lib/types/reactions';
  import { publishReaction, canPublishReaction } from '$lib/reactions/publishReaction';
  import { requireAuth } from '$lib/auth/requireAuth';
  import {
    getEngagementStore,
    fetchEngagement,
    markEventAsProcessed,
    trackOptimisticReaction,
    clearOptimisticReaction,
    loadOwnReactions,
    recordOwnReactionEventId,
    getOwnReactionEventId,
    clearOwnReactionEventId
  } from '$lib/engagementCache';
  import { publishDeletionById } from '$lib/eventDeletion';
  import EmojiReactionPicker from './EmojiReactionPicker.svelte';
  import FullEmojiPicker from './FullEmojiPicker.svelte';
  import HeartIcon from 'phosphor-svelte/lib/Heart';

  export let event: NDKEvent;
  export let targetType: TargetType;
  export let compact = false;
  /** Set to false when an ancestor feed drives engagement via batchFetchEngagement. */
  export let autoFetch = true;

  const store = getEngagementStore(event.id);
  let buttonEl: HTMLButtonElement;
  let showPicker = false;
  let showFullPicker = false;

  onMount(() => {
    if (!autoFetch) return;
    // Only fetch if we don't have fresh data or it's not already loading
    // This allows feed components to batch fetch without duplication
    const data = $store;
    if (!data.lastFetched || Date.now() - data.lastFetched > 5 * 60 * 1000) {
      if (!data.loading) {
        fetchEngagement($ndk, event, $userPublickey);
      }
    }
  });

  $: hasUserReacted = $store.reactions.userReactions.size > 0;
  $: userEmoji = hasUserReacted ? Array.from($store.reactions.userReactions)[0] : null;

  async function handleClick() {
    if (!canPublishReaction($ndk, $userPublickey)) {
      if (!(await requireAuth({ kind: 'react', reason: 'Sign in to react' }))) return;
      // The new account's own reactions weren't loaded while signed out;
      // wait for them so the picker can't double-publish one it already has.
      await loadOwnReactions($ndk, event.id, $userPublickey);
      showPicker = true;
      return;
    }
    showPicker = !showPicker;
  }

  function applyLocalUnreact(emoji: string) {
    store.update((s) => {
      const updated = { ...s };
      updated.reactions.userReactions.delete(emoji);
      updated.reactions.count = Math.max(0, updated.reactions.count - 1);

      const group = updated.reactions.groups.find((g) => g.emoji === emoji);
      if (group) {
        group.count = Math.max(0, group.count - 1);
        group.userReacted = false;
        if (group.count === 0) {
          updated.reactions.groups = updated.reactions.groups.filter((g) => g.emoji !== emoji);
        }
      }

      updated.reactions.userReacted = updated.reactions.userReactions.size > 0;
      return updated;
    });
  }

  function applyLocalReact(emoji: string) {
    store.update((s) => {
      const updated = { ...s };
      updated.reactions.userReactions.add(emoji);
      updated.reactions.count++;
      updated.reactions.userReacted = true;

      const existingGroup = updated.reactions.groups.find((g) => g.emoji === emoji);
      if (existingGroup) {
        existingGroup.count++;
        existingGroup.userReacted = true;
      } else {
        updated.reactions.groups = [
          { emoji, count: 1, userReacted: true },
          ...updated.reactions.groups
        ];
      }

      return updated;
    });
  }

  async function handleReaction(emoji: string) {
    showPicker = false;
    showFullPicker = false;

    // The picker only opens signed in (handleClick); a session that ended
    // since then signs in again and the member picks once more.
    if (!canPublishReaction($ndk, $userPublickey)) {
      await requireAuth({ kind: 'react', reason: 'Sign in to react' });
      return;
    }

    const wasReacted = $store.reactions.userReactions.has(emoji);

    if (wasReacted) {
      // Unreact via NIP-09 kind:5 deletion targeting the user's kind:7 reaction
      let reactionId = getOwnReactionEventId(event.id, emoji);
      if (!reactionId) {
        try {
          const ownReactions = await $ndk.fetchEvents({
            kinds: [7],
            authors: [$userPublickey],
            '#e': [event.id]
          });
          for (const ev of ownReactions) {
            const norm = ev.content === '+' || ev.content === '' ? '❤️' : ev.content;
            if (norm === emoji && ev.id) {
              reactionId = ev.id;
              break;
            }
          }
        } catch {
          // Best-effort lookup
        }
      }

      applyLocalUnreact(emoji);
      clearOwnReactionEventId(event.id, emoji);

      if (reactionId) {
        try {
          await publishDeletionById($ndk, reactionId, 7);
        } catch (err) {
          console.error('Error unreacting:', err);
          applyLocalReact(emoji);
          recordOwnReactionEventId(event.id, emoji, reactionId);
        }
      }
      return;
    }

    // Register the pending reaction with engagementCache BEFORE the
    // optimistic store update, and before any await.
    trackOptimisticReaction(event.id, emoji, $userPublickey);
    applyLocalReact(emoji);

    const result = await publishReaction({
      ndk: $ndk,
      targetEvent: event,
      emoji,
      targetType
    });

    if (result?.id) {
      markEventAsProcessed(event.id, result.id);
      recordOwnReactionEventId(event.id, emoji, result.id);
    } else {
      clearOptimisticReaction(event.id, emoji, $userPublickey);
      applyLocalUnreact(emoji);
    }
  }
</script>

<button
  bind:this={buttonEl}
  type="button"
  class="flex items-center gap-1.5 cursor-pointer"
  on:click={handleClick}
  title="Add reaction"
>
  {#if hasUserReacted && userEmoji}
    <span class={compact ? 'text-lg' : 'text-xl'}>{userEmoji}</span>
  {:else}
    <HeartIcon size={20} weight="regular" class="text-caption" />
  {/if}
  <span class="text-caption {compact ? 'text-sm' : ''}">
    {#if $store.loading}<span class="opacity-0">0</span>{:else}{$store.reactions.count}{/if}
  </span>
</button>

<!-- Quick picker -->
{#if showPicker}
  <EmojiReactionPicker
    anchorEl={buttonEl}
    userReactions={$store.reactions.userReactions}
    on:select={(e) => handleReaction(e.detail.emoji)}
    on:openFullPicker={() => {
      showPicker = false;
      showFullPicker = true;
    }}
    on:close={() => (showPicker = false)}
  />
{/if}

<!-- Full picker - anchored to button (lazy-mounted on demand) -->
{#if showFullPicker}
  <FullEmojiPicker
    open={showFullPicker}
    anchorEl={buttonEl}
    on:select={(e) => handleReaction(e.detail.emoji)}
    on:close={() => (showFullPicker = false)}
  />
{/if}
