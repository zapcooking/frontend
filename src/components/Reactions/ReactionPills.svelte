<script lang="ts">
  import { reactionKey } from '$lib/customEmoji';
  import EmojiGlyph from '../EmojiGlyph.svelte';
  import { onMount } from 'svelte';
  import { ndk, userPublickey } from '$lib/nostr';
  import type { NDKEvent } from '@nostr-dev-kit/ndk';
  import type { TargetType } from '$lib/types/reactions';
  import { publishReaction, canPublishReaction } from '$lib/reactions/publishReaction';
  import { requireAuth } from '$lib/auth/requireAuth';
  import { getEngagementStore, fetchEngagement, markEventAsProcessed, trackOptimisticReaction, clearOptimisticReaction, loadOwnReactions } from '$lib/engagementCache';

  export let event: NDKEvent;
  export let targetType: TargetType;
  /** Set to false when an ancestor feed drives engagement via batchFetchEngagement. */
  export let autoFetch = true;

  const store = getEngagementStore(event.id);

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

  async function handlePillClick(emoji: string, url?: string) {
    const custom = url ? { url } : undefined;
    if (!canPublishReaction($ndk, $userPublickey)) {
      if (!(await requireAuth({ kind: 'react', reason: 'Sign in to react' }))) return;
      // Wait for the new account's own reactions first: one it already
      // left from another device must not be published twice.
      await loadOwnReactions($ndk, event.id, $userPublickey);
    }

    const key = reactionKey(emoji, custom?.url);
    const wasReacted = $store.reactions.userReactions.has(key);

    if (!wasReacted) {
      // Track optimistic reaction BEFORE publishing to prevent double counting
      // This must happen before any async operations so the subscription can detect it
      trackOptimisticReaction(event.id, key, $userPublickey);
      
      // Optimistic update
      store.update(s => {
        const updated = { ...s };
        updated.reactions.userReactions.add(key);
        updated.reactions.count++;
        updated.reactions.userReacted = true;
        
        const existingGroup = updated.reactions.groups.find((g) => reactionKey(g.emoji, g.url) === key);
        if (existingGroup) {
          existingGroup.count++;
          existingGroup.userReacted = true;
        } else {
          updated.reactions.groups = [{ emoji, count: 1, userReacted: true, url: custom?.url }, ...updated.reactions.groups];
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
        // Also mark by event ID as secondary protection
        markEventAsProcessed(event.id, result.id);
      } else {
        // Clear optimistic tracking on failure to allow retry
        clearOptimisticReaction(event.id, key, $userPublickey);
        
        // Revert on failure
        store.update(s => {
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

  const maxVisible = 6;
  $: visibleGroups = $store.reactions.groups.slice(0, maxVisible);
  $: hiddenCount = $store.reactions.groups.length - maxVisible;
  $: hiddenReactionCount = $store.reactions.groups.slice(maxVisible).reduce((sum, g) => sum + g.count, 0);
  
  // Count integrity check - only log significant mismatches in dev mode, throttled
  // Small mismatches are normal during real-time updates
  let lastMismatchLog = 0;
  $: if ($store.reactions.groups.length > 0 && !$store.loading) {
    const sumOfGroups = $store.reactions.groups.reduce((sum, g) => sum + g.count, 0);
    const diff = Math.abs(sumOfGroups - $store.reactions.count);
    // Only log if diff > 5 AND throttle to once per 10 seconds per component
    if (diff > 5 && Date.now() - lastMismatchLog > 10000) {
      lastMismatchLog = Date.now();
      console.debug(`[ReactionPills] Count drift: groups=${sumOfGroups}, total=${$store.reactions.count}, diff=${diff}`);
    }
  }
</script>

{#if $store.reactions.groups.length > 0}
  <div class="flex flex-wrap gap-1.5 mb-2">
    {#each visibleGroups as group (reactionKey(group.emoji, group.url))}
      <button
        type="button"
        class="reaction-pill {group.userReacted ? 'is-active' : ''}"
        on:click={() => handlePillClick(group.emoji, group.url)}
        title={group.userReacted ? `You reacted with ${group.emoji}` : `React with ${group.emoji}`}
      >
        <span class="reaction-emoji"><EmojiGlyph emoji={group.emoji} url={group.url} /></span>
        <span class="reaction-count">{group.count}</span>
      </button>
    {/each}

    {#if hiddenCount > 0}
      <span
        class="reaction-pill reaction-pill--more"
        title="{hiddenCount} more emoji types ({hiddenReactionCount} reactions)"
      >
        +{hiddenReactionCount}
      </span>
    {/if}
  </div>
{/if}

<style>
  .reaction-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.3125rem;
    height: 1.625rem;
    padding: 0 0.625rem;
    border-radius: 999px;
    background-color: var(--color-input-bg);
    box-shadow: inset 0 0 0 1px transparent;
    cursor: pointer;
    transition: background-color 140ms ease, box-shadow 140ms ease;
  }
  .reaction-pill:hover {
    box-shadow: inset 0 0 0 1px var(--color-primary);
  }
  .reaction-pill.is-active {
    background-color: color-mix(in srgb, var(--color-primary) 16%, transparent);
    box-shadow: inset 0 0 0 1px var(--color-primary);
  }
  .reaction-pill--more {
    cursor: default;
  }
  .reaction-emoji {
    font-size: 0.875rem;
    line-height: 1;
  }
  .reaction-count {
    font-size: 0.75rem;
    font-weight: 600;
    color: var(--color-text-secondary);
    font-variant-numeric: tabular-nums;
  }
</style>

