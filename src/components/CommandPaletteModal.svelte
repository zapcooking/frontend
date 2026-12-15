<script lang="ts">
  import { onMount, onDestroy, tick } from 'svelte';
  import { goto } from '$app/navigation';
  import { browser } from '$app/environment';
  import Modal from './Modal.svelte';
  import MagnifyingGlassIcon from 'phosphor-svelte/lib/MagnifyingGlass';
  import KeyboardIcon from 'phosphor-svelte/lib/Keyboard';

  interface CommandItem {
    id: string;
    label: string;
    hint?: string;
    keywords: string;
    action: () => void;
  }

  let open = false;
  let query = '';
  let selectedIndex = 0;
  let inputEl: HTMLInputElement | null = null;
  let focusedFeedIndex = -1;

  const commands: CommandItem[] = [
    { id: 'feed', label: 'Go to Feed', hint: '/feed', keywords: 'feed home timeline notes', action: () => goto('/feed') },
    { id: 'explore', label: 'Explore Recipes', hint: '/explore', keywords: 'explore recipes discover', action: () => goto('/explore') },
    { id: 'create', label: 'Create Recipe', hint: '/create', keywords: 'new recipe write publish', action: () => goto('/create') },
    { id: 'reads', label: 'Long-Form Reads', hint: '/reads', keywords: 'reads articles blog longform', action: () => goto('/reads') },
    { id: 'messages', label: 'Direct Messages (NIP-17)', hint: '/messages', keywords: 'dm chat messages inbox', action: () => goto('/messages') },
    { id: 'notifications', label: 'Notifications', hint: '/notifications', keywords: 'alerts mentions zaps', action: () => goto('/notifications') },
    { id: 'bookmarks', label: 'Bookmarks & Saved Recipes', hint: '/bookmarks', keywords: 'bookmarks saved cookbook', action: () => goto('/bookmarks') },
    { id: 'search', label: 'Search Recipes & Notes', hint: '/', keywords: 'search find lookup', action: () => goto('/search') },
    { id: 'settings', label: 'Settings & Relays', hint: '/settings', keywords: 'settings relays blossom wallet wot', action: () => goto('/settings') },
    { id: 'polls', label: 'Community Polls', hint: '/polls', keywords: 'polls vote', action: () => goto('/polls') },
    { id: 'live', label: 'Live Streams', hint: '/live', keywords: 'live stream video', action: () => goto('/live') }
  ];

  $: filteredCommands = query.trim()
    ? commands.filter((c) => {
        const q = query.trim().toLowerCase();
        return (
          c.label.toLowerCase().includes(q) ||
          c.keywords.includes(q) ||
          (c.hint || '').toLowerCase().includes(q)
        );
      })
    : commands;

  $: if (selectedIndex >= filteredCommands.length) {
    selectedIndex = Math.max(0, filteredCommands.length - 1);
  }

  function isEditableTarget(target: EventTarget | null): boolean {
    if (!(target instanceof HTMLElement)) return false;
    const tag = target.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
    if (target.isContentEditable) return true;
    return Boolean(target.closest('[contenteditable="true"], .ProseMirror'));
  }

  function scrollFeedStep(delta: 1 | -1) {
    const cards = Array.from(
      document.querySelectorAll<HTMLElement>('article, [data-feed-item], .feed-card')
    );
    if (cards.length === 0) {
      window.scrollBy({ top: delta * 360, behavior: 'smooth' });
      return;
    }
    focusedFeedIndex = Math.max(0, Math.min(cards.length - 1, focusedFeedIndex + delta));
    cards[focusedFeedIndex]?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  async function openPalette() {
    open = true;
    query = '';
    selectedIndex = 0;
    await tick();
    inputEl?.focus();
  }

  function runCommand(cmd: CommandItem) {
    open = false;
    query = '';
    cmd.action();
  }

  function handleGlobalKeydown(e: KeyboardEvent) {
    // Cmd+K or Ctrl+K toggles Command Palette from anywhere
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (open) {
        open = false;
      } else {
        void openPalette();
      }
      return;
    }

    if (open) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        selectedIndex = (selectedIndex + 1) % Math.max(1, filteredCommands.length);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        selectedIndex =
          (selectedIndex - 1 + Math.max(1, filteredCommands.length)) %
          Math.max(1, filteredCommands.length);
      } else if (e.key === 'Enter' && filteredCommands[selectedIndex]) {
        e.preventDefault();
        runCommand(filteredCommands[selectedIndex]);
      }
      return;
    }

    // Never hijack single-key shortcuts when modifiers are held or typing in inputs
    if (e.metaKey || e.ctrlKey || e.altKey || isEditableTarget(e.target)) return;

    if (e.key === 'j') {
      scrollFeedStep(1);
    } else if (e.key === 'k') {
      scrollFeedStep(-1);
    } else if (e.key === '/') {
      e.preventDefault();
      const searchInput = document.querySelector<HTMLInputElement>(
        'input[type="search"], input[placeholder*="Search" i]'
      );
      if (searchInput) {
        searchInput.focus();
      } else {
        goto('/search');
      }
    } else if (e.key === 'n') {
      const composer = document.querySelector<HTMLTextAreaElement>(
        'textarea[placeholder*="cook" i], textarea[placeholder*="mind" i], textarea[placeholder*="note" i]'
      );
      if (composer) {
        e.preventDefault();
        composer.focus();
        composer.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } else {
        goto('/feed');
      }
    } else if (e.key === '?') {
      e.preventDefault();
      void openPalette();
    }
  }

  onMount(() => {
    if (!browser) return;
    window.addEventListener('keydown', handleGlobalKeydown);
  });

  onDestroy(() => {
    if (!browser) return;
    window.removeEventListener('keydown', handleGlobalKeydown);
  });
</script>

<Modal bind:open compact>
  <span slot="title" class="flex items-center gap-2">
    <KeyboardIcon size={18} />
    <span>Command Palette</span>
  </span>

  <div class="flex flex-col gap-3">
    <div
      class="flex items-center gap-2 px-3 py-2 rounded-lg"
      style="background-color: var(--color-input-bg); border: 1px solid var(--color-input-border);"
    >
      <MagnifyingGlassIcon size={16} style="color: var(--color-caption);" />
      <input
        bind:this={inputEl}
        bind:value={query}
        type="text"
        placeholder="Jump to a page or search..."
        class="w-full bg-transparent outline-none text-sm"
        style="color: var(--color-text-primary);"
      />
    </div>

    <div class="flex flex-col gap-1 max-h-72 overflow-y-auto">
      {#each filteredCommands as cmd, i (cmd.id)}
        <button
          type="button"
          on:click={() => runCommand(cmd)}
          on:mouseenter={() => (selectedIndex = i)}
          class="flex items-center justify-between px-3 py-2 rounded-lg text-left text-sm transition-colors cursor-pointer"
          style="background-color: {i === selectedIndex
            ? 'var(--color-input-bg)'
            : 'transparent'}; color: var(--color-text-primary);"
        >
          <span class="font-medium">{cmd.label}</span>
          {#if cmd.hint}
            <span class="text-xs font-mono" style="color: var(--color-caption);">{cmd.hint}</span>
          {/if}
        </button>
      {:else}
        <p class="text-xs px-3 py-4 text-center" style="color: var(--color-caption);">
          No matching commands.
        </p>
      {/each}
    </div>

    <div
      class="flex flex-wrap gap-x-4 gap-y-1 pt-2 text-[11px]"
      style="border-top: 1px solid var(--color-input-border); color: var(--color-caption);"
    >
      <span><kbd class="font-mono">⌘K</kbd> Palette</span>
      <span><kbd class="font-mono">j</kbd>/<kbd class="font-mono">k</kbd> Next/Prev post</span>
      <span><kbd class="font-mono">n</kbd> New note</span>
      <span><kbd class="font-mono">/</kbd> Search</span>
    </div>
  </div>
</Modal>
