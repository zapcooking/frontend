<script lang="ts">
  /**
   * Advanced search: a standalone form for the NIP-50 relay instructions
   * the plain widget deliberately hides — author scoping, date bounds,
   * excluded words. Runs on-page against the search relay (Brainstorm)
   * and renders notes; the composed string carries the instructions, so
   * it never passes through cleanQuery's stripping.
   */
  import { nip19 } from 'nostr-tools';
  import { NDKRelaySet, type NDKEvent } from '@nostr-dev-kit/ndk';
  import { get } from 'svelte/store';
  import { ndk } from '$lib/nostr';
  import { SEARCH_RELAY, HOUSE_OBSERVER } from '$lib/nameSearch';
  import { recipeSearchFilters, recipeSearchResult } from '$lib/recipeSearch';
  import RailCard from '../../../components/RailCard.svelte';
  import { onMount } from 'svelte';
  import { page } from '$app/stores';
  import { goto } from '$app/navigation';
  import ArrowLeftIcon from 'phosphor-svelte/lib/ArrowLeft';
  import Avatar from '../../../components/Avatar.svelte';
  import CustomName from '../../../components/CustomName.svelte';
  import NoteContent from '../../../components/NoteContent.svelte';
  import PanLoader from '../../../components/PanLoader.svelte';

  const RESULT_CAP = 100;

  let words = '';
  let fromInput = '';
  let sinceDate = '';
  let untilDate = '';
  let excludeInput = '';

  let results: NDKEvent[] = [];
  let recipeResults: { title: string; naddr: string }[] = [];
  let searching = false;
  let searchedFor = '';
  let ranOnce = false;

  // The ?q param seeds the form once on arrival. After that the form owns
  // the value: a reactive derivation from the URL would reset the field
  // under the reader's cursor on every page update.
  onMount(() => {
    words = ($page.url.searchParams.get('q') || '').trim();
  });

  /** npub or bare hex → hex pubkey; anything else passes through as-is. */
  function authorHex(input: string): string | null {
    const v = input.trim();
    if (!v) return null;
    if (/^[0-9a-f]{64}$/i.test(v)) return v.toLowerCase();
    if (v.startsWith('npub1')) {
      try {
        const decoded = nip19.decode(v);
        if (decoded.type === 'npub') return String(decoded.data);
      } catch {
        /* not an npub after all */
      }
    }
    return null;
  }

  /** Date input (yyyy-mm-dd) → unix seconds at local midnight/end. */
  function dateToUnix(value: string, endOfDay: boolean): number | null {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const d = new Date(value + 'T00:00:00');
    if (Number.isNaN(d.getTime())) return null;
    return endOfDay ? Math.floor(d.getTime() / 1000) + 86_399 : Math.floor(d.getTime() / 1000);
  }

  /** The NIP-50 instruction string, composed from the form. */
  function composeQuery(): string | null {
    const parts: string[] = [];
    const safe = (v: string, cap: number) =>
      v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, cap);
    const w = safe(words, 64);
    if (w) parts.push(w);
    const from = authorHex(fromInput);
    if (from) parts.push(`from:${from}`);
    const since = dateToUnix(sinceDate, false);
    if (since) parts.push(`since:${since}`);
    const until = dateToUnix(untilDate, true);
    if (until) parts.push(`until:${until}`);
    for (const word of excludeInput.split(/[\s,]+/)) {
      const ex = safe(word, 32);
      if (ex && !ex.startsWith('-')) parts.push(`-${ex}`);
    }
    if (parts.length === 0) return null;
    return parts.join(' ').slice(0, 256);
  }

  async function runAdvanced() {
    const q = composeQuery();
    if (!q || !$ndk) return;
    // Keep the URL honest: the edited words become the shared ?q, without
    // triggering a navigation that would reset the form.
    const params = new URLSearchParams($page.url.searchParams);
    params.set('q', words.trim());
    await goto(`/search/advanced?${params.toString()}`, {
      keepFocus: true,
      noScroll: true
    });
    searching = true;
    searchedFor = q;
    ranOnce = true;
    results = [];

    try {
      for (const url of [SEARCH_RELAY]) {
        try {
          const relay = $ndk.pool.getRelay(url, true, true);
          if (relay.connectivity?.status !== 1) await relay.connect();
        } catch {
          /* one relay being down shouldn't kill the search */
        }
      }

      const relaySet = NDKRelaySet.fromRelayUrls([SEARCH_RELAY], $ndk, false);
      // The composed instructions (from/since/until/excludes) apply to
      // notes AND recipes alike — one observer-marked search string each.
      const qWithObserver = `${q} observer:${HOUSE_OBSERVER}`;
      const filter = [
        { kinds: [1, 1111] as any, search: qWithObserver, limit: RESULT_CAP },
        ...recipeSearchFilters(q, RESULT_CAP).map((f) => ({ ...f, search: qWithObserver }))
      ];
      const sub = $ndk.subscribe(filter as any, { closeOnEose: true, groupable: false }, relaySet);

      const seen = new Set<string>();
      const finish = () => {
        searching = false;
        sub.stop();
      };
      sub.on('event', (event: NDKEvent) => {
        if (searchedFor !== q) return;
        if (!event.id || seen.has(event.id)) return;
        seen.add(event.id);
        if (event.kind === 1 || event.kind === 1111) {
          results = [...results, event].sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
          return;
        }
        const recipe = recipeSearchResult(event);
        if (recipe && !recipeResults.some((r) => r.naddr === recipe.naddr)) {
          recipeResults = [...recipeResults, recipe];
        }
      });
      sub.on('eose', finish);
      setTimeout(finish, 6000);
    } catch {
      searching = false;
    }
  }

  function formatTimeAgo(timestamp: number): string {
    const seconds = Math.floor(Date.now() / 1000 - timestamp);
    if (seconds < 60) return 'now';
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h`;
    const days = Math.floor(hours / 24);
    if (days < 30) return `${days}d`;
    return new Date(timestamp * 1000).toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric'
    });
  }
</script>

<svelte:head>
  <title>Advanced search - zap.cooking</title>
  <meta name="robots" content="noindex" />
</svelte:head>

<div class="max-w-2xl w-full mx-auto px-4 lg:px-0 h-[100dvh] flex flex-col overflow-hidden">
  <a
    href="/search"
    class="inline-flex items-center gap-1.5 text-sm font-medium mt-4 mb-2 hover:opacity-80 flex-shrink-0"
    style="color: var(--color-text-secondary);"
  >
    <ArrowLeftIcon size={16} weight="bold" />
    <span>Back to search</span>
  </a>

  <h1 class="text-xl font-bold mb-4 flex-shrink-0" style="color: var(--color-text-primary);">Advanced search</h1>

  <!-- The form stays put: only the results area scrolls, so the reader
       tunes filters against what they already see. -->
  <div
    class="flex-shrink-0 -mx-4 px-4 pt-2 pb-4 mb-4"
    style="background-color: var(--color-bg-primary); border-bottom: 1px solid var(--color-input-border); backdrop-filter: blur(14px);"
  >
  <form class="flex flex-col gap-4" on:submit|preventDefault={runAdvanced}>
    <label class="flex flex-col gap-1">
      <span
        class="text-xs font-semibold uppercase tracking-wider"
        style="color: var(--color-text-caption);">Words</span
      >
      <input
        type="text"
        bind:value={words}
        placeholder="what to look for"
        class="px-3 py-2.5 rounded-lg border bg-transparent text-[15px]"
        style="border-color: var(--color-input-border); color: var(--color-text-primary);"
      />
    </label>

    <label class="flex flex-col gap-1">
      <span
        class="text-xs font-semibold uppercase tracking-wider"
        style="color: var(--color-text-caption);">From (npub or hex)</span
      >
      <input
        type="text"
        bind:value={fromInput}
        placeholder="optional — npub or hex pubkey"
        class="px-3 py-2.5 rounded-lg border bg-transparent text-sm font-mono"
        style="border-color: var(--color-input-border); color: var(--color-text-primary);"
      />
    </label>

    <div class="grid grid-cols-2 gap-3">
      <label class="flex flex-col gap-1">
        <span
          class="text-xs font-semibold uppercase tracking-wider"
          style="color: var(--color-text-caption);">Since</span
        >
        <input
          type="date"
          bind:value={sinceDate}
          class="px-3 py-2.5 rounded-lg border bg-transparent text-sm"
          style="border-color: var(--color-input-border); color: var(--color-text-primary);"
        />
      </label>
      <label class="flex flex-col gap-1">
        <span
          class="text-xs font-semibold uppercase tracking-wider"
          style="color: var(--color-text-caption);">Until</span
        >
        <input
          type="date"
          bind:value={untilDate}
          class="px-3 py-2.5 rounded-lg border bg-transparent text-sm"
          style="border-color: var(--color-input-border); color: var(--color-text-primary);"
        />
      </label>
    </div>

    <label class="flex flex-col gap-1">
      <span
        class="text-xs font-semibold uppercase tracking-wider"
        style="color: var(--color-text-caption);">Exclude words</span
      >
      <input
        type="text"
        bind:value={excludeInput}
        placeholder="optional — separated by spaces"
        class="px-3 py-2.5 rounded-lg border bg-transparent text-[15px]"
        style="border-color: var(--color-input-border); color: var(--color-text-primary);"
      />
    </label>

    <button
      type="submit"
      class="self-start px-4 py-2.5 rounded-lg text-sm font-semibold transition-opacity hover:opacity-85 disabled:opacity-50"
      style="background-color: var(--color-primary); color: var(--color-bg-primary);"
      disabled={searching}
    >
      {searching ? 'Searching…' : 'Search notes'}
    </button>
  </form>
  </div>

  <div class="flex-1 overflow-y-auto min-h-0 -mx-4 px-4 pb-10">
  {#if searching && results.length === 0}
    <div class="flex justify-center items-center py-12">
      <PanLoader />
    </div>
  {:else if ranOnce}
    <div class="flex flex-col lg:flex-row lg:gap-8 lg:items-start">
      <!-- Notes: the main column — a hundred of these must not bury the
           recipes, which live in their own always-visible rail. -->
      <div class="min-w-0 flex-1">
        <h2
          class="text-xs font-semibold uppercase tracking-wider mb-3 pb-2 border-b flex items-center justify-between"
          style="color: var(--color-text-caption); border-color: var(--color-input-border);"
        >
          Notes
          <span class="normal-case tracking-normal">{results.length}</span>
        </h2>
        {#if results.length === 0}
          <p class="text-sm pb-6" style="color: var(--color-text-caption);">
            No notes matched those filters.
          </p>
        {:else}
          <div class="flex flex-col gap-4">
            {#each results as note (note.id)}
              <article
                class="rounded-2xl border p-4 transition-colors"
                style="border-color: var(--color-input-border); background-color: var(--color-bg-secondary);"
              >
                <div class="flex items-center justify-between gap-3 mb-2">
                  <div class="flex items-center gap-3 min-w-0">
                    <a
                      href="/user/{nip19.npubEncode(note.author?.hexpubkey || note.pubkey)}"
                      class="flex-shrink-0"
                    >
                      <Avatar pubkey={note.author?.hexpubkey || note.pubkey} size={32} />
                    </a>
                    <div class="flex items-center gap-2 min-w-0">
                      <a
                        href="/user/{nip19.npubEncode(note.author?.hexpubkey || note.pubkey)}"
                        class="font-semibold text-sm truncate hover:underline"
                        style="color: var(--color-text-primary);"
                      >
                        <CustomName pubkey={note.author?.hexpubkey || note.pubkey} />
                      </a>
                      <span class="text-xs whitespace-nowrap" style="color: var(--color-caption);">
                        {note.created_at ? formatTimeAgo(note.created_at) : ''}
                      </span>
                    </div>
                  </div>
                </div>
                <div class="leading-normal text-[14px]" style="color: var(--color-text-primary);">
                  <NoteContent content={note.content} showNostrEmbeds={false} />
                </div>
              </article>
            {/each}
          </div>
        {/if}
      </div>

      <!-- Recipes: the rail panel — visible beside the notes from lg,
           stacked below on phones, its own scroll for long lists. -->
      <aside class="mt-10 lg:mt-0 lg:w-72 lg:flex-shrink-0">
        <RailCard panel title="Recipes ({recipeResults.length})">
          {#if recipeResults.length === 0}
            <p class="text-sm text-caption">No recipes matched.</p>
          {:else}
            <ul class="search-list recipe-rail-list">
              {#each recipeResults as recipe (recipe.naddr)}
                <li>
                  <a href="/recipe/{recipe.naddr}" class="search-row">
                    <span class="font-medium text-[15px] truncate" style="color: var(--color-text-primary);">
                      {recipe.title}
                    </span>
                  </a>
                </li>
              {/each}
            </ul>
          {/if}
        </RailCard>
      </aside>
    </div>
  {/if}
  </div>
</div>

<style>
  .search-list {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }
  .search-row {
    display: flex;
    align-items: center;
    padding: 0.375rem 0.5rem;
    border-radius: 0.75rem;
    transition: background-color 140ms ease;
  }
  .search-row:hover {
    background-color: var(--color-input-bg);
  }
  .recipe-rail-list {
    max-height: 30rem;
    overflow-y: auto;
  }
</style>
