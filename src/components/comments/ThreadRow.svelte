<script lang="ts">
  /**
   * One row in a flattened thread.
   *
   * Deliberately not recursive. Rows carry their own depth and sit in a
   * flat list, so a deep reply doesn't nest a container — and a guide
   * rail — per ancestor. Nesting is what stacks parallel pinstripes down
   * the left edge and marches text off the right.
   *
   * The rail matches the Android client: a single vertical line per row
   * that curves through a rounded corner into a short horizontal run
   * toward the reply, rather than one straight line for every ancestor
   * level. Its top is dashed when the spine doesn't continue from the row
   * directly above, so it doesn't appear to start in mid-air.
   */
  import { onMount } from 'svelte';
  import { nip19 } from 'nostr-tools';
  import type { NDKEvent } from '@nostr-dev-kit/ndk';
  import CaretDownIcon from 'phosphor-svelte/lib/CaretDown';
  import CaretRightIcon from 'phosphor-svelte/lib/CaretRight';
  import Avatar from '../Avatar.svelte';
  import CustomName from '../CustomName.svelte';
  import NoteContent from '../NoteContent.svelte';
  import NoteActionBar from '../NoteActionBar.svelte';
  import NoteReactionPills from '../NoteReactionPills.svelte';
  import PostActionsMenu from '../PostActionsMenu.svelte';
  import PollDisplay from '../PollDisplay.svelte';
  import PowBadge from '../PowBadge.svelte';
  import { threadIndentPx } from '$lib/thread/threadFlatten';
  import { muteListStore, mutedPubkeys } from '$lib/muteListStore';
  import { eventPath } from '$lib/utils/eventUrl';
  import { openNote } from '$lib/shownNotes';

  export let event: NDKEvent;
  export let depth: number = 0;
  export let connectorStartsMidAir: boolean = false;
  /** Replies under this note, shown on the collapse toggle. */
  export let descendantCount: number = 0;
  /** Whether the reader has folded this branch. */
  export let collapsed: boolean = false;
  export let onToggleCollapse: (() => void) | undefined = undefined;
  /** Author of the note this row answers, for the "Replying to" line. */
  export let replyingToPubkey: string | undefined = undefined;
  /** Opens the reply modal for this row. Absent = no reply affordance. */
  export let onReply: (() => void) | undefined = undefined;
  /** Opens the reply modal from the row's comment button. */
  export let onCommentClick: (() => void) | undefined = undefined;
  /** Author of the root note, badged as OP wherever they appear. */
  export let rootAuthor: string | undefined = undefined;
  export let formatTime: (timestamp: number) => string;

  // Reaction pills and the action bar each open a per-note, multi-relay
  // subscription on mount. A long thread renders dozens of rows at once,
  // so engagement is mounted only once the row is near the viewport; a
  // same-height placeholder holds the layout until then.
  let rowEl: HTMLElement | null = null;
  let engagementReady = false;
  // Muted replies collapse behind a per-row reveal, the same contract as
  // CommentCard: the placeholder names no author and reveals only this
  // row. The mute list may never have loaded on a direct thread link —
  // the load is deduped and cached by the store.
  let mutedRevealed = false;
  $: authorMuted = $mutedPubkeys.has(event.pubkey);
  onMount(() => {
    void muteListStore.load();
    if (typeof IntersectionObserver === 'undefined' || !rowEl) {
      engagementReady = true;
      return;
    }
    // The note page scrolls inside #app-scroll. Observing against the
    // viewport would be clipped by that container, so the preload margin
    // would never reach below its fold; root at the container when it is
    // an ancestor (closest() is null otherwise, and null means viewport).
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          engagementReady = true;
          observer.disconnect();
        }
      },
      { root: rowEl.closest('#app-scroll'), rootMargin: '600px 0px' }
    );
    observer.observe(rowEl);
    return () => observer.disconnect();
  });

  /** Dashed run at the top of the rail, matching Android's 14dp. */
  const DASH_HEIGHT_PX = 14;

  $: indent = threadIndentPx(depth);
  $: showConnector = depth > 0;
  $: pubkey = event.author?.hexpubkey || event.pubkey;
  $: npub = nip19.npubEncode(pubkey);
  $: isOp = Boolean(rootAuthor) && pubkey === rootAuthor;
  $: isReply = depth > 0;
  $: permalink = eventPath(event);
  $: replyWord = descendantCount === 1 ? 'reply' : 'replies';

  function gotoUnlessInteractive(e: MouseEvent) {
    if (e.target instanceof Element && e.target.closest('a, button')) return;
    void openNote(event);
  }
</script>

<div
  bind:this={rowEl}
  class="thread-row"
  class:has-connector={showConnector}
  class:dashed-top={showConnector && connectorStartsMidAir}
  style="--indent: {indent}px; --dash-height: {DASH_HEIGHT_PX}px"
>
  <!-- The body is a pointer convenience, not a control: it holds author
       links, the actions menu and the reaction/action buttons, which a
       link role would hide from assistive tech. The timestamp is the
       row's real permalink for keyboard and screen-reader users. -->
  <!-- svelte-ignore a11y-click-events-have-key-events a11y-no-noninteractive-element-interactions -->
  <article class="row-body" on:click={gotoUnlessInteractive}>
    {#if authorMuted && !mutedRevealed}
      <button
        type="button"
        class="muted-reply-reveal"
        on:click|stopPropagation={() => (mutedRevealed = true)}
      >
        Reply from an account you muted · <span class="muted-reply-view">view</span>
      </button>
    {:else}
    <div class="flex items-center justify-between gap-3 mb-2">
      <div class="flex items-center gap-3 min-w-0">
        <a href="/user/{npub}" class="flex-shrink-0" on:click|stopPropagation>
          <Avatar {pubkey} size={isReply ? 28 : 32} />
        </a>
        <div class="flex items-center gap-2 min-w-0">
          <a
            href="/user/{npub}"
            class="font-semibold transition-colors username-link truncate min-w-0 {isReply
              ? 'text-sm'
              : 'text-[15px]'}"
            style="color: var(--color-text-primary)"
            on:click|stopPropagation
          >
            <CustomName {pubkey} />
          </a>
          {#if isOp}
            <span class="op-badge">OP</span>
          {/if}
          <a
            href={permalink}
            class="text-xs row-permalink"
            style="color: var(--color-caption)"
            on:click|stopPropagation
          >
            {event.created_at ? formatTime(event.created_at) : ''}
          </a>
          <PowBadge id={event.id} tags={event.tags} />
        </div>
        {#if authorMuted && mutedRevealed}
          <button
            type="button"
            class="muted-reply-hide"
            on:click|stopPropagation={() => (mutedRevealed = false)}
          >Hide</button>
        {/if}
      </div>
      <!-- Only stops the row's click-to-navigate; the menu owns its controls. -->
      <!-- svelte-ignore a11y-click-events-have-key-events a11y-no-static-element-interactions -->
      <span on:click|stopPropagation>
        <PostActionsMenu {event} />
      </span>
    </div>

    <!-- Answers-at-a-glance: the reference clients label every reply with
         the note it answers, so an expanded branch reads as a conversation
         rather than a stack of non sequiturs. -->
    {#if replyingToPubkey}
      <div class="replying-to">
        <span>Replying to</span>
        <CustomName pubkey={replyingToPubkey} interactive={false} />
      </div>
    {/if}

    <div
      class="leading-normal {isReply ? 'text-[14px]' : 'text-[15px]'}"
      style="color: var(--color-text-primary)"
    >
      {#if event.kind === 1068}
        <PollDisplay {event} />
      {:else}
        <NoteContent content={event.content} {event} showNostrEmbeds={!isReply} />
      {/if}
    </div>

    <!-- svelte-ignore a11y-click-events-have-key-events a11y-no-static-element-interactions -->
    <div class="mt-2" on:click|stopPropagation>
      {#if engagementReady}
        <NoteReactionPills {event} />
        <NoteActionBar {event} variant={isReply ? 'compact' : 'default'} showCheffy={!isReply} onCommentClick={onCommentClick} />
      {:else}
        <div class="engagement-placeholder" aria-hidden="true"></div>
      {/if}
      {#if (onReply || (descendantCount > 0 && onToggleCollapse))}
        <div class="row-inline-actions">
          {#if onReply}
            <button
              type="button"
              class="row-reply-btn"
              on:click={onReply}
            >
              Reply
            </button>
          {/if}
          {#if descendantCount > 0 && onToggleCollapse}
            <button
              type="button"
              class="collapse-toggle"
              aria-expanded={!collapsed}
              on:click={onToggleCollapse}
            >
              {#if collapsed}
                <CaretRightIcon size={12} weight="bold" />
                <span>Show {descendantCount} {replyWord}</span>
              {:else}
                <CaretDownIcon size={12} weight="bold" />
                <span>Hide {replyWord}</span>
              {/if}
            </button>
          {/if}
        </div>
      {/if}
    </div>
    {/if}
  </article>
</div>

<style>
  .thread-row {
    /* Where this row's rail is drawn, and how far its content clears it.
       The gap used to be one corner radius, which left the avatar sitting
       right on the line. */
    --rail-x: calc(var(--indent) - 8px);
    --rail-gap: 18px;
    position: relative;
    padding: 0.75rem 0 0.75rem calc(var(--rail-x) + var(--rail-gap));
  }

  /*
   * One rail per row: vertical line, rounded corner, short horizontal
   * run to the row's trailing edge — the same geometry the Android client
   * draws. The arc turns within one radius of the rail and the remaining
   * --rail-gap carries the line under the content.
   */
  .thread-row.has-connector::before {
    content: '';
    position: absolute;
    left: var(--rail-x);
    top: 0;
    right: 0;
    bottom: 0;
    border-left: 1px solid var(--color-input-border);
    border-bottom: 1px solid var(--color-input-border);
    border-bottom-left-radius: 8px;
    pointer-events: none;
  }

  /* The rail continues up to a parent that isn't the row above. */
  .thread-row.dashed-top::before {
    top: var(--dash-height);
  }

  .thread-row.dashed-top::after {
    content: '';
    position: absolute;
    left: var(--rail-x);
    top: 0;
    height: var(--dash-height);
    border-left: 1px dashed var(--color-input-border);
    pointer-events: none;
  }

  .row-body {
    position: relative;
    cursor: pointer;
    border-radius: 0.5rem;
  }

  .row-body:hover {
    background-color: var(--color-hover-bg);
    /* Room around the words, without moving them. */
    box-shadow: 0 0 0 8px var(--color-hover-bg);
  }

  .op-badge {
    flex-shrink: 0;
    font-size: 0.625rem;
    font-weight: 600;
    line-height: 1;
    padding: 0.1875rem 0.3125rem;
    border-radius: 0.25rem;
    color: var(--color-text-primary);
    background-color: color-mix(in srgb, var(--color-primary) 15%, transparent);
  }

  /* Muted reply placeholder — same contract as CommentCard's. */
  .muted-reply-hide {
    margin-left: auto;
    font-size: 0.75rem;
    color: var(--color-caption);
    background: none;
    border: 0;
    cursor: pointer;
    padding: 0.125rem 0.375rem;
    border-radius: 6px;
    transition: color 140ms ease;
  }
  .muted-reply-hide:hover {
    color: var(--color-text-primary);
  }
  .muted-reply-reveal {
    display: block;
    width: 100%;
    text-align: left;
    padding: 0.25rem 0;
    font-size: 0.8125rem;
    color: var(--color-caption);
    background: none;
    border: 0;
    cursor: pointer;
    transition: color 140ms ease;
  }
  .muted-reply-reveal:hover {
    color: var(--color-text-primary);
  }
  .muted-reply-view {
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .username-link:hover {
    color: var(--color-primary) !important;
  }

  /* "Replying to @name" — caption line between the header and the body. */
  .replying-to {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    font-size: 0.75rem;
    line-height: 1.2;
    color: var(--color-caption);
    margin: -0.25rem 0 0.375rem;
  }

  .row-inline-actions {
    display: flex;
    align-items: center;
    gap: 0.875rem;
  }

  .row-reply-btn {
    padding: 0.25rem 0;
    font-size: 0.75rem;
    font-weight: 500;
    color: var(--color-caption);
    background: none;
    border: none;
    cursor: pointer;
  }

  .row-reply-btn:hover {
    color: var(--color-primary);
  }

  .row-permalink:hover {
    text-decoration: underline;
  }

  /* Roughly one compact action bar, so rows don't jump as they load. */
  .engagement-placeholder {
    min-height: 2rem;
  }

  .collapse-toggle {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    margin-top: 0.25rem;
    padding: 0.25rem 0;
    font-size: 0.75rem;
    font-weight: 500;
    color: var(--color-caption);
    background: none;
    border: none;
    cursor: pointer;
  }

  .collapse-toggle:hover {
    color: var(--color-primary);
  }
</style>
