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
  import {
    searchProfiles,
    getDisplayName,
    type SearchProfile
  } from '$lib/profileSearchService';
  import RailCard from '../../../components/RailCard.svelte';
  import { onMount, onDestroy } from 'svelte';
  import { browser } from '$app/environment';
  import { page } from '$app/stores';
  import CaretDownIcon from 'phosphor-svelte/lib/CaretDown';
  import { goto } from '$app/navigation';
  import ArrowLeftIcon from 'phosphor-svelte/lib/ArrowLeft';
  import Avatar from '../../../components/Avatar.svelte';
  import CustomName from '../../../components/CustomName.svelte';
  import NoteContent from '../../../components/NoteContent.svelte';
  import PanLoader from '../../../components/PanLoader.svelte';

  const RESULT_CAP = 100;

  let words = '';
  let fromInput = '';
  let pickedFrom: SearchProfile | null = null;
  let fromSuggestions: SearchProfile[] = [];
  let fromOpen = false;
  let suggestTimer: ReturnType<typeof setTimeout> | null = null;
  let suppressSuggest = false;
  let moreOptions = false;
  let sinceDate = '';
  let untilDate = '';
  let excludeInput = '';

  let results: NDKEvent[] = [];
  let recipeResults: {
    title: string;
    naddr: string;
    image: string | null;
    author: string;
  }[] = [];
  let showAllRecipes = false;
  // The relay drops unsupported key:value instructions silently (from:
  // among them — verified live), so author scoping happens here, after
  // the results arrive.
  let fromPubkey: string | null = null;
  let searching = false;
  let searchedFor = '';
  let ranOnce = false;
  // Scrolled into the results, the form minimizes to one line pinned at
  // the top; the chevron re-expands it in place until the next scroll.
  let minimized = false;
  let advancedPinned = false;
  let lastScrollTop = 0;

  function onScroll() {
    const scroller = document.getElementById('app-scroll');
    const top = scroller ? scroller.scrollTop : 0;
    const goingDown = top > lastScrollTop;
    lastScrollTop = top;
    if (top < 80) {
      minimized = false;
      advancedPinned = false;
    } else if (goingDown || top > 260) {
      minimized = !advancedPinned;
    }
  }

  onMount(() => {
    const scroller = document.getElementById('app-scroll');
    scroller?.addEventListener('scroll', onScroll, { passive: true });
    return () => scroller?.removeEventListener('scroll', onScroll);
  });
  onDestroy(() => {
    if (!browser) return;
    const scroller = document.getElementById('app-scroll');
    scroller?.removeEventListener('scroll', onScroll);
  });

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

  // Typing in the From field suggests usernames (nobody types hex keys).
  // Pasting an npub or hex key still works: searchProfiles resolves it,
  // and composeQuery falls back to authorHex either way.
  function onFromInput() {
    if (suppressSuggest) {
      suppressSuggest = false;
      return;
    }
    pickedFrom = null;
    if (suggestTimer) clearTimeout(suggestTimer);
    const v = fromInput.trim();
    if (authorHex(v)) {
      fromOpen = false;
      fromSuggestions = [];
      return;
    }
    if (v.length < 2) {
      fromOpen = false;
      fromSuggestions = [];
      return;
    }
    suggestTimer = setTimeout(async () => {
      const profiles = await searchProfiles(v, 5, {});
      if (fromInput.trim() !== v) return; // superseded while fetching
      fromSuggestions = profiles;
      fromOpen = profiles.length > 0;
    }, 250);
  }

  function pickFrom(profile: SearchProfile) {
    suppressSuggest = true;
    pickedFrom = profile;
    fromInput = getDisplayName(profile);
    fromOpen = false;
    fromSuggestions = [];
  }

  function onFromBlur() {
    // Let a suggestion's click land before closing.
    setTimeout(() => (fromOpen = false), 150);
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
    // from: is deliberately NOT composed — the relay drops the key
    // silently, and author scoping happens client-side in runAdvanced.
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
    fromPubkey = pickedFrom?.pubkey ?? authorHex(fromInput);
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
    recipeResults = [];
    showAllRecipes = false;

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
        if (fromPubkey && event.pubkey !== fromPubkey) return;
        seen.add(event.id);
        if (event.kind === 1 || event.kind === 1111) {
          results = [...results, event].sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
          return;
        }
        const recipe = recipeSearchResult(event);
        if (recipe && !recipeResults.some((r) => r.naddr === recipe.naddr)) {
          recipeResults = [...recipeResults, { ...recipe, author: event.pubkey }];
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

<div class="max-w-2xl w-full mx-auto px-4 lg:px-0">
  <a
    href="/search"
    class="inline-flex items-center gap-1.5 text-sm font-medium mt-4 mb-2 hover:opacity-80 flex-shrink-0"
    style="color: var(--color-text-secondary);"
  >
    <ArrowLeftIcon size={16} weight="bold" />
    <span>Back to search</span>
  </a>

  <h1 class="text-xl font-bold mb-4 flex-shrink-0" style="color: var(--color-text-primary);">Advanced search</h1>

  <!-- Sticky while scrolling results. Past the fold it minimizes to one
       compact line pinned at the top — the full form comes back at the
       top of the page or on the chevron — so long result lists read like
       the feed instead of scrolling inside a frame. -->
  <div
    class="sticky z-10 -mx-4 px-4 pt-2 pb-3 mb-4"
    style="position: sticky; top: calc(var(--header-h) + 2px); background-color: var(--color-bg-primary); border-bottom: 1px solid var(--color-input-border); backdrop-filter: blur(14px);"
  >
  {#if minimized}
    <form class="flex items-center gap-2" on:submit|preventDefault={runAdvanced}>
      <input
        type="text"
        bind:value={words}
        placeholder="search notes…"
        class="flex-1 min-w-0 px-3 py-2 rounded-lg border bg-transparent text-sm"
        style="border-color: var(--color-input-border); color: var(--color-text-primary);"
      />
      <button
        type="submit"
        class="px-3 py-2 rounded-lg text-sm font-semibold flex-shrink-0"
        style="background-color: var(--color-primary); color: var(--color-bg-primary);"
      >
        Search
      </button>
      <button
        type="button"
        class="p-2 rounded-lg text-caption hover:bg-accent-gray flex-shrink-0"
        aria-label="Expand full advanced search"
        on:click|preventDefault={() => (advancedPinned = true)}
      >
        <CaretDownIcon size={16} weight="bold" />
      </button>
    </form>
  {:else}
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

    <div class="relative flex flex-col gap-1">
      <label class="flex flex-col gap-1">
        <span
          class="text-xs font-semibold uppercase tracking-wider"
          style="color: var(--color-text-caption);">From</span
        >
        <input
          type="text"
          bind:value={fromInput}
          on:input={onFromInput}
          on:focus={() => (fromOpen = fromSuggestions.length > 0)}
          on:blur={onFromBlur}
          placeholder="optional — start typing a username"
          autocomplete="off"
          class="px-3 py-2.5 rounded-lg border bg-transparent text-sm"
          style="border-color: var(--color-input-border); color: var(--color-text-primary);"
        />
      </label>
      {#if fromOpen && fromSuggestions.length > 0}
        <div
          class="absolute top-full left-0 right-0 z-20 mt-1 rounded-lg border shadow-lg overflow-hidden"
          style="border-color: var(--color-input-border); background-color: var(--color-bg-primary);"
        >
          {#each fromSuggestions as profile (profile.pubkey)}
            <button
              type="button"
              class="w-full flex items-center gap-2.5 px-3 py-2 hover:bg-accent-gray text-left"
              on:click|preventDefault={() => pickFrom(profile)}
              on:mousedown|preventDefault={() => pickFrom(profile)}
            >
              {#if profile.picture}
                <img
                  src={profile.picture}
                  alt=""
                  class="w-8 h-8 rounded-full object-cover flex-shrink-0"
                  loading="lazy"
                />
              {:else}
                <span class="flex-shrink-0"
                  ><Avatar pubkey={profile.pubkey} size={32}
                /></span>
              {/if}
              <span class="min-w-0">
                <span
                  class="block truncate text-sm font-semibold"
                  style="color: var(--color-text-primary);">{getDisplayName(profile)}</span
                >
                {#if profile.nip05}
                  <span class="block truncate text-xs" style="color: var(--color-caption);"
                    >{profile.nip05}</span
                  >
                {/if}
              </span>
            </button>
          {/each}
        </div>
      {/if}
    </div>

    <button
      type="button"
      class="self-start text-sm text-caption hover:text-primary transition-colors cursor-pointer flex items-center gap-1"
      on:click={() => (moreOptions = !moreOptions)}
    >
      {moreOptions ? 'Fewer options' : 'More options'}
    </button>

    {#if moreOptions}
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
    {/if}

    <button
      type="submit"
      class="self-start px-4 py-2.5 rounded-lg text-sm font-semibold transition-opacity hover:opacity-85 disabled:opacity-50"
      style="background-color: var(--color-primary); color: var(--color-bg-primary);"
      disabled={searching}
    >
      {searching ? 'Searching…' : 'Search notes'}
    </button>
  </form>
  {/if}
  </div>

  <div class="-mx-4 px-4 pb-10">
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
           stacked below on phones. The pictures lead; a quiet disclosure
           expands the full list, the way the wallet folds its details. -->
      <aside class="mt-10 lg:mt-0 lg:w-72 lg:flex-shrink-0">
        <RailCard panel title="Recipes ({recipeResults.length})">
          {#if recipeResults.length === 0}
            <p class="text-sm text-caption">No recipes matched.</p>
          {:else}
            <div class="flex flex-col gap-4">
              {#each (showAllRecipes ? recipeResults : recipeResults.slice(0, 4)) as recipe (recipe.naddr)}
                <a
                  href="/recipe/{recipe.naddr}"
                  class="block rounded-xl overflow-hidden border transition-colors hover:opacity-90"
                  style="border-color: var(--color-input-border); background-color: var(--color-bg-secondary);"
                >
                  {#if recipe.image}
                    <img
                      src={recipe.image}
                      alt=""
                      class="w-full aspect-[4/3] object-cover block"
                      loading="lazy"
                    />
                  {:else}
                    <span
                      class="w-full aspect-[4/3] flex items-center justify-center text-3xl block"
                      style="background-color: var(--color-input-bg);"
                      aria-hidden="true">🍳</span>
                  {/if}
                  <span class="block px-3 py-2.5 text-sm font-medium leading-snug" style="color: var(--color-text-primary);">
                    {recipe.title}
                  </span>
                </a>
              {/each}
            </div>
            {#if recipeResults.length > 4}
              <button
                type="button"
                class="mt-3 text-sm text-caption hover:text-primary transition-colors cursor-pointer"
                on:click={() => (showAllRecipes = !showAllRecipes)}
              >
                {showAllRecipes ? 'Show fewer' : `Show all ${recipeResults.length} recipes`}
              </button>
            {/if}
          {/if}
        </RailCard>
      </aside>
    </div>
  {/if}
  </div>
</div>



