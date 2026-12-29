<script lang="ts">
  import Modal from '../Modal.svelte';
  import WalletPanel from './WalletPanel.svelte';
  import {
    walletModalOpen,
    walletModalElevated,
    walletModalSuspended,
    closeWallet
  } from '$lib/wallet/walletModalStore';
  import { payer } from '$lib/wallet/payer';
  import { afterNavigate } from '$app/navigation';
  import { get } from 'svelte/store';

  // A wallet outside the app has less to show (no list of payments, no Send or Receive).
  $: externalWallet = $payer === 'webln' || $payer === 'bitcoin-connect';

  // On mobile the wallet is framed by the nav strips rather than a
  // full-screen sheet, so tapping another nav destination is the natural
  // way to leave it — close the modal whenever a navigation completes.
  afterNavigate(() => {
    if (get(walletModalOpen)) closeWallet();
  });
</script>

<Modal
  bind:open={$walletModalOpen}
  cleanup={closeWallet}
  compact
  noHeader
  suspended={$walletModalSuspended}
>
  <div
    class="wallet-modal-body"
    class:wallet-modal-body--external={externalWallet}
    class:wallet-modal-body--elevated={$walletModalElevated}
  >
    {#if $walletModalOpen}
      <WalletPanel />
    {/if}
  </div>
</Modal>

<style>
  .wallet-modal-body {
    /* The body itself doesn't scroll — it just provides a flex column
       for WalletPanel which has its own static balance header and an
       inner .wallet-scroll that handles the bouncy scroll. */
    position: relative;
    flex: 1 1 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    --wallet-bg: var(--color-bg-secondary);
    background-color: var(--wallet-bg);
    /* No vertical padding on the flex container: flex column + body
       padding + a flex:1 overflow-auto child cause the child to
       extend through the padding region, painting the body's
       bg-secondary over the top and bottom of the scrollable content.
       The vertical visual buffer lives inside the inner .wallet-scroll
       instead. */
    padding-top: 0;
    padding-bottom: 0;
  }
  /* Neutralise the panel's original full-width container styling. */
  .wallet-modal-body :global(.max-w-2xl) {
    max-width: 100%;
  }
  .wallet-modal-body :global(.py-8) {
    padding-top: 0;
    padding-bottom: 0;
  }
  /* Strip user-agent button defaults for any inline-styled button that
     doesn't carry an explicit Tailwind background utility. */
  :global(:where(.wallet-modal-body button:not([class*='bg-']))) {
    background-color: transparent;
  }
  /* Toast notifications spawned by WalletPanel match the wallet
     modal's width at each breakpoint so they read as part of the
     same surface rather than as a viewport-wide banner. */
  :global(.wallet-toast) {
    max-width: 480px !important;
  }
  @media (min-width: 1024px) {
    :global(.wallet-toast) {
      max-width: 720px !important;
    }
  }
  /* Pin the wallet modal to a fixed size, kill the dialog's padding so
     the body can sit flush with the dialog's edges, and disable the
     dialog's own scrolling — the body handles scroll instead. */
  :global(dialog:has(.wallet-modal-body)) {
    width: 480px !important;
    max-width: calc(100% - 2rem) !important;
    height: 560px !important;
    max-height: calc(100vh - 6rem) !important;
    min-height: 0 !important;
    overflow: hidden !important;
    padding: 0 !important;
  }
  /* With noHeader=true on Modal, the dialog's inner wrapper hosts just
     the wallet-modal-body. Strip its padding so content fills the
     dialog edge-to-edge; the floating close button overlays absolute. */
  :global(dialog:has(.wallet-modal-body) > div) {
    padding: 0 !important;
    gap: 0 !important;
  }
  @media (min-width: 1024px) {
    :global(dialog:has(.wallet-modal-body)) {
      width: 720px !important;
      height: 780px !important;
      max-height: min(840px, 86vh) !important;
    }
  }
  /* External-wallet mode (WebLN, Bitcoin Connect): no list of payments, so less height. */
  @media (min-width: 1024px) {
    :global(dialog:has(.wallet-modal-body--external)) {
      height: 520px !important;
      max-height: 86vh !important;
    }
  }
  /* Body fills the now-padding-free wrapper edge-to-edge. No negative
     margins needed since the wrapper has zero padding. */

  /* =========================================================
     Mobile + tablet (< lg / 1024px): inset panel framed by nav
     =========================================================
     This matches the bottom nav's `lg:hidden` visibility — wherever the
     mobile header + bottom nav are shown, the wallet is an inset panel
     between them rather than the desktop centered modal. Override all the
     desktop rules above only below lg. */
  @media (max-width: 1023.98px) {
    /* Drop the whole overlay (backdrop + dialog) below the nav strips so
       the header (z-30) and bottom nav (z-40) paint crisply on top and
       stay tappable, framing the wallet. The backdrop's dim/blur is fully
       hidden behind the opaque panel in the middle region anyway.
       NB: :has() can't be nested, so we match the backdrop by its
       child dialog containing a descendant .wallet-modal-body. */
    :global(div:has(> dialog .wallet-modal-body)) {
      z-index: 20 !important;
    }

    /* Inset panel — instead of a full-screen sheet, the wallet fills only
       the region between the fixed header (--header-h) and the bottom nav
       (--bottom-nav-height), so both nav strips frame it. Modal.svelte's
       dialog has Tailwind classes `top-1/2 left-1/2 -translate-x-1/2
       -translate-y-1/2`; Tailwind composes its transform via CSS custom
       properties, so to neutralise the centering we zero the
       --tw-translate-* vars AND set an explicit transform. */
    :global(dialog:has(.wallet-modal-body)) {
      width: 100dvw !important;
      max-width: 100dvw !important;
      top: var(--header-h) !important;
      bottom: auto !important;
      height: calc(100dvh - var(--header-h) - var(--bottom-nav-height, 0px)) !important;
      max-height: calc(100dvh - var(--header-h) - var(--bottom-nav-height, 0px)) !important;
      min-height: 0 !important;
      left: 0 !important;
      right: auto !important;
      --tw-translate-x: 0px !important;
      --tw-translate-y: 0px !important;
      transform: translate(0px, 0px) !important;
      border-radius: 0 !important;
      margin: 0 !important;
      /* Darker panel on mobile — match the page background (bg-primary)
         so cards pop against it. Overrides Modal's inline bg-secondary. */
      background-color: var(--color-bg-primary) !important;
    }

    /* The shorter window fills the same region on mobile. */
    :global(dialog:has(.wallet-modal-body--external)) {
      top: var(--header-h) !important;
      bottom: auto !important;
      height: calc(100dvh - var(--header-h) - var(--bottom-nav-height, 0px)) !important;
      max-height: calc(100dvh - var(--header-h) - var(--bottom-nav-height, 0px)) !important;
    }

    /* Opened from the zap sheet, which may sit inside another dialog
       (z-index 10000, e.g. SharePackModal): stack above it rather than at
       z-index 20, where the picker would be hidden. */
    :global(div:has(> dialog .wallet-modal-body--elevated)) {
      z-index: 10001 !important;
    }

    /* Content fills the inset panel edge-to-edge. Darker bg-primary
       matches the page background behind the nav strips. */
    .wallet-modal-body {
      padding-top: 0;
      padding-bottom: 0;
      --wallet-bg: var(--color-bg-primary);
    }

    /* Toasts flip to the bottom on mobile so they don't cover the
       balance / header area, and respect the actual viewport width
       and the iOS home indicator inset. */
    :global(.wallet-toast) {
      top: auto !important;
      bottom: max(1rem, env(safe-area-inset-bottom)) !important;
      max-width: calc(100vw - 2rem) !important;
    }
  }
</style>
