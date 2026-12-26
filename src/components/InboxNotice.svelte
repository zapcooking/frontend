<script lang="ts">
  /**
   * "Your message inbox is closing", and later "has closed", on pages other
   * than Messages. When it shows and what it says are in $lib/inboxNotice.
   */
  import { onDestroy, onMount } from 'svelte';
  import { browser } from '$app/environment';
  import { page } from '$app/stores';
  import XIcon from 'phosphor-svelte/lib/X';
  import { userPublickey } from '$lib/nostr';
  import { feedInitialLoadDone } from '$lib/startupState';
  import { bottomDockOccupiedByOther, setBottomDockClaim } from '$lib/stores/bottomDock';
  import { streamPlayer } from '$lib/stores/streamPlayer';
  import { monoComposerOpen } from '$lib/monoComposerStore';
  import { longformEditorOpen } from './reads/articleDraftStore';
  import { walletModalOpen } from '$lib/wallet/walletModalStore';
  import { loginOverlayOpen } from '$lib/stores/loginOverlay';
  import { cheffyOpen } from '$lib/stores/cheffyChat';
  import { mobileSearchOpen } from '$lib/stores/mobileSearch';
  import { mobileNavOpen } from '$lib/stores/mobileNav';
  import { userSidePanelOpen } from '$lib/stores/userSidePanel';
  import { cookPlusDiscoveryModalOpen } from '$lib/stores/cookPlusDiscoveryModal';
  import { INBOX_SHUTDOWN, checkInbox, inboxMove } from '$lib/inboxMove';
  import {
    INBOX_NOTICE_DOCK_OWNER,
    LESS_URGENT_BARS,
    checkUntilKnown,
    dismissInboxNotice,
    inboxNotice,
    isInboxNoticeDismissed
  } from '$lib/inboxNotice';

  const dockTaken = bottomDockOccupiedByOther(INBOX_NOTICE_DOCK_OWNER, LESS_URGENT_BARS);

  let now = Date.now();
  let dismissed = false;
  let stopChecking = () => {};

  // Waits for the feed, so it doesn't compete with it for connections.
  $: if (browser && $feedInitialLoadDone) lookFor($userPublickey, now);

  // A page left open past the shutdown changes its words, and asks again if the
  // earlier bar was dismissed.
  onMount(() => {
    if (now >= INBOX_SHUTDOWN) return;
    const timer = setTimeout(() => (now = Date.now()), INBOX_SHUTDOWN - now + 1000);
    return () => clearTimeout(timer);
  });

  function lookFor(pubkey: string, at: number) {
    stopChecking();
    dismissed = Boolean(pubkey) && isInboxNoticeDismissed(pubkey, at);
    if (!pubkey || dismissed) return;
    stopChecking = checkUntilKnown(() => checkInbox(pubkey));
  }

  $: overlayOpen =
    $monoComposerOpen ||
    $longformEditorOpen ||
    $walletModalOpen ||
    $loginOverlayOpen ||
    $cheffyOpen ||
    $mobileSearchOpen ||
    $mobileNavOpen ||
    $userSidePanelOpen ||
    $cookPlusDiscoveryModalOpen;

  $: notice =
    browser && $userPublickey
      ? inboxNotice({
          move: $inboxMove,
          pathname: $page.url.pathname,
          dismissed,
          dockTaken: $dockTaken,
          streamDockVisible: Boolean($streamPlayer.item) && $streamPlayer.surface === 'dock',
          overlayOpen,
          now
        })
      : null;

  $: if (browser) setBottomDockClaim(INBOX_NOTICE_DOCK_OWNER, notice !== null);

  // Only this bar: the full notice stays on Messages.
  function dismiss() {
    dismissed = true;
    dismissInboxNotice($userPublickey, now);
  }

  onDestroy(() => {
    stopChecking();
    if (browser) setBottomDockClaim(INBOX_NOTICE_DOCK_OWNER, false);
  });
</script>

{#if notice}
  <aside class="inbox-notice" aria-label="Inbox notice" data-testid="inbox-notice">
    <div class="notice-text">
      <span class="notice-title">{notice.title}</span>
      <span class="notice-body">{notice.body}</span>
    </div>
    <a class="notice-cta" href="/messages">Open Messages</a>
    <button type="button" class="notice-dismiss" aria-label="Dismiss" on:click={dismiss}>
      <XIcon size={16} />
    </button>
  </aside>
{/if}

<style>
  /* Same place and look as the Cook+ and app bars, which hide while this shows. */
  .inbox-notice {
    position: fixed;
    left: 0;
    right: 0;
    bottom: calc(var(--bottom-nav-height, 56px) + var(--timer-widget-offset, 0px));
    z-index: 39;
    display: flex;
    align-items: center;
    gap: 0.625rem;
    padding: 0.625rem max(0.75rem, env(safe-area-inset-right, 0px)) 0.625rem
      max(1rem, env(safe-area-inset-left, 0px));
    background: var(--color-bg-primary);
    border-top: 1px solid var(--color-input-border);
    box-shadow: 0 -6px 20px rgba(0, 0, 0, 0.08);
  }

  .notice-text {
    flex: 1 1 auto;
    display: flex;
    flex-direction: column;
    gap: 0.125rem;
    min-width: 0;
    line-height: 1.3;
  }
  .notice-title {
    font-weight: 700;
    font-size: 0.9rem;
    color: var(--color-text-primary);
  }
  .notice-body {
    font-size: 0.8rem;
    color: var(--color-text-secondary);
  }

  .notice-cta {
    flex-shrink: 0;
    padding: 0.6rem 1rem;
    border-radius: 9999px;
    background: var(--color-action);
    color: var(--color-on-action);
    font-weight: 700;
    font-size: 0.875rem;
    line-height: 1.2;
    text-decoration: none;
    white-space: nowrap;
  }
  .notice-cta:hover {
    background: var(--color-action-hover);
    color: var(--color-on-action);
  }

  .notice-dismiss {
    flex-shrink: 0;
    width: 36px;
    height: 36px;
    margin-right: -0.25rem;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 9999px;
    color: var(--color-text-secondary);
  }
  .notice-dismiss:hover {
    color: var(--color-text-primary);
    background: var(--color-input-bg);
  }

  .notice-cta:focus-visible,
  .notice-dismiss:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 2px;
  }

  @media print {
    .inbox-notice {
      display: none;
    }
  }

  /* No bottom nav: a compact card centred in the content column. */
  @media (min-width: 1024px) {
    .inbox-notice {
      left: calc(14rem + 5px);
      bottom: calc(1.25rem + env(safe-area-inset-bottom, 0px));
      width: min(34rem, calc(100% - 14rem - 5px - 2rem));
      margin: 0 auto;
      border: 1px solid var(--color-input-border);
      border-radius: 1rem;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.12);
    }
    .notice-dismiss {
      margin-right: 0;
    }
  }
  @media (min-width: 1280px) {
    .inbox-notice {
      left: calc(20rem + 5px);
      width: min(34rem, calc(100% - 20rem - 5px - 2rem));
    }
  }
</style>
