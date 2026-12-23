<script lang="ts">
  /**
   * "Get the app" banner — a slim, dismissible card that sends visitors to
   * the right store for their device.
   *
   * It is drawn only in the browser, after mount: the server never renders
   * it, so server HTML and hydration are the same for every visitor. Which
   * device, which routes and how long a dismissal lasts all live in
   * $lib/appBanner (pure, unit-tested). This component reads the browser,
   * asks those functions and draws the card in the Cook+ promotional bar's
   * language, above the bottom nav.
   *
   * It always gives way: while another bar holds the bottom dock, the
   * stream player is floating, or an overlay is open, it is not drawn.
   * Nothing leaves the device; the only thing stored is the dismissal time.
   */
  import { onDestroy, onMount } from 'svelte';
  import { page } from '$app/stores';
  import { qr } from '@svelte-put/qr/svg';
  import XIcon from 'phosphor-svelte/lib/X';
  import { bottomDockOccupiedByOther, setBottomDockClaim } from '$lib/stores/bottomDock';
  import { streamPlayer } from '$lib/stores/streamPlayer';
  import { postComposerOpen } from '$lib/postComposerStore';
  import { longformEditorOpen } from './reads/articleDraftStore';
  import { walletModalOpen } from '$lib/wallet/walletModalStore';
  import { loginOverlayOpen } from '$lib/stores/loginOverlay';
  import { cheffyOpen } from '$lib/stores/cheffyChat';
  import { mobileSearchOpen } from '$lib/stores/mobileSearch';
  import { mobileNavOpen } from '$lib/stores/mobileNav';
  import { userSidePanelOpen } from '$lib/stores/userSidePanel';
  import { cookPlusDiscoveryModalOpen } from '$lib/stores/cookPlusDiscoveryModal';
  import { DOWNLOADS_URL } from '$lib/appStores';
  import {
    APP_BANNER_COPY,
    APP_BANNER_DOCK_OWNER,
    appBannerOffer,
    detectBannerPlatform,
    dismissAppBanner,
    isAppBannerDismissed,
    shouldDeferToSmartAppBanner,
    shouldShowAppBanner,
    type BannerOffer,
    type BannerPlatform
  } from '$lib/appBanner';

  /** PUBLIC_APP_BANNER_ENABLED, resolved by the root layout. */
  export let enabled = false;

  const otherDockOwner = bottomDockOccupiedByOther(APP_BANNER_DOCK_OWNER);

  // Everything below stays at its server value until onMount, so the first
  // client render matches the (empty) server render.
  let mounted = false;
  let platform: BannerPlatform = 'unknown';
  let offer: BannerOffer = appBannerOffer('unknown');
  let dismissed = false;
  let deferToSmartAppBanner = false;

  function localStore(): Storage | null {
    try {
      return window.localStorage;
    } catch {
      return null;
    }
  }

  onMount(() => {
    const device = {
      userAgent: navigator.userAgent,
      maxTouchPoints: navigator.maxTouchPoints
    };
    platform = detectBannerPlatform(device);
    offer = appBannerOffer(platform);
    dismissed = isAppBannerDismissed(localStore(), Date.now());
    deferToSmartAppBanner = shouldDeferToSmartAppBanner(
      device,
      Boolean(document.querySelector('meta[name="apple-itunes-app"]'))
    );
    mounted = true;
  });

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

  $: visible =
    mounted &&
    shouldShowAppBanner({
      enabled,
      pathname: $page.url.pathname,
      dismissed,
      deferToSmartAppBanner,
      otherDockOwner: $otherDockOwner,
      // The player floats in a corner whenever it is not on its own page.
      streamDockVisible: Boolean($streamPlayer.item) && $streamPlayer.surface === 'dock',
      overlayOpen
    });

  // Hides the floating create and scroll-to-top buttons while the card is up.
  $: if (mounted) setBottomDockClaim(APP_BANNER_DOCK_OWNER, visible);

  function dismiss() {
    // Hidden for this visit even when the browser refuses to store it.
    dismissed = true;
    dismissAppBanner(localStore(), Date.now());
  }

  onDestroy(() => {
    if (mounted) setBottomDockClaim(APP_BANNER_DOCK_OWNER, false);
  });
</script>

{#if visible}
  <aside
    class="app-banner"
    class:has-qr={offer.showQr}
    class:has-secondary={Boolean(offer.primary && offer.secondary)}
    aria-label="Get the Zap Cooking app"
    data-testid="app-banner"
    data-platform={platform}
  >
    {#if offer.showQr}
      <div class="banner-qr" data-testid="app-banner-qr">
        <svg
          use:qr={{
            data: DOWNLOADS_URL,
            // Explicit dark modules: the default is currentColor, which
            // washes out on the white tile in dark mode.
            moduleFill: '#000000',
            anchorOuterFill: '#000000',
            anchorInnerFill: '#000000'
          }}
          width="72"
          height="72"
          role="img"
          aria-label="QR code for zap.cooking/downloads"
        />
      </div>
    {/if}
    <p class="banner-text">
      {APP_BANNER_COPY}
      {#if offer.showQr}
        <span class="banner-hint">Scan with your phone.</span>
      {/if}
    </p>
    {#if offer.primary}
      <a
        class="banner-cta"
        href={offer.primary.href}
        target={offer.primary.external ? '_blank' : undefined}
        rel={offer.primary.external ? 'noopener' : undefined}
        data-testid="app-banner-cta"
      >
        {offer.primary.label}
      </a>
    {/if}
    {#if offer.secondary}
      <a
        class="banner-link"
        href={offer.secondary.href}
        target={offer.secondary.external ? '_blank' : undefined}
        rel={offer.secondary.external ? 'noopener' : undefined}
        data-testid="app-banner-secondary"
      >
        {offer.secondary.label}
      </a>
    {/if}
    <button
      type="button"
      class="banner-dismiss"
      aria-label="Dismiss app banner"
      data-testid="app-banner-dismiss"
      on:click={dismiss}
    >
      <XIcon size={16} />
    </button>
  </aside>
{/if}

<style>
  /* Same offsets, surface and rise as the Cook+ promotional bar, so the
     bars that share this spot read as one control. Fixed, so showing it
     moves nothing on the page. */
  .app-banner {
    position: fixed;
    left: 0;
    right: 0;
    bottom: calc(var(--bottom-nav-height, 56px) + var(--timer-widget-offset, 0px));
    z-index: 39;
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto auto;
    grid-template-areas: 'text cta dismiss';
    align-items: center;
    column-gap: 0.625rem;
    row-gap: 0.25rem;
    padding: 0.625rem max(0.75rem, env(safe-area-inset-right, 0px)) 0.625rem
      max(1rem, env(safe-area-inset-left, 0px));
    background: color-mix(in srgb, var(--color-bg-primary) 92%, transparent);
    backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
    border-top: 1px solid var(--color-input-border);
    box-shadow: 0 -6px 20px rgba(0, 0, 0, 0.08);
    animation: app-banner-rise 0.2s ease-out;
  }

  /* Android: the Zapstore link sits on its own line under the copy. */
  .app-banner.has-secondary {
    grid-template-areas:
      'text cta dismiss'
      'link link link';
  }

  /* Desktop browsers: QR code, copy with the downloads link under it. */
  .app-banner.has-qr {
    grid-template-columns: auto minmax(0, 1fr) auto;
    grid-template-areas:
      'qr text dismiss'
      'qr link dismiss';
    align-items: start;
  }

  @keyframes app-banner-rise {
    from {
      transform: translateY(100%);
      opacity: 0;
    }
    to {
      transform: translateY(0);
      opacity: 1;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .app-banner {
      animation: none;
    }
  }

  @media print {
    .app-banner {
      display: none;
    }
  }

  .banner-qr {
    grid-area: qr;
    display: flex;
    padding: 4px;
    border-radius: 6px;
    background: #ffffff;
  }

  .banner-text {
    grid-area: text;
    margin: 0;
    min-width: 0;
    font-size: 0.875rem;
    font-weight: 600;
    line-height: 1.3;
    color: var(--color-text-primary);
  }

  .has-qr .banner-text {
    align-self: end;
  }

  .banner-hint {
    display: block;
    font-weight: 400;
    font-size: 0.8rem;
    color: var(--color-text-secondary);
  }

  .banner-cta {
    grid-area: cta;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0.6rem 1.1rem;
    border-radius: 9999px;
    background: var(--color-action);
    color: var(--color-on-action);
    font-weight: 700;
    font-size: 0.9rem;
    line-height: 1.2;
    text-decoration: none;
    white-space: nowrap;
    transition: background-color 0.15s ease;
  }
  .banner-cta:hover {
    background: var(--color-action-hover);
    color: var(--color-on-action);
  }

  .banner-link {
    grid-area: link;
    justify-self: start;
    font-size: 0.8rem;
    font-weight: 600;
    color: var(--color-text-secondary);
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  .banner-link:hover {
    color: var(--color-text-primary);
  }

  .has-qr .banner-link {
    align-self: start;
  }

  .banner-dismiss {
    grid-area: dismiss;
    width: 36px;
    height: 36px;
    margin-right: -0.25rem;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 9999px;
    border: none;
    background: transparent;
    color: var(--color-text-secondary);
    cursor: pointer;
  }
  .banner-dismiss:hover {
    color: var(--color-text-primary);
    background: var(--color-input-bg);
  }

  .banner-cta:focus-visible,
  .banner-link:focus-visible,
  .banner-dismiss:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 2px;
  }

  /* Wide screens have no bottom nav, so a full-width bar would read as a
     page banner. Shrink to a compact card centred in the content column
     (the offsets match the root layout's sidebar margins). */
  @media (min-width: 1024px) {
    .app-banner {
      left: calc(14rem + 5px);
      right: 0;
      bottom: calc(1.25rem + env(safe-area-inset-bottom, 0px));
      width: min(30rem, calc(100% - 14rem - 5px - 2rem));
      margin: 0 auto;
      padding: 0.625rem 0.625rem 0.625rem 1rem;
      border: 1px solid var(--color-input-border);
      border-radius: 1rem;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.12);
    }
    /* Room for the copy on one line beside the QR code. */
    .app-banner.has-qr {
      width: min(34rem, calc(100% - 14rem - 5px - 2rem));
      padding-left: 0.625rem;
    }
    .banner-dismiss {
      margin-right: 0;
    }
  }

  @media (min-width: 1280px) {
    .app-banner {
      left: calc(20rem + 5px);
      width: min(30rem, calc(100% - 20rem - 5px - 2rem));
    }
    .app-banner.has-qr {
      width: min(34rem, calc(100% - 20rem - 5px - 2rem));
    }
  }
</style>
