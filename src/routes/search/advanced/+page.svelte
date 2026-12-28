<script lang="ts">
  /**
   * Advanced search: a standalone form for the NIP-50 relay instructions
   * the plain widget deliberately hides — author scoping, date bounds,
   * excluded words. Runs on-page against the search relay (Brainstorm)
   * and renders notes and recipes; see $lib/advancedSearch for how the
   * form becomes relay filters.
   */
  import { nip19 } from 'nostr-tools';
  import { NDKRelaySet, type NDKEvent, type NDKSubscription } from '@nostr-dev-kit/ndk';
  import { ndk } from '$lib/nostr';
  import { SEARCH_RELAY } from '$lib/nameSearch';
  import { recipeSearchResult, type RecipeSearchResult } from '$lib/recipeSearch';
  import { advancedSearchFilters, containsSecretKey } from '$lib/advancedSearch';
  import { mutedPubkeys } from '$lib/muteListStore';
  import { hiddenPosts } from '$lib/deletedPosts';
  import { isBlockedFromReads } from '$lib/reads/moderationClient';
  import { eventPath } from '$lib/utils/eventUrl';
  import { rememberNote } from '$lib/shownNotes';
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
  const SEARCH_TIMEOUT_MS = 6000;

  let words = '';
  let fromInput = '';
  let pickedFrom: SearchProfile | null = null;
  let fromSuggestions: SearchProfile[] = [];
  let fromOpen = false;
  let suggestTimer: ReturnType<typeof setTimeout> | null = null;
  let moreOptions = false;
  let sinceDate = '';
  let untilDate = '';
  let excludeInput = '';

  let results: NDKEvent[] = [];
  let recipeResults: RecipeSearchResult[] = [];
  let showAllRecipes = false;
  let searching = false;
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

  // ?q seeds Words whenever the parameter itself changes — arrival, the
  // header's advanced link, Back/Forward (the component is reused between
  // them). Other page updates leave the reader's edits alone. Results from
  // the previous query are dropped rather than shown under the new words.
  let urlQuery: string | null = null;
  $: if (browser) syncFromUrl(($page.url.searchParams.get('q') || '').trim());

  function syncFromUrl(q: string) {
    if (q === urlQuery) return;
    urlQuery = q;
    stopSearch();
    clearResults();
    ranOnce = false;
    if (containsSecretKey(q)) {
      // Scrub a secret key from the address bar and this history entry.
      words = '';
      const params = new URLSearchParams($page.url.searchParams);
      params.delete('q');
      const rest = params.toString();
      goto(`/search/advanced${rest ? `?${rest}` : ''}`, {
        replaceState: true,
        keepFocus: true,
        noScroll: true
      });
      return;
    }
    words = q;
  }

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
  // and runAdvanced falls back to authorHex either way.
  function onFromInput() {
    pickedFrom = null;
    if (suggestTimer) clearTimeout(suggestTimer);
    const v = fromInput.trim();
    if (authorHex(v)) {
      fromOpen = false;
      fromSuggestions = [];
      return;
    }
    if (v.length < 2 || containsSecretKey(v)) {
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
    if (suggestTimer) clearTimeout(suggestTimer);
    pickedFrom = profile;
    fromInput = getDisplayName(profile);
    fromOpen = false;
    fromSuggestions = [];
  }

  function onFromBlur() {
    // Let a suggestion's click land before closing.
    setTimeout(() => (fromOpen = false), 150);
  }

  let generation = 0;
  let activeSub: NDKSubscription | null = null;
  let activeTimer: ReturnType<typeof setTimeout> | null = null;

  /** End the current run; its late callbacks are ignored from here on. */
  function stopSearch() {
    generation++;
    if (activeTimer) clearTimeout(activeTimer);
    activeTimer = null;
    try {
      activeSub?.stop();
    } catch {
      /* already closed */
    }
    activeSub = null;
    searching = false;
  }

  function clearResults() {
    results = [];
    recipeResults = [];
    showAllRecipes = false;
  }

  async function runAdvanced() {
    // A pasted secret key must reach neither the relay nor the URL.
    if (containsSecretKey(words, fromInput, excludeInput)) return;
    const author = pickedFrom?.pubkey ?? authorHex(fromInput);
    const filters = advancedSearchFilters(
      { words, exclude: excludeInput, since: sinceDate, until: untilDate, author },
      RESULT_CAP
    );
    if (!filters || !$ndk) return;

    stopSearch();
    const current = generation;
    clearResults();
    searching = true;
    ranOnce = true;
    // Includes connection time, so an unreachable relay can't hold the spinner.
    activeTimer = setTimeout(() => {
      if (current === generation) stopSearch();
    }, SEARCH_TIMEOUT_MS);

    try {
      // Keep the URL honest: the edited words become the shared ?q. Marked as
      // seen first, so the URL change doesn't re-seed the form.
      const q = words.trim();
      urlQuery = q;
      const params = new URLSearchParams($page.url.searchParams);
      if (q) params.set('q', q);
      else params.delete('q');
      const search = params.toString();
      await goto(`/search/advanced${search ? `?${search}` : ''}`, {
        keepFocus: true,
        noScroll: true
      });
      if (current !== generation) return;

      try {
        const relay = $ndk.pool.getRelay(SEARCH_RELAY, true, true);
        if (relay.connectivity?.status !== 1) await relay.connect();
      } catch {
        /* the subscription below retries; the timer bounds the wait */
      }
      if (current !== generation) return;

      const relaySet = NDKRelaySet.fromRelayUrls([SEARCH_RELAY], $ndk, false);
      const sub = $ndk.subscribe(filters, { closeOnEose: true, groupable: false }, relaySet);
      activeSub = sub;

      const seen = new Set<string>();
      sub.on('event', (event: NDKEvent) => {
        if (current !== generation) return;
        if (!event.id || seen.has(event.id)) return;
        if (author && event.pubkey !== author) return;
        if (isBlockedFromReads(event)) return;
        seen.add(event.id);
        // The relay ignores `limit` for short and prefix queries: cap here.
        if (event.kind === 1 || event.kind === 1111) {
          results = [...results, event]
            .sort((a, b) => (b.created_at || 0) - (a.created_at || 0))
            .slice(0, RESULT_CAP);
          return;
        }
        if (recipeResults.length >= RESULT_CAP) return;
        const recipe = recipeSearchResult(event);
        if (recipe && !recipeResults.some((r) => r.naddr === recipe.naddr)) {
          recipeResults = [...recipeResults, recipe];
        }
      });
      sub.on('eose', () => {
        if (current === generation) stopSearch();
      });
    } catch {
      if (current === generation) stopSearch();
    }
  }

  onDestroy(() => {
    if (suggestTimer) clearTimeout(suggestTimer);
    stopSearch();
  });

  $: visibleResults = results.filter(
    (e) => !$mutedPubkeys.has(e.pubkey) && !$hiddenPosts.has(e.id)
  );
  $: visibleRecipes = recipeResults.filter((r) => !$mutedPubkeys.has(r.author));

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
        on:click|preventDefault={() => {
          advancedPinned = true;
          minimized = false;
        }}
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
                  ><Avatar pubkey={profile.pubkey} size={32} interactive={false}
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
  {#if searching && visibleResults.length === 0}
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
          <span class="normal-case tracking-normal">{visibleResults.length}</span>
        </h2>
        {#if visibleResults.length === 0}
          <p class="text-sm pb-6" style="color: var(--color-text-caption);">
            No notes matched those filters.
          </p>
        {:else}
          <div class="flex flex-col gap-4">
            {#each visibleResults as note (note.id)}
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
                      <Avatar
                        pubkey={note.author?.hexpubkey || note.pubkey}
                        size={32}
                        interactive={false}
                      />
                    </a>
                    <div class="flex items-center gap-2 min-w-0">
                      <a
                        href="/user/{nip19.npubEncode(note.author?.hexpubkey || note.pubkey)}"
                        class="font-semibold text-sm truncate hover:underline"
                        style="color: var(--color-text-primary);"
                      >
                        <CustomName pubkey={note.author?.hexpubkey || note.pubkey} />
                      </a>
                      <a
                        href={eventPath(note)}
                        on:click={() => rememberNote(note)}
                        class="text-xs whitespace-nowrap hover:underline"
                        style="color: var(--color-caption);"
                        aria-label="Open note"
                      >
                        {note.created_at ? formatTimeAgo(note.created_at) : 'Open'}
                      </a>
                    </div>
                  </div>
                </div>
                <div class="leading-normal text-[14px]" style="color: var(--color-text-primary);">
                  <NoteContent content={note.content} event={note} showNostrEmbeds={false} />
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
        <RailCard panel title="Recipes ({visibleRecipes.length})">
          {#if visibleRecipes.length === 0}
            <p class="text-sm text-caption">No recipes matched.</p>
          {:else}
            <div class="flex flex-col gap-4">
              {#each (showAllRecipes ? visibleRecipes : visibleRecipes.slice(0, 4)) as recipe (recipe.naddr)}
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
            {#if visibleRecipes.length > 4}
              <button
                type="button"
                class="mt-3 text-sm text-caption hover:text-primary transition-colors cursor-pointer"
                on:click={() => (showAllRecipes = !showAllRecipes)}
              >
                {showAllRecipes ? 'Show fewer' : `Show all ${visibleRecipes.length} recipes`}
              </button>
            {/if}
          {/if}
        </RailCard>
      </aside>
    </div>
  {/if}
  </div>
</div>



