<script context="module" lang="ts">
  // Portal action to move element to target
  export function portal(node: HTMLElement, target: HTMLElement) {
    target.appendChild(node);

    return {
      destroy() {
        if (node.parentNode === target) {
          target.removeChild(node);
        }
      }
    };
  }
</script>

<script lang="ts">
  import { blur, scale } from 'svelte/transition';
  import CloseIcon from 'phosphor-svelte/lib/XCircle';
  import { onMount, onDestroy, tick } from 'svelte';
  import DialogScrollbar from './DialogScrollbar.svelte';

  export let open = false;
  export let locked = false;
  export let cleanup: (() => void) | null = null;
  export let noHeader = false;
  export let allowOverflow = false;
  export let compact = false;
  export let wide = false;
  export let maxWidth: string | null = null;
  export let autoHeight = false;
  export let fullScreenMobile = false;
  // Pin the close button 8px from the dialog's top-right corner
  // (wallet-modal margins) instead of inlining it in the header row —
  // for small dialogs where a 44px row button crowds the corner.
  export let floatingClose = false;
  // While true the dialog stays open but stops handling Escape and Tab.
  // For a parent that stacks a second overlay (a lightbox portaled to
  // body) on top of this one: without this, Tab is pulled back into the
  // dialog and Escape closes both layers at once.
  export let suspended = false;
  // Whether a click on the background closes the dialog. False where someone
  // writes: one stray click must not take what they're writing off the screen.
  // The close button and Escape still close it.
  export let dismissOnBackdrop = true;
  /** Wider than a phone, a dialog with more in it than fits runs to the window's
   *  bottom edge instead of stopping short of it. */
  export let reachBottom = false;
  /** Wider than a phone: a wider dialog on the theme's own background, with
   *  nothing of the page showing through. Can change while the dialog is open.
   *  The `bar` slot, if filled, is then a bar along the top of the window. */
  export let expanded = false;

  // Portal target - render at document body level. Initialized
  // synchronously when document is available so the dialog can mount
  // on the same tick the parent flips `open` to true; otherwise the
  // initial-focus pass below would race the dialog's bind:this.
  let portalTarget: HTMLElement | null = typeof document !== 'undefined' ? document.body : null;

  // Svelte transitions ignore the OS reduced-motion setting on their own.
  // Read it once at init: a zero duration keeps the enter/exit lifecycle
  // (and the focus handling that hangs off it) identical, just instant.
  const reduceMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const transitionMs = reduceMotion ? 0 : 250;
  let dialogEl: HTMLDialogElement | null = null;
  let barEl: HTMLElement | null = null;
  let previousActiveElement: HTMLElement | null = null;
  let lastOpen = false;
  let pendingInitialFocus = false;

  onMount(() => {
    // Re-set in case the component was script-initialized before
    // document was ready (e.g., SSR rehydrate). No-op when already set.
    if (!portalTarget && typeof document !== 'undefined') {
      portalTarget = document.body;
    }
  });

  // Find focusable descendants of the dialog. Disabled and explicitly
  // aria-hidden="true" elements are excluded; visibility is checked via
  // getClientRects() so we don't drop position:fixed children
  // (offsetParent is null for those). Order matches DOM order.
  function getFocusable(within: HTMLElement | null = dialogEl): HTMLElement[] {
    if (!within) return [];
    const selector =
      'a[href], area[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    return Array.from(within.querySelectorAll<HTMLElement>(selector)).filter((el) => {
      if (el.getAttribute('aria-hidden') === 'true') return false;
      return el.getClientRects().length > 0 || el === document.activeElement;
    });
  }

  function handleKeydown(e: KeyboardEvent) {
    if (!open || suspended) return;
    if (e.key === 'Escape') {
      // Something inside the dialog took this Escape (a dropdown or picker
      // closing itself): it closes that, not the whole dialog.
      if (e.defaultPrevented) return;
      close();
      return;
    }
    if (e.key === 'Tab') {
      const focusable = [...getFocusable(barEl), ...getFocusable()];
      if (focusable.length === 0) {
        // Nothing focusable inside — keep focus on the dialog itself.
        e.preventDefault();
        dialogEl?.focus();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement as HTMLElement | null;
      const inside = !!dialogEl?.contains(active) || !!barEl?.contains(active);
      if (e.shiftKey && (active === first || !inside)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !inside)) {
        e.preventDefault();
        first.focus();
      }
    }
  }

  // Open/close lifecycle: manage focus capture+restore + keydown listener.
  // Actual initial focus runs in the second reactive block below, gated
  // on dialogEl being bound — bind:this fires after the {#if} renders
  // the dialog, which can trail this block by a tick on first open.
  $: if (typeof window !== 'undefined' && open !== lastOpen) {
    lastOpen = open;
    if (open) {
      previousActiveElement = (document.activeElement as HTMLElement) || null;
      window.addEventListener('keydown', handleKeydown);
      pendingInitialFocus = true;
    } else {
      window.removeEventListener('keydown', handleKeydown);
      pendingInitialFocus = false;
      // Return focus to whatever opened the modal.
      if (previousActiveElement && typeof previousActiveElement.focus === 'function') {
        previousActiveElement.focus();
      }
      previousActiveElement = null;
    }
  }

  // Run the initial focus pass once the dialog is actually in the DOM.
  // This handles the case where `open` is already true on mount AND
  // the case where `open` flips true after the dialog has long been
  // bound — the pendingInitialFocus flag carries the intent across
  // the gap.
  $: if (pendingInitialFocus && dialogEl) {
    pendingInitialFocus = false;
    tick().then(() => {
      const focusable = getFocusable();
      if (focusable.length > 0) {
        focusable[0].focus();
      } else {
        dialogEl?.focus();
      }
    });
  }

  onDestroy(() => {
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', handleKeydown);
    }
  });

  // A click on the background is one pressed and let go there. Selecting text
  // and letting go past the dialog's edge also ends as a click on it.
  let backdropPress = false;
  const onBackdrop = (e: Event) => e.target === e.currentTarget;
  function handleBackdropClick(e: MouseEvent) {
    const pressed = backdropPress;
    backdropPress = false;
    if (dismissOnBackdrop && pressed && onBackdrop(e)) close();
  }

  // if some variables need to be erased when it's closed, we can do that here.
  function close() {
    if (locked) return;
    if (cleanup !== null) cleanup();
    open = false;
  }
</script>

{#if open && portalTarget}
  <!-- Portal to body - render modal at document level -->
  <div use:portal={portalTarget}>
    <div
      on:pointerdown={(e) => (backdropPress = onBackdrop(e))}
      on:pointerup={(e) => (backdropPress = backdropPress && onBackdrop(e))}
      on:click={handleBackdropClick}
      role="presentation"
      transition:blur={{ duration: transitionMs }}
      class="fixed top-0 left-0 z-[10000] w-full h-full backdrop-brightness-50 backdrop-blur"
      class:modal-backdrop-solid={expanded}
    >
      {#if expanded && $$slots.bar}
        <div bind:this={barEl} id="dialog-bar" class="dialog-bar">
          <slot name="bar" />
        </div>
      {/if}
      <dialog
        bind:this={dialogEl}
        tabindex="-1"
        transition:scale={{ duration: transitionMs }}
        aria-labelledby="title"
        aria-modal="true"
        aria-owns={expanded && $$slots.bar ? 'dialog-bar' : undefined}
        class={`absolute m-0 px-4 md:px-8 pt-6 pb-8 flex flex-col md:top-1/2 md:left-1/2 md:-translate-x-1/2 md:-translate-y-1/2 md:rounded-3xl md:w-[calc(100vw-4em)] md:min-h-0 md:max-h-[90dvh] ${fullScreenMobile ? 'fullscreen-dialog-mobile' : 'top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 rounded-3xl w-[calc(100%-2rem)] min-h-[50vh] max-h-[85dvh]'}`}
        class:modal-auto-height={autoHeight}
        class:dialog-reach-bottom={reachBottom}
        class:dialog-expanded={expanded}
        class:dialog-under-bar={expanded && $$slots.bar}
        class:max-w-xl={!wide && !maxWidth}
        class:max-w-2xl={wide && !maxWidth}
        class:compact-padding={compact}
        class:overflow-y-auto={!allowOverflow}
        class:overflow-visible={allowOverflow}
        style="background-color: var(--color-bg-secondary); color: var(--color-text-primary); {maxWidth ? `max-width: ${maxWidth};` : ''}"
        open
      >
        {#if reachBottom && dialogEl}
          <DialogScrollbar dialog={dialogEl} />
        {/if}
        <div class="flex flex-col flex-1 {compact ? 'gap-2' : 'gap-6'}">
          {#if !noHeader}
            <div class="flex justify-between">
              <h2
                class="self-center text-lg font-semibold"
                style="color: var(--color-text-primary)"
              >
                <slot id="title" name="title" />
              </h2>
              {#if !floatingClose}
                <button
                  class="self-center cursor-pointer flex items-center justify-center min-w-[44px] min-h-[44px] -mr-2"
                  style="color: var(--color-text-primary)"
                  aria-label="Close"
                  on:click={close}
                >
                  <CloseIcon size={24} />
                </button>
              {/if}
            </div>
          {/if}
          {#if floatingClose}
            <!-- Wallet-style floating close: pinned 8px from the dialog's
                 top-right corner, above content. -->
            <button
              class="floating-close cursor-pointer flex items-center justify-center w-11 h-11"
              style="color: var(--color-text-primary)"
              aria-label="Close"
              on:click={close}
            >
              <CloseIcon size={24} />
            </button>
          {/if}
          <slot />
        </div>
      </dialog>
    </div>
  </div>
  <style>
    html {
      overflow: hidden;
      touch-action: none;
    }
    .modal-auto-height {
      min-height: 0 !important;
    }
    .compact-padding {
      padding: 1rem 1rem 1.25rem;
    }
    @media (min-width: 768px) {
      .compact-padding {
        padding-left: 1.5rem;
        padding-right: 1.5rem;
      }
    }
    /* Floating close (floatingClose) — wallet-modal margins: pinned
       8px from the dialog's top-right corner, transparent with a
       subtle hover tint so it can hover over content. The dialog is
       the positioned ancestor. */
    .floating-close {
      position: absolute;
      top: 0.5rem;
      right: 0.5rem;
      z-index: 100;
      background-color: transparent;
      border: none;
      border-radius: 9999px;
      transition: background-color 0.15s ease-out;
    }
    .floating-close:hover {
      background-color: rgba(255, 255, 255, 0.06);
    }
  </style>
{/if}

<!-- Top-level style block — unlike the one above (nested inside the {#if},
     which Svelte only renders as a literal DOM <style> tag rather than
     compiling, so its :global() rules never apply), this one is a real
     root-level style block and gets compiled/scoped normally. -->
<style>
  .dialog-bar {
    display: none;
  }
  @media (min-width: 768px) {
    .dialog-bar {
      position: absolute;
      inset: 0 0 auto;
      box-sizing: border-box;
      height: var(--dialog-bar-h);
      padding: env(safe-area-inset-top, 0px) max(0.75rem, env(safe-area-inset-right, 0px)) 0
        max(0.75rem, env(safe-area-inset-left, 0px));
      display: flex;
      align-items: center;
      background-color: var(--color-bg-secondary);
      border-bottom: 1px solid var(--color-input-border);
    }
    /* Centered up to 90% of the window; from there its top stays at 5% and it
       grows down to the bottom edge. */
    :global(.dialog-reach-bottom) {
      max-height: 95dvh;
      translate: -50% max(-45dvh, -50%);
      scrollbar-width: none; /* DialogScrollbar */
    }
    :global(.dialog-reach-bottom::-webkit-scrollbar) {
      display: none;
    }
    :global(.dialog-reach-bottom.reaches-bottom) {
      border-bottom-left-radius: 0;
      border-bottom-right-radius: 0;
    }
    :global(.modal-backdrop-solid) {
      --dialog-bar-h: calc(3rem + env(safe-area-inset-top, 0px));
      background-color: var(--color-bg-primary);
      /* The theme's pattern, as on the page's own canvas (themes/surfaces.css). */
      background-image: var(--mood-texture);
      background-size: var(--mood-texture-size);
      background-position: var(--mood-texture-position);
      -webkit-backdrop-filter: none;
      backdrop-filter: none;
    }
    :global(dialog.dialog-expanded) {
      max-width: 60rem;
    }
    /* The same in the room below the bar: centered, then from 1.5rem under it
       down to the bottom edge. */
    :global(dialog.dialog-under-bar) {
      top: calc(50% + var(--dialog-bar-h) / 2);
      max-height: calc(100dvh - var(--dialog-bar-h) - 1.5rem);
      translate: -50% max(calc(var(--dialog-bar-h) / 2 + 1.5rem - 50dvh), -50%);
    }
    /* The plain themes draw no edge on a card, and in light their two surfaces are
       nearly the same color. The others have a surface shadow of their own. */
    :global(html:is([data-explore-theme='original'], [data-explore-theme='cast-iron']) dialog.dialog-expanded) {
      outline: 1px solid var(--color-input-border);
    }
    /* Theirs is sized for a card in a page. On the pattern this one lies over,
       a deeper one lifts it clear. */
    :global(html[data-explore-theme]:not([data-explore-theme='original'], [data-explore-theme='cast-iron']) dialog.dialog-expanded) {
      box-shadow:
        var(--mood-surface-shadow),
        0 6px 20px rgba(0, 0, 0, 0.16),
        0 24px 72px rgba(0, 0, 0, 0.32);
    }
    :global(html.dark[data-explore-theme]:not([data-explore-theme='original'], [data-explore-theme='cast-iron']) dialog.dialog-expanded) {
      box-shadow:
        var(--mood-surface-shadow),
        0 6px 24px rgba(0, 0, 0, 0.45),
        0 24px 80px 8px rgba(0, 0, 0, 0.65);
    }
  }
  @media (max-width: 767.98px) {
    :global(.fullscreen-dialog-mobile) {
      top: 0;
      left: 0;
      transform: none;
      width: 100%;
      height: 100dvh;
      max-height: 100dvh;
      min-height: 100dvh;
      border-radius: 0;
      padding-top: max(1.5rem, env(safe-area-inset-top));
      padding-bottom: max(2rem, env(safe-area-inset-bottom));
      padding-left: max(1rem, env(safe-area-inset-left));
      padding-right: max(1rem, env(safe-area-inset-right));
    }
  }
</style>
