<script lang="ts">
  import { createEventDispatcher, onMount, onDestroy } from 'svelte';
  import { QUICK_EMOJIS } from '$lib/types/reactions';
  import { fade } from 'svelte/transition';
  import { emojiPacks, loadCustomEmoji } from '$lib/customEmojiStore';
  import { reactionKey } from '$lib/customEmoji';
  import EmojiGlyph from '../EmojiGlyph.svelte';
  import PlusIcon from 'phosphor-svelte/lib/Plus';
  import CaretDownIcon from 'phosphor-svelte/lib/CaretDown';
  import { browser } from '$app/environment';

  export let anchorEl: HTMLElement | null = null;
  export let userReactions: Set<string> = new Set();

  const dispatch = createEventDispatcher<{
    select: { emoji: string; custom?: { url: string; set?: string } };
    openFullPicker: void;
    close: void;
  }>();

  /** Custom emoji in a row. */
  const ROW = 6;
  let expanded = false;
  $: own = $emojiPacks.flatMap((p) => p.emojis);
  $: ownCount = own.length;
  $: shownPacks = expanded ? $emojiPacks : [{ title: '', emojis: own.slice(0, ROW) }];

  let pickerStyle = '';
  let pickerEl: HTMLElement;
  let rafId: number;

  function updatePosition() {
    if (anchorEl) {
      const rect = anchorEl.getBoundingClientRect();
      const pickerWidth = 280;
      const pickerHeight = pickerEl?.offsetHeight || 280;
      const viewportHeight = window.innerHeight;
      const viewportWidth = window.innerWidth;
      
      // Check if there's room below the button, otherwise position above
      const spaceBelow = viewportHeight - rect.bottom - 8;
      const showAbove = spaceBelow < pickerHeight && rect.top > pickerHeight;
      
      // Ensure picker doesn't go off-screen horizontally
      let left = rect.left;
      if (left + pickerWidth > viewportWidth - 8) {
        left = viewportWidth - pickerWidth - 8;
      }
      if (left < 8) {
        left = 8;
      }
      
      // Room neither below nor above: as low as it still fits
      const top = Math.max(8, Math.min(rect.bottom + 8, viewportHeight - pickerHeight - 8));
      if (showAbove) {
        pickerStyle = `left: ${left}px; bottom: ${viewportHeight - rect.top + 8}px; top: auto;`;
      } else {
        pickerStyle = `left: ${left}px; top: ${top}px; bottom: auto;`;
      }
    }
    
    // Continue updating position via RAF to track during transforms/animations
    rafId = requestAnimationFrame(updatePosition);
  }

  onMount(() => {
    if (browser) {
      void loadCustomEmoji();
      // Start the RAF loop to continuously track the anchor position
      updatePosition();
    }
  });

  onDestroy(() => {
    if (browser) {
      // Clean up RAF
      if (rafId) {
        cancelAnimationFrame(rafId);
      }
    }
  });

  function handleEmojiClick(emoji: string) {
    dispatch('select', { emoji });
  }

  function handleOpenFullPicker() {
    dispatch('openFullPicker');
  }

  function handleBackdropClick(e: MouseEvent) {
    if (e.target === e.currentTarget) {
      dispatch('close');
    }
  }

  // Portal action to move element to body
  function portal(node: HTMLElement) {
    document.body.appendChild(node);
    
    return {
      destroy() {
        if (node.parentNode) {
          node.parentNode.removeChild(node);
        }
      }
    };
  }
</script>

<!-- Portal wrapper - renders at body level to escape transform context -->
<div use:portal>
  <!-- Fixed backdrop -->
  <div
    class="fixed inset-0 z-[1000]"
    on:click={handleBackdropClick}
    on:keydown={(e) => e.key === 'Escape' && dispatch('close')}
    transition:fade={{ duration: 100 }}
  >
  </div>
  
  <!-- Picker positioned fixed to follow scroll - separate from backdrop for proper stacking -->
  <div
    bind:this={pickerEl}
    class="fixed bg-input border rounded-xl p-3 shadow-lg z-[1001] pointer-events-auto"
    style="{pickerStyle} min-width: 280px; max-height: calc(100dvh - 16px); overflow-y: auto; border-color: var(--color-input-border);"
  >
    <!-- 4-column grid -->
    <div class="grid grid-cols-4 gap-2">
      {#each QUICK_EMOJIS as emoji}
        <button
          type="button"
          class="flex items-center justify-center text-2xl rounded-lg border border-transparent transition-all duration-200 cursor-pointer aspect-square p-3 hover:scale-110 {userReactions.has(emoji) ? 'bg-action text-on-action' : 'bg-accent-gray hover:border-primary'}"
          on:click={() => handleEmojiClick(emoji)}
          title={userReactions.has(emoji) ? 'Remove reaction' : 'React with ' + emoji}
          aria-label={userReactions.has(emoji) ? 'Remove reaction ' + emoji : 'React with ' + emoji}
        >
          {emoji}
        </button>
      {/each}
    </div>

    {#if ownCount}
      <!-- The person's own packs (NIP-30): one row, and all of them when asked for -->
      <div class="mt-3">
        {#if ownCount > ROW}
          <button
            type="button"
            class="own-title rounded-lg cursor-pointer text-caption transition-colors hover:bg-accent-gray"
            aria-expanded={expanded}
            on:click={() => (expanded = !expanded)}
          >
            Custom emoji
            <span class="own-chevron" class:up={expanded}><CaretDownIcon size={14} weight="bold" /></span>
          </button>
        {:else}
          <div class="own-title text-caption">Custom emoji</div>
        {/if}
        <div class="own-packs" class:expanded>
          {#each shownPacks as pack}
            {#if expanded && $emojiPacks.length > 1}
              <div class="own-pack-name text-caption">{pack.title}</div>
            {/if}
            <div class="own-emoji">
              {#each pack.emojis as e (e.shortcode)}
                {@const name = `:${e.shortcode}:`}
                <button
                  type="button"
                  class="flex items-center justify-center rounded-lg cursor-pointer {userReactions.has(reactionKey(name, e.url)) ? 'bg-action text-on-action' : 'hover:bg-accent-gray'}"
                  on:click={() => dispatch('select', { emoji: name, custom: { url: e.url, set: e.set } })}
                  title={name}
                  aria-label={'React with ' + name}
                >
                  <EmojiGlyph emoji={name} url={e.url} />
                </button>
              {/each}
            </div>
          {/each}
        </div>
      </div>
    {/if}

    <!-- More emojis button -->
    <div class="border-t mt-3 pt-3" style="border-color: var(--color-input-border);">
      <button
        type="button"
        class="w-full flex items-center justify-center gap-2 py-2 rounded-lg transition-colors cursor-pointer hover:bg-accent-gray text-caption text-sm"
        on:click={handleOpenFullPicker}
      >
        <PlusIcon size={16} weight="bold" />
        More emojis
      </button>
    </div>
  </div>
</div>

<style>
  .own-emoji {
    display: grid;
    grid-template-columns: repeat(6, 1fr);
    gap: 0.25rem;
  }
  .own-packs {
    width: 256px;
  }
  .own-packs.expanded {
    max-height: 11rem;
    overflow-x: hidden;
    overflow-y: auto;
  }
  .own-title {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    padding: 0.375rem 0.25rem;
    font-size: 0.8125rem;
    font-weight: 600;
  }
  .own-chevron {
    display: inline-flex;
    transition: transform 0.15s ease-out;
  }
  .own-chevron.up {
    transform: rotate(180deg);
  }
  .own-pack-name {
    padding: 0.375rem 0.25rem 0.125rem;
    font-size: 0.75rem;
    overflow-wrap: anywhere;
  }
  .own-emoji button {
    aspect-ratio: 1;
    min-width: 0;
    overflow: hidden;
    font-size: 0.625rem; /* a name, where its picture is gone */
    line-height: 1.1;
    overflow-wrap: anywhere;
  }
  .own-emoji :global(img) {
    width: 1.75rem;
    height: 1.75rem;
  }
</style>
