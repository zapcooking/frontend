<script lang="ts">
  /**
   * "Your Cook+ ends on …" with a Renew button, for members who pay by
   * Lightning. When it shows and what it says are in $lib/membership/renewNotice.
   *
   * It doesn't look at PUBLIC_MEMBERSHIP_ENABLED: that switch is for offers to
   * people who haven't joined, and it is off on the live site.
   */
  import { onDestroy, onMount } from 'svelte';
  import { browser } from '$app/environment';
  import { page } from '$app/stores';
  import XIcon from 'phosphor-svelte/lib/X';
  import { userPublickey } from '$lib/nostr';
  import { membershipStatusMap, queueMembershipLookup } from '$lib/stores/membershipStatus';
  import { bottomDockOccupiedByOther, setBottomDockClaim } from '$lib/stores/bottomDock';
  import { streamPlayer } from '$lib/stores/streamPlayer';
  import { postComposerOpen } from '$lib/postComposerStore';
  import { longformEditorOpen } from '../reads/articleDraftStore';
  import { walletModalOpen } from '$lib/wallet/walletModalStore';
  import { loginOverlayOpen } from '$lib/stores/loginOverlay';
  import { cheffyOpen } from '$lib/stores/cheffyChat';
  import { mobileSearchOpen } from '$lib/stores/mobileSearch';
  import { mobileNavOpen } from '$lib/stores/mobileNav';
  import { userSidePanelOpen } from '$lib/stores/userSidePanel';
  import { cookPlusDiscoveryModalOpen } from '$lib/stores/cookPlusDiscoveryModal';
  import {
    BARS_BELOW_RENEW,
    RENEW_NOTICE_DOCK_OWNER,
    closeNotice,
    isRenewNoticeRoute,
    nearTheEnd,
    readTerm,
    renewNotice,
    termChanges,
    type LightningTerm
  } from '$lib/membership/renewNotice';

  const CLOCK_MS = 10 * 60_000;
  const dockTaken = bottomDockOccupiedByOther(RENEW_NOTICE_DOCK_OWNER, BARS_BELOW_RENEW);

  let now = Date.now();
  // A page can stay open past the end date.
  onMount(() => {
    const timer = setInterval(() => (now = Date.now()), CLOCK_MS);
    return () => clearInterval(timer);
  });

  $: pubkey = ($userPublickey || '').toLowerCase();

  let term: LightningTerm | null = null;
  $: if (browser) term = readFor(pubkey, $termChanges);

  function readFor(member: string, _changes: number) {
    return member ? readTerm(member) : null;
  }

  // Answers are kept for a while, so this rarely asks the server.
  $: if (browser && nearTheEnd(term, now)) queueMembershipLookup(pubkey);

  $: overlayOpen =
    $postComposerOpen ||
    $longformEditorOpen ||
    $walletModalOpen ||
    $loginOverlayOpen ||
    $cheffyOpen ||
    $mobileSearchOpen ||
    $mobileNavOpen ||
    $userSidePanelOpen ||
    $cookPlusDiscoveryModalOpen;

  // The stream player floats in a corner whenever it isn't on its own page.
  $: streamDockVisible = Boolean($streamPlayer.item) && $streamPlayer.surface === 'dock';

  $: notice =
    isRenewNoticeRoute($page.url.pathname) && !$dockTaken && !overlayOpen && !streamDockVisible
      ? renewNotice(term, $membershipStatusMap[pubkey], now)
      : null;

  $: if (browser) setBottomDockClaim(RENEW_NOTICE_DOCK_OWNER, notice !== null);

  onDestroy(() => {
    if (browser) setBottomDockClaim(RENEW_NOTICE_DOCK_OWNER, false);
  });
</script>

{#if notice}
  {@const { phase, end } = notice}
  <aside class="renew-notice" aria-label="Cook+ membership" data-testid="renew-notice">
    <p class="notice-text">{notice.text}</p>
    <a class="notice-cta" href={notice.href}>Renew</a>
    <button
      type="button"
      class="notice-dismiss"
      aria-label="Close"
      on:click={() => closeNotice(pubkey, phase, end)}
    >
      <XIcon size={16} />
    </button>
  </aside>
{/if}

<style>
  /* Same place and look as the inbox notice, which this one waits for. */
  .renew-notice {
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
    margin: 0;
    min-width: 0;
    font-size: 0.9rem;
    line-height: 1.35;
    color: var(--color-text-primary);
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
    .renew-notice {
      display: none;
    }
  }

  /* No bottom nav: a compact card centred in the content column. */
  @media (min-width: 1024px) {
    .renew-notice {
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
    .renew-notice {
      left: calc(20rem + 5px);
      width: min(34rem, calc(100% - 20rem - 5px - 2rem));
    }
  }
</style>
