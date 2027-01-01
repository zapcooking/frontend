<script lang="ts">
  import { reactionKey } from '$lib/customEmoji';
  import EmojiGlyph from '../EmojiGlyph.svelte';
  import { onMount, onDestroy, beforeUpdate } from 'svelte';
  import { ndk, userPublickey } from '$lib/nostr';
  import type { NDKEvent, NDKSubscription } from '@nostr-dev-kit/ndk';
  import type { TargetType, AggregatedReactions } from '$lib/types/reactions';
  import { aggregateReactions } from '$lib/reactionAggregator';
  import { publishReaction, canPublishReaction } from '$lib/reactions/publishReaction';
  import { fetchCount } from '$lib/countQuery';
  import { targetsEvent } from '$lib/engagementTarget';
  import EmojiReactionPicker from './EmojiReactionPicker.svelte';
  import FullEmojiPicker from './FullEmojiPicker.svelte';
  import HeartIcon from '../icons/HeartIcon.svelte';
  import PlusIcon from 'phosphor-svelte/lib/Plus';

  export let event: NDKEvent;
  export let targetType: TargetType;
  export let compact = false;

  let loading = true;
  let fastCountLoaded = false;
  let reactions: AggregatedReactions = {
    groups: [],
    totalCount: 0,
    userReactions: new Set()
  };
  let showPicker = false;
  let showFullPicker = false;
  let subscription: NDKSubscription | null = null;
  let reactionEvents: NDKEvent[] = [];
  let processedIds = new Set<string>();
  let buttonEl: HTMLButtonElement;

  // Monotonically-increasing token used by loadReactions to cancel work
  // started against a stale event.id. Each call captures the current
  // value, and mutations / subscriptions after any await check against
  // `currentLoadToken` — if the token has advanced, a newer call owns
  // this component's state and the older call bails. Without this, an
  // in-flight fetchCount could resolve after the event prop changed,
  // overwrite `subscription` with a subscription to the stale id, and
  // leak the newer call's subscription.
  let currentLoadToken = 0;

  function getFilter() {
    if (targetType === 'recipe') {
      const dTag = event.tags.find((t) => t[0] === 'd')?.[1];
      const pubkey = event.author?.hexpubkey || event.pubkey;
      return {
        kinds: [7],
        '#a': [`${event.kind}:${pubkey}:${dTag}`]
      };
    } else {
      return {
        kinds: [7],
        '#e': [event.id]
      };
    }
  }

  function processEvents() {
    reactions = aggregateReactions(reactionEvents, $userPublickey);
  }

  async function loadReactions() {
    if (!event?.id) return;

    // Claim the latest load slot. Every mutation / subscription below
    // guards against `myToken !== currentLoadToken` — if a later
    // `loadReactions()` overtakes us mid-await, we drop our partial
    // work and the newer call owns the component's state.
    const myToken = ++currentLoadToken;

    loading = true;
    reactionEvents = [];
    processedIds.clear();
    fastCountLoaded = false;

    // FAST PATH: Try NIP-45 COUNT query first for instant total
    try {
      const filter = getFilter();
      const countResult = await fetchCount(
        { kinds: filter.kinds, ...('#a' in filter ? { '#a': filter['#a'] } : { '#e': filter['#e'] }) },
        { timeout: 2000 }
      );

      // Post-await check: abort if a newer loadReactions has started.
      if (myToken !== currentLoadToken) return;

      if (countResult && countResult.count > 0) {
        // Show fast count immediately (just total, no breakdown)
        reactions = {
          ...reactions,
          totalCount: countResult.count
        };
        loading = false;
        fastCountLoaded = true;
      }
    } catch {
      // Fast count failed, subscription will provide data
    }

    // Second gate before any subscription work — the catch above may
    // have swallowed the await, so re-check here too.
    if (myToken !== currentLoadToken) return;

    // FULL PATH: Subscribe for detailed breakdown + user reactions
    try {
      const filter = getFilter();
      const newSub = $ndk.subscribe(filter);

      // NDK subscribe is synchronous but the filter build above may
      // have raced too; final check before we hand ownership over.
      // If we lost the race, stop the just-created sub immediately so
      // it doesn't leak.
      if (myToken !== currentLoadToken) {
        newSub.stop();
        return;
      }
      subscription = newSub;

      subscription.on('event', (e: NDKEvent) => {
        if (myToken !== currentLoadToken) return;
        if (!e.id || processedIds.has(e.id)) return;
        // The '#e' filter matches context e-tags too; only the effective
        // NIP-10 target's note counts. Recipes match via '#a' and their
        // reactions may carry no e tag at all, so they are exempt.
        if (targetType !== 'recipe' && !targetsEvent(e.tags, event.id)) return;
        processedIds.add(e.id);
        reactionEvents = [...reactionEvents, e];
        processEvents();
        loading = false;
      });

      subscription.on('eose', () => {
        if (myToken !== currentLoadToken) return;
        loading = false;
      });
    } catch (error) {
      console.error('Error loading reactions:', error);
      loading = false;
    }
  }

  async function handleReaction(emoji: string, custom?: { url: string; set?: string }) {
    showPicker = false;
    showFullPicker = false;

    if (!canPublishReaction($ndk, $userPublickey)) {
      window.location.href = '/login?redirect=' + encodeURIComponent(window.location.pathname);
      return;
    }

    const key = reactionKey(emoji, custom?.url);
    // Optimistic update
    const wasReacted = reactions.userReactions.has(key);
    if (!wasReacted) {
      reactions.userReactions.add(key);
      const existingGroup = reactions.groups.find((g) => reactionKey(g.emoji, g.url) === key);
      if (existingGroup) {
        existingGroup.count++;
        existingGroup.userReacted = true;
      } else {
        reactions.groups = [{ emoji, count: 1, userReacted: true, url: custom?.url }, ...reactions.groups];
      }
      reactions.totalCount++;
      reactions = reactions;
    }

    const result = await publishReaction({
      ndk: $ndk,
      targetEvent: event,
      emoji,
      custom,
      targetType
    });

    if (result) {
      if (result.id) {
        processedIds.add(result.id);
      }
    } else {
      // Revert on failure
      if (!wasReacted) {
        reactions.userReactions.delete(key);
        const group = reactions.groups.find((g) => reactionKey(g.emoji, g.url) === key);
        if (group) {
          group.count--;
          group.userReacted = false;
          if (group.count === 0) {
            reactions.groups = reactions.groups.filter((g) => reactionKey(g.emoji, g.url) !== key);
          }
        }
        reactions.totalCount--;
        reactions = reactions;
      }
    }
  }

  function handleAddClick() {
    if (!canPublishReaction($ndk, $userPublickey)) {
      window.location.href = '/login?redirect=' + encodeURIComponent(window.location.pathname);
      return;
    }
    showPicker = !showPicker;
  }

  function handlePillClick(emoji: string, url?: string) {
    handleReaction(emoji, url ? { url } : undefined);
  }

  // Lifecycle: load once on mount, re-subscribe only when the `event`
  // prop's id actually changes after mount. The prior implementation
  // had both `onMount(loadReactions)` AND a reactive
  // `$: if (event?.id) loadReactions()` — the latter fired on any
  // reactive dependency tick, creating a second subscription on
  // first mount (plus more on subsequent ticks) without stopping
  // the previous one. onDestroy only stopped the latest `subscription`
  // reference, so earlier subs leaked.
  //
  // `mounted` guard prevents `beforeUpdate` from firing a redundant
  // load on the pre-mount tick (it runs before onMount on initial
  // render). `lastEventId` tracks the id we currently hold a sub
  // against so we only react to real id changes, not to any other
  // reactive update this component consumes.
  let mounted = false;
  let lastEventId: string | null = null;

  onMount(() => {
    mounted = true;
    lastEventId = event?.id ?? null;
    if (lastEventId) loadReactions();
  });

  beforeUpdate(() => {
    if (!mounted) return;
    const newId = event?.id ?? null;
    if (newId && newId !== lastEventId) {
      subscription?.stop();
      lastEventId = newId;
      loadReactions();
    }
  });

  onDestroy(() => {
    subscription?.stop();
  });
</script>

<div class="flex items-center gap-1">
  <!-- Emoji pills when reactions exist -->
  {#if reactions.groups.length > 0}
    {#each reactions.groups.slice(0, 5) as group}
      <button
        type="button"
        class="flex items-center gap-1 h-6 px-1.5 rounded-full border text-sm transition-colors cursor-pointer {group.userReacted
          ? 'border-primary bg-primary/20'
          : 'border-transparent bg-accent-gray hover:border-primary hover:bg-primary/20'}"
        on:click={() => handlePillClick(group.emoji, group.url)}
        title={group.userReacted ? `You reacted with ${group.emoji}` : `React with ${group.emoji}`}
      >
        <span class="text-base"><EmojiGlyph emoji={group.emoji} url={group.url} /></span>
        <span class="text-caption text-xs">{group.count}</span>
      </button>
    {/each}
  {/if}

  <!-- Add reaction button (heart when no reactions, + when reactions exist) -->
  <button
    bind:this={buttonEl}
    type="button"
    class="flex items-center gap-1 h-6 px-1.5 rounded-full transition-colors cursor-pointer hover:bg-accent-gray {reactions.groups.length === 0 ? '' : 'border border-dashed border-gray-400'}"
    class:opacity-50={!$userPublickey}
    on:click={handleAddClick}
    title={!$userPublickey ? 'Login to react' : 'Add reaction'}
  >
    {#if reactions.groups.length === 0}
      <HeartIcon size={compact ? 18 : 20} class="text-caption" />
      <span class="text-caption text-sm">
        {#if loading}...{:else}{reactions.totalCount}{/if}
      </span>
    {:else}
      <PlusIcon size={14} class="text-caption" />
    {/if}
  </button>
</div>

<!-- Quick picker -->
{#if showPicker}
  <EmojiReactionPicker
    anchorEl={buttonEl}
    userReactions={reactions.userReactions}
    on:select={(e) => handleReaction(e.detail.emoji, e.detail.custom)}
    on:openFullPicker={() => {
      showPicker = false;
      showFullPicker = true;
    }}
    on:close={() => (showPicker = false)}
  />
{/if}

<!-- Full picker modal (lazy-mounted on demand) -->
{#if showFullPicker}
  <FullEmojiPicker
    open={showFullPicker}
    anchorEl={buttonEl}
    on:select={(e) => handleReaction(e.detail.emoji, e.detail.custom)}
    on:close={() => (showFullPicker = false)}
  />
{/if}
