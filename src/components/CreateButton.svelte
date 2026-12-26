<script lang="ts">
  /**
   * The round button at the bottom right: one press opens the composer on
   * Notes. Everything else to write, and the saved drafts, are inside it.
   *
   * Go live is not written in the composer, so it waits to the left of the
   * button, shown on hover or keyboard focus. Touch has neither: the Live
   * page has its own Go live button.
   */
  import { onDestroy, onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import { page } from '$app/stores';
  import { requireAuth } from '$lib/auth/requireAuth';
  import { openMonoComposer, monoDraftCount, monoComposerOpen } from '$lib/monoComposerStore';
  import { miningOp } from '$lib/stores/miningOp';
  import { hasPendingOps } from '$lib/stores/pendingOps';
  import { composerDraftsStored } from '$lib/composerDrafts';
  import { replyDraftsStore } from '$lib/replyDraftStore';
  import { draftsStore as recipeDraftsStore } from '$lib/draftStore';
  import { drafts as articleDraftsStore } from './reads/articleDraftStore';
  import XIcon from 'phosphor-svelte/lib/X';
  import { userPublickey } from '$lib/nostr';
  import GoLiveButton from './GoLiveButton.svelte';

  let isScrolling = false;
  let scrollTimeout: ReturnType<typeof setTimeout> | null = null;
  // Escape puts Go live away until the button is pointed at or focused again.
  let dismissed = false;
  let trigger: HTMLButtonElement;
  let live: HTMLDivElement | undefined;

  function handleKeydown(e: KeyboardEvent) {
    if (e.key !== 'Escape') return;
    // Hiding what has the focus would drop it to the top of the page.
    if (live?.contains(document.activeElement)) trigger.focus();
    dismissed = true;
  }

  $: isCancelMode =
    $page.url.pathname.startsWith('/create') || $page.url.pathname.startsWith('/list/create');
  // A mine holds the single worker for as long as it runs, so a second post
  // started underneath it would sit unread behind the first and look hung.
  // The floating indicator is already on screen saying what the wait is.
  $: isMining = $miningOp !== null;
  // The posting and mining status takes the place beside the button.
  $: offerGoLive = !isCancelMode && !isMining && !$hasPendingOps;

  // The stores say when to count again; the count itself is read from storage.
  const countDrafts = (pubkey: string, ..._changes: unknown[]) => monoDraftCount(pubkey);
  $: draftCount = countDrafts(
    $userPublickey,
    $monoComposerOpen,
    $composerDraftsStored,
    $replyDraftsStore,
    $recipeDraftsStore,
    $articleDraftsStore
  );
  $: draftsLabel = draftCount === 1 ? '1 saved draft' : `${draftCount} saved drafts`;

  function cancel() {
    const cancelEvent = new CustomEvent('create-cancel-requested', { cancelable: true });
    if (!window.dispatchEvent(cancelEvent)) return;
    if (window.history.length > 1) window.history.back();
    else goto('/');
  }

  // Shown to visitors too: sign-in is asked for over the page at the moment
  // the button is pressed, then carries on into the composer.
  async function handleClick() {
    if (isCancelMode) return cancel();
    if (!(await requireAuth({ kind: 'post', reason: 'Sign in to post' }))) return;
    openMonoComposer('notes');
  }

  function handleScroll() {
    isScrolling = true;
    if (scrollTimeout) clearTimeout(scrollTimeout);
    scrollTimeout = setTimeout(() => (isScrolling = false), 160);
  }

  let scrollContainer: HTMLElement | null = null;
  onMount(() => {
    // Listen to scroll on the app-scroll container (not window) since that's where scrolling happens
    scrollContainer = document.getElementById('app-scroll');
    scrollContainer?.addEventListener('scroll', handleScroll, { passive: true });
    // Also listen to window scroll as fallback
    window.addEventListener('scroll', handleScroll, { passive: true });
  });

  onDestroy(() => {
    if (typeof window === 'undefined') return;
    scrollContainer?.removeEventListener('scroll', handleScroll);
    window.removeEventListener('scroll', handleScroll);
    if (scrollTimeout) clearTimeout(scrollTimeout);
  });
</script>

<svelte:window on:keydown={handleKeydown} />

<!-- The pencil comes first in the DOM, so Tab moves from it to Go live. -->
<div
  class="create-button"
  class:is-scrolling={isScrolling}
  role="presentation"
  on:mouseenter={() => (dismissed = false)}
  on:focusin={() => (dismissed = false)}
>
  <button
    bind:this={trigger}
    type="button"
    class="create-trigger"
    class:create-trigger-cancel={isCancelMode}
    disabled={isMining}
    title={isMining ? 'Mining proof of work — finishing your last post' : undefined}
    aria-label={isMining
      ? 'New post (unavailable while mining proof of work)'
      : isCancelMode
        ? 'Cancel'
        : draftCount > 0
          ? `New post, ${draftsLabel}`
          : 'New post'}
    on:click={handleClick}
  >
    {#if isCancelMode}
      <XIcon size={22} weight="bold" />
    {:else}
      <!-- The Android app's compose icon (Material's filled Edit). -->
      <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path
          d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34c-.39-.39-1.02-.39-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"
        />
      </svg>
      {#if draftCount > 0}
        <span class="create-drafts" title={draftsLabel} aria-hidden="true"
          >{draftCount > 99 ? '99+' : draftCount}</span
        >
      {/if}
    {/if}
  </button>

  {#if offerGoLive}
    <div class="create-live" class:dismissed bind:this={live}>
      <GoLiveButton variant="quiet" />
    </div>
  {/if}
</div>

<style>
  .create-button {
    position: fixed;
    right: 1.25rem;
    width: 56px;
    height: 56px;
    /* Sit a comfortable gap above the bottom nav. --bottom-nav-height is
       set by BottomNav and already includes the iOS safe-area inset, so we
       don't add it again here (that double-counted and, with the taller
       redesigned nav, left the FAB hugging the bar). */
    bottom: calc(var(--bottom-nav-height, 56px) + 1rem + var(--timer-widget-offset, 0px));
    z-index: 40;
    transition: opacity 0.2s ease;
  }
  .create-button.is-scrolling {
    opacity: 0.45;
    pointer-events: none;
  }

  .create-trigger {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    height: 100%;
    border-radius: 9999px;
    background: linear-gradient(135deg, var(--color-create-start), var(--color-create-end));
    color: var(--color-on-action);
    box-shadow: 0 10px 25px color-mix(in srgb, var(--color-create-start) 35%, transparent);
    transition: box-shadow 0.2s ease;
  }
  .create-trigger:hover {
    box-shadow: 0 12px 28px color-mix(in srgb, var(--color-create-start) 60%, transparent);
  }
  .create-trigger:focus-visible {
    outline: 2px solid var(--color-text-primary);
    outline-offset: 3px;
  }
  /* Held, not hidden: the button staying put with the floating indicator
     beside it reads as "busy", where a vanishing button reads as broken. */
  .create-trigger:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
  .create-trigger-cancel {
    background: var(--color-input-bg);
    color: var(--color-text-primary);
    box-shadow: none;
  }
  .create-trigger-cancel:hover {
    box-shadow: none;
    background: var(--color-hover-bg);
  }

  .create-drafts {
    position: absolute;
    top: -3px;
    right: -3px;
    min-width: 21px;
    height: 21px;
    padding: 0 5px;
    border-radius: 9999px;
    font-size: 0.75rem;
    font-weight: 700;
    line-height: 21px;
    text-align: center;
    color: var(--color-bg-primary);
    background: var(--color-text-primary);
    box-shadow: 0 0 0 2px var(--color-bg-primary);
  }

  /* The padding is the gap to the button, kept inside so the pointer can
     cross it. Hiding waits a moment, for a pointer that slips off the edge. */
  .create-live {
    position: absolute;
    top: 0;
    right: 100%;
    height: 100%;
    display: flex;
    align-items: center;
    padding-right: 12px;
    opacity: 0;
    visibility: hidden;
    transition:
      opacity 0.15s ease 0.25s,
      visibility 0s linear 0.4s;
  }
  .create-button:has(:focus-visible) .create-live:not(.dismissed) {
    opacity: 1;
    visibility: visible;
    transition-delay: 0s;
  }
  @media (hover: hover) {
    .create-button:hover .create-live:not(.dismissed) {
      opacity: 1;
      visibility: visible;
      transition-delay: 0s;
    }
  }
  .create-live.dismissed {
    transition-delay: 0s;
  }

  @media (min-width: 1024px) {
    /* Desktop: no bottom nav, so position closer to bottom */
    .create-button {
      bottom: calc(1.25rem + var(--timer-widget-offset, 0px));
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .create-live {
      transition-duration: 0s;
    }
  }
</style>
