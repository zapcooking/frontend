<script lang="ts">
  import { onMount, createEventDispatcher } from 'svelte';
  import { viewportPanel } from '$lib/actions/viewportPanel';
  import { goto } from '$app/navigation';
  import CookingPotIcon from 'phosphor-svelte/lib/CookingPot';
  import LeafIcon from 'phosphor-svelte/lib/Leaf';
  import CheffyIcon from './icons/CheffyIcon.svelte';
  import { openCheffy } from '$lib/stores/cheffyChat';

  export let open: boolean = false;
  /** Which way the menu opens: 'right' in the header strip, 'left' in the
      sidebar's user bar (drops down into the viewport). */
  export let panelAlign: 'right' | 'left' = 'right';

  const dispatch = createEventDispatcher();
  let panelEl: HTMLDivElement;

  const items = [
    {
      href: '/souschef',
      label: 'Sous Chef',
      blurb: 'Turn a link, text, or photo into a recipe',
      Icon: CookingPotIcon,
      accent: 'var(--color-primary)'
    },
    {
      // Opens the floating Cheffy messenger in place (A2 relocation of
      // the retired floating launcher) rather than navigating to the
      // full /cheffy page — hence the "Ask" label, which doesn't
      // overpromise a full-page destination.
      action: openCheffy,
      label: 'Ask Cheffy',
      blurb: 'Ask anything while you cook',
      Icon: CheffyIcon,
      // Follow the selected site's readable accent color.
      accent: 'var(--color-primary)'
    },
    {
      href: '/nourish',
      label: 'Nourish',
      blurb: "See what's actually in a meal",
      Icon: LeafIcon,
      accent: 'var(--color-nourish)'
    }
  ];

  function close() {
    dispatch('close');
  }

  // Items either navigate (href) or run an in-place action (e.g.
  // openCheffy opens the floating messenger). The menu closes first
  // either way.
  function activate(item: { href?: string; action?: () => void }) {
    close();
    if (item.action) item.action();
    else if (item.href) goto(item.href);
  }

  function onDocClick(e: MouseEvent) {
    if (!open || !panelEl) return;
    if (!panelEl.contains(e.target as Node)) close();
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === 'Escape') close();
  }

  onMount(() => {
    // Use `click` rather than `mousedown` so the opener's own click
    // handler runs first. Otherwise mousedown closes the menu, then
    // the opener's click immediately re-toggles it back open — and
    // tapping the icon while the menu is open feels broken.
    document.addEventListener('click', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('click', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  });
</script>

{#if open}
  <div
    bind:this={panelEl}
    class="intelligence-menu"
    class:intelligence-menu-left={panelAlign === 'left'}
    use:viewportPanel={{ enabled: panelAlign === 'left' }}
    role="menu"
    aria-label="Kitchen help"
  >
    <div class="header-row">
      <span class="eyebrow">Kitchen help</span>
    </div>
    {#each items as item}
      <button type="button" class="item" role="menuitem" on:click={() => activate(item)}>
        <span class="icon" style:color={item.accent}>
          {#if item.Icon === CheffyIcon}
            <!-- Cheffy renders as the full colored character (no
                 monochrome `weight`), one of his branded touches in
                 the menu. -->
            <CheffyIcon size={18} expression="happy" />
          {:else}
            <svelte:component this={item.Icon} size={16} weight="fill" />
          {/if}
        </span>
        <span class="text">
          <span class="label">{item.label}</span>
          <span class="blurb">{item.blurb}</span>
        </span>
      </button>
    {/each}
  </div>
{/if}

<style>
  /* Left placement (sidebar user bar): the viewportPanel action fixes
       the position; this marker class only carries the max-width cap. */
  .intelligence-menu-left {
    max-width: calc(100vw - 24px);
  }

  .intelligence-menu {
    position: absolute;
    top: calc(100% + 8px);
    right: 0;
    min-width: 232px;
    padding: 6px;
    border-radius: 14px;
    background-color: var(--color-bg-secondary);
    border: 1px solid var(--color-input-border, var(--color-accent-gray));
    box-shadow:
      0 1px 0 rgba(255, 255, 255, 0.04) inset,
      0 8px 24px rgba(0, 0, 0, 0.35),
      0 2px 6px rgba(0, 0, 0, 0.25);
    backdrop-filter: blur(12px);
    z-index: 60;
    animation: menu-in 140ms ease-out;
  }

  :global(.dark) .intelligence-menu {
    background-color: color-mix(in srgb, var(--color-bg-secondary) 92%, transparent);
  }

  .header-row {
    padding: 8px 10px 4px;
  }

  .eyebrow {
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--color-caption);
    opacity: 0.7;
  }

  .item {
    display: grid;
    grid-template-columns: auto 1fr;
    align-items: center;
    gap: 10px;
    width: 100%;
    padding: 9px 10px;
    border-radius: 10px;
    background: transparent;
    border: 0;
    color: var(--color-text-primary);
    cursor: pointer;
    text-align: left;
    transition: background-color 120ms ease;
  }

  .item:hover {
    background-color: var(--color-input-bg);
  }

  .icon {
    display: inline-flex;
    width: 16px;
    height: 16px;
    align-items: center;
    justify-content: center;
  }

  .text {
    display: flex;
    flex-direction: column;
    line-height: 1.2;
    min-width: 0;
  }

  .label {
    font-size: 13px;
    font-weight: 600;
  }

  .blurb {
    font-size: 11px;
    opacity: 0.62;
  }

  @keyframes menu-in {
    from {
      opacity: 0;
      transform: translateY(-4px) scale(0.98);
    }
    to {
      opacity: 1;
      transform: translateY(0) scale(1);
    }
  }
</style>
