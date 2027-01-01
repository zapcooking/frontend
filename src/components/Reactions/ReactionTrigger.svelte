<script lang="ts">
  import { reactionKey, reactionOf } from '$lib/customEmoji';
  import EmojiGlyph from '../EmojiGlyph.svelte';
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
    loadOwnReactions
  } from '$lib/engagementCache';
  import EmojiReactionPicker from './EmojiReactionPicker.svelte';
  import FullEmojiPicker from './FullEmojiPicker.svelte';
  import HeartIcon from '../icons/HeartIcon.svelte';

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
  $: userEmoji = hasUserReacted ? reactionOf(Array.from($store.reactions.userReactions)[0]) : null;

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

  async function handleReaction(emoji: string, custom?: { url: string; set?: string }) {
    showPicker = false;
    showFullPicker = false;

    // The picker only opens signed in (handleClick); a session that ended
    // since then signs in again and the member picks once more.
    if (!canPublishReaction($ndk, $userPublickey)) {
      await requireAuth({ kind: 'react', reason: 'Sign in to react' });
      return;
    }

    const key = reactionKey(emoji, custom?.url);
    const wasReacted = $store.reactions.userReactions.has(key);

    if (!wasReacted) {
      // Register the pending reaction with engagementCache BEFORE the
      // optimistic store update, and before any await. When the relay
      // echoes the just-published event back through the shared
      // subscription, processReaction will find this entry via
      // `optimisticReactions.has(...)` and skip its own `count++`,
      // leaving only the optimistic +1 that happens below. Without this
      // pre-registration the echo double-counts. Matches the pattern
      // already used by ReactionPills.svelte.
      trackOptimisticReaction(event.id, key, $userPublickey);

      // Optimistic update
      store.update((s) => {
        const updated = { ...s };
        updated.reactions.userReactions.add(key);
        updated.reactions.count++;
        updated.reactions.userReacted = true;

        const existingGroup = updated.reactions.groups.find((g) => reactionKey(g.emoji, g.url) === key);
        if (existingGroup) {
          existingGroup.count++;
          existingGroup.userReacted = true;
        } else {
          updated.reactions.groups = [
            { emoji, count: 1, userReacted: true, url: custom?.url },
            ...updated.reactions.groups
          ];
        }

        return updated;
      });

      const result = await publishReaction({
        ndk: $ndk,
        targetEvent: event,
        emoji,
        custom,
        targetType
      });

      if (result?.id) {
        // Secondary protection — also mark by event id so the subscription's
        // `processed.has(event.id)` short-circuit fires first, covering the
        // case where content normalization drift (e.g. `+` vs `❤️` mapping)
        // would make the optimistic-emoji key miss.
        markEventAsProcessed(event.id, result.id);
      } else {
        // Publish failed — clear the optimistic tracking so a retry can
        // re-register cleanly, and roll back the optimistic store update.
        clearOptimisticReaction(event.id, key, $userPublickey);

        store.update((s) => {
          const updated = { ...s };
          updated.reactions.userReactions.delete(key);
          updated.reactions.count--;

          const group = updated.reactions.groups.find((g) => reactionKey(g.emoji, g.url) === key);
          if (group) {
            group.count--;
            group.userReacted = false;
            if (group.count === 0) {
              updated.reactions.groups = updated.reactions.groups.filter((g) => reactionKey(g.emoji, g.url) !== key);
            }
          }

          updated.reactions.userReacted = updated.reactions.userReactions.size > 0;
          return updated;
        });
      }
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
    <span class={compact ? 'text-lg' : 'text-xl'}><EmojiGlyph
        emoji={userEmoji.emoji}
        url={userEmoji.url}
      /></span>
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
    on:select={(e) => handleReaction(e.detail.emoji, e.detail.custom)}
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
    on:select={(e) => handleReaction(e.detail.emoji, e.detail.custom)}
    on:close={() => (showFullPicker = false)}
  />
{/if}
