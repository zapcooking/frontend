<script lang="ts">
  import { afterUpdate, onMount, onDestroy } from 'svelte';
  import { goto } from '$app/navigation';
  import { mobileSearchOpen } from '$lib/stores/mobileSearch';
  import { recipeTags, type recipeTagSimple, RECIPE_TAGS } from '$lib/consts';
  import { ndk, userPublickey } from '$lib/nostr';
  import { previewContent } from '$lib/contentWarning';
  import { hiddenPosts } from '$lib/deletedPosts';
  import { nip19 } from 'nostr-tools';
  import { NDKRelaySet, type NDKEvent } from '@nostr-dev-kit/ndk';
  import { get } from 'svelte/store';
  import { searchProfiles, getDisplayName, type SearchProfile } from '$lib/profileSearchService';
  import { isHumanReadablePostContent, postSnippet } from '$lib/postContentReadability';
  import { parseNip19Input, isSecretKeyInput } from '$lib/nip19Input';
  import { eventIdPath } from '$lib/utils/eventUrl';
  import { feedCacheService } from '$lib/feedCache';
  import { isBlockedFromReads } from '$lib/reads/moderationClient';
  import { cleanQuery, searchFor } from '$lib/nameSearch';
  import { recipeSearchFilters, recipeSearchResult } from '$lib/recipeSearch';

  export let placeholderString: string;
  export let autofocus = false;
  export let action: (query: string) => void;
  // Global search bars pass this so submitting a keyword opens the results
  // feed. Tag pickers leave it unset and keep picking the first match.
  export let onSubmitQuery: ((query: string) => void) | null = null;

  // The global search bars (Header, MobileSearchOverlay) pass onSubmitQuery;
  // tag pickers (TagsComboBox in the recipe editors) don't. A tag picker only
  // ever completes tags: no user/recipe/note rows, no network queries, and
  // submitting adds a tag — the recipe being edited has unsaved state, so a
  // pick must never navigate away.
  $: isTagPicker = !onSubmitQuery;

  let tagquery = '';
  let showAutocomplete = false;
  let inputFocused = false;

  let inputEl: HTMLInputElement;
  let rootEl: HTMLDivElement | undefined;

  // Auto-focus on mount for mobile overlays where HTML autofocus is unreliable
  $: if (autofocus && inputEl) {
    inputEl.focus();
  }

  // Multi-type search state
  let searchResults: {
    tags: recipeTagSimple[];
    recipes: { title: string; naddr: string; author: string; image?: string | null }[];
    users: { name: string; npub: string; picture?: string }[];
    notes: { id: string; pubkey: string; snippet: string; createdAt: number }[];
    note: { id: string; preview?: string } | null;
  } = { tags: [], recipes: [], users: [], notes: [], note: null };
  let isSearching = false;
  let searchTimeout: ReturnType<typeof setTimeout>;

  // Prevent stale user search results
  let userSearchVersion = 0;

  // NIP-50 full-text search relays. Both index kind-1 posts; results are
  // fanned in from both and deduped, so one being slow or down doesn't
  // blank the Posts section (verified answering {kinds:[1], search} REQs).
  const NIP50_SEARCH_RELAYS = ['wss://search.brainstorm.world'];
  let networkSearchSubs: any[] = [];
  let networkSearchVersion = 0;
  let networkSearchTimeout: ReturnType<typeof setTimeout> | null = null;
  // Keeps "No results found" from flashing while post results stream in.
  let isNetworkSearching = false;

  // Recipe cache for fast client-side search
  let recipeCache: Array<{
    title: string;
    summary: string;
    naddr: string;
    author: string;
    image: string | null;
  }> = [];
  let recipeCacheLoaded = false;
  let recipeCacheLoading = false;
  let recipeSubscription: any = null;

  function handleInputChange(event: Event) {
    const input = event.target as HTMLInputElement;
    tagquery = input.value;
    runSearchFor(tagquery.trim());
  }

  // The search pipeline, callable directly — the search-relay consent
  // ask re-runs it after a decision without a synthetic input event.
  function runSearchFor(rawQuery: string) {
    const normalizedQuery = rawQuery.toLowerCase();

    // Clear previous timeout, and drop the previous query's notes: they
    // stream in and merge, so stale ones would hold the slots.
    if (searchTimeout) clearTimeout(searchTimeout);
    cancelNetworkSearch();
    searchResults.notes = [];

    // If query is empty or only whitespace, reset state
    if (normalizedQuery.length === 0) {
      searchResults = { tags: [], recipes: [], users: [], notes: [], note: null };
      showAutocomplete = false;
      cancelNetworkSearch();
      return;
    }

    // A mis-pasted secret key must not become a relay query: NIP-50 sends
    // the term verbatim, so one keystroke of bad luck would publish it.
    if (isSecretKeyInput(rawQuery)) {
      searchResults = { tags: [], recipes: [], users: [], notes: [], note: null };
      showAutocomplete = false;
      cancelNetworkSearch();
      return;
    }

    // Tag pickers complete from the static tag list only. Everything past
    // this point (NIP-19 navigation, recipe cache, user API, NIP-50 relays)
    // exists for the search bars and must not run per keystroke in a tag
    // field.
    if (isTagPicker) {
      searchResults = {
        tags: recipeTags
          .filter((tag) => tag.title.toLowerCase().includes(normalizedQuery))
          .slice(0, 5),
        recipes: [],
        users: [],
        notes: [],
        note: null
      };
      showAutocomplete = true;
      return;
    }

    // NIP-19 identifiers, with or without NIP-21's `nostr:` scheme — which
    // is the form every client's copy button produces, so it is what people
    // actually paste.
    const target = parseNip19Input(rawQuery);
    if (target) {
      searchResults.tags = [];
      searchResults.recipes = [];
      searchResults.users = [];
      if (target.kind === 'note') {
        searchResults.note = { id: target.id };
        showAutocomplete = true;
        return;
      }
      // Profiles and addresses have no row of their own in this dropdown;
      // submitting navigates, which `action` below already handles.
      searchResults.note = null;
      showAutocomplete = false;
      cancelNetworkSearch();
      return;
    }

    // Clear note result if not a note identifier
    searchResults.note = null;

    // Immediate tag search (client-side)
    searchResults.tags = recipeTags
      .filter((tag) => tag.title.toLowerCase().includes(normalizedQuery))
      .slice(0, 5);

    showAutocomplete = true;

    // Immediate recipe search (client-side cache)
    searchRecipes(normalizedQuery);

    // Debounced network searches (user API + NIP-50 relays)
    searchTimeout = setTimeout(async () => {
      isSearching = true;
      try {
        // NIP-50 searches fire and stream results independently
        searchNetworkRecipes(normalizedQuery);
        await searchUsers(normalizedQuery);
      } catch (e) {
        console.debug('Search error:', e);
      } finally {
        isSearching = false;
      }
    }, 300);
  }

  // Load recipes progressively using subscription (like /recipes page)
  async function preloadRecipes() {
    if (recipeCacheLoading || recipeCacheLoaded) {
      return;
    }

    recipeCacheLoading = true;

    try {
      // Try to get cached recipes from IndexedDB (same cache as /recipes page)
      const cacheFilter = { kinds: [30023], '#t': RECIPE_TAGS };
      const cachedEvents = await feedCacheService.getCachedFeed({
        filter: cacheFilter,
        backgroundRefresh: false
      });

      if (cachedEvents && cachedEvents.length > 0) {
        const map = new Map<string, (typeof recipeCache)[0]>();
        for (const event of cachedEvents) {
          if (isBlockedFromReads(event)) continue;
          const recipe = recipeSearchResult(event);
          if (!recipe) continue;
          const summary = event.tags.find((t) => t[0] === 'summary')?.[1] || '';
          if (!map.has(recipe.naddr)) map.set(recipe.naddr, { ...recipe, summary });
        }
        recipeCache = Array.from(map.values());

        recipeCacheLoaded = true;
        recipeCacheLoading = false;
        return;
      }

      // Fallback: subscribe to recipes (progressive loading)
      if (!$ndk) {
        recipeCacheLoading = false;
        setTimeout(() => preloadRecipes(), 1000);
        return;
      }

      recipeSubscription = $ndk.subscribe({
        kinds: [30023],
        '#t': RECIPE_TAGS,
        limit: 100
      });

      const tempMap = new Map<string, (typeof recipeCache)[0]>();

      recipeSubscription.on('event', (event: any) => {
        if (isBlockedFromReads(event)) return;
        const recipe = recipeSearchResult(event);
        if (!recipe) return;
        const summary = event.tags.find((t: string[]) => t[0] === 'summary')?.[1] || '';
        if (!tempMap.has(recipe.naddr)) tempMap.set(recipe.naddr, { ...recipe, summary });

        // Update cache progressively every 10 recipes
        if (tempMap.size % 10 === 0) {
          recipeCache = Array.from(tempMap.values());

          // Mark as loaded after first batch
          if (!recipeCacheLoaded && tempMap.size >= 10) {
            recipeCacheLoaded = true;
          }
        }
      });

      recipeSubscription.on('eose', () => {
        recipeCache = Array.from(tempMap.values());
        recipeCacheLoaded = true;
        recipeCacheLoading = false;
      });

      // Timeout fallback - mark as loaded after 15s even if subscription hasn't completed
      setTimeout(() => {
        if (!recipeCacheLoaded && tempMap.size > 0) {
          recipeCache = Array.from(tempMap.values());
          recipeCacheLoaded = true;
          recipeCacheLoading = false;
        } else if (tempMap.size === 0) {
          recipeCacheLoaded = true;
          recipeCacheLoading = false;
        }
      }, 15000);
    } catch (e) {
      console.error('[RecipeSearch] Failed to load recipes:', e);
      recipeCacheLoaded = true;
      recipeCacheLoading = false;
    }
  }

  function searchRecipes(query: string) {
    // If recipes not loaded yet, return empty
    if (!recipeCacheLoaded || recipeCache.length === 0) {
      searchResults.recipes = [];
      searchResults = searchResults;
      return;
    }

    // Token-based search: all words must appear in title or summary
    const queryLower = query.toLowerCase();
    const tokens = queryLower.split(/\s+/).filter(Boolean);

    const filtered = recipeCache
      .filter((recipe) => {
        const haystack = `${recipe.title.toLowerCase()} ${recipe.summary.toLowerCase()}`;
        return tokens.every((token) => haystack.includes(token));
      })
      .slice(0, 5);

    searchResults.recipes = filtered.map((recipe) => ({
      title: recipe.title,
      naddr: recipe.naddr,
      author: recipe.author,
      image: recipe.image
    }));

    searchResults = searchResults;
  }

  async function searchUsers(query: string) {
    const thisVersion = ++userSearchVersion;
    try {
      // Paint each index (Primal, Brainstorm) as it answers, then the
      // final ranked merge; a newer search discards this one's results.
      const paintUsers = (profiles: SearchProfile[]) => {
        if (thisVersion !== userSearchVersion) return;
        searchResults.users = profiles.map((profile) => ({
          name: getDisplayName(profile),
          npub: profile.npub,
          picture: profile.picture
        }));
        searchResults = searchResults;
      };
      paintUsers(await searchProfiles(query, 5, { onPartial: paintUsers }));
    } catch (e) {
      // If request was superseded, don't overwrite
      if (thisVersion !== userSearchVersion) return;
      console.warn('User search failed:', e);
      searchResults.users = [];
      searchResults = searchResults;
    }
  }

  function handleInputFocus() {
    inputFocused = true;
    showAutocomplete = tagquery.length > 0;
  }

  function handleInputBlur() {
    inputFocused = false;
  }

  // Close once focus has left the widget, not just the input: the dropdown
  // holds buttons that have to be reachable with Tab.
  function handleFocusOut() {
    // Delay to allow click events to propagate
    setTimeout(() => {
      if (rootEl?.contains(document.activeElement)) return;
      showAutocomplete = false;
    }, 200);
  }

  // A newer note can push the focused row out of the list. The reader didn't
  // leave, so hand focus back to the input instead of dropping it.
  let lastFocused: HTMLElement | null = null;
  afterUpdate(() => {
    if (!showAutocomplete || !lastFocused || lastFocused.isConnected) return;
    lastFocused = null;
    if (document.activeElement === document.body) inputEl?.focus();
  });

  // A search bar's dropdown stays open for any text, since its footer always
  // offers the advanced page. Two exceptions: a secret key, which must not be
  // put in that link, and a profile or address, which submitting opens.
  function offersDropdown(query: string): boolean {
    if (!query || isSecretKeyInput(query)) return false;
    const target = parseNip19Input(query);
    return !target || target.kind === 'note';
  }
  $: dropdownAvailable = isTagPicker || offersDropdown(tagquery.trim());

  function selectTag(title: string) {
    action(title);
    tagquery = '';
    searchResults = { tags: [], recipes: [], users: [], notes: [], note: null };
    showAutocomplete = false;
  }

  /**
   * Client-side navigation. A full page load (`window.location.href`) throws
   * away everything in memory — including a stream that is playing in the
   * persistent player — so picking a result must go through the router.
   * The mobile overlay used to be closed by that reload; close it here.
   */
  function navigate(path: string) {
    mobileSearchOpen.set(false);
    goto(path);
  }

  function selectRecipe(naddr: string) {
    // Navigate to recipe
    navigate(`/recipe/${naddr}`);
    tagquery = '';
    searchResults = { tags: [], recipes: [], users: [], notes: [], note: null };
    showAutocomplete = false;
  }

  function selectUser(npub: string) {
    // Navigate to user profile
    navigate(`/user/${npub}`);
    tagquery = '';
    searchResults = { tags: [], recipes: [], users: [], notes: [], note: null };
    showAutocomplete = false;
  }

  function selectNote(noteId: string) {
    // Navigate to note
    navigate(`/${noteId}`);
    tagquery = '';
    searchResults = { tags: [], recipes: [], users: [], notes: [], note: null };
    showAutocomplete = false;
  }

  function selectPost(postId: string) {
    // Navigate to the note thread page
    try {
      navigate(eventIdPath(postId));
    } catch {
      /* not an event id — nothing to navigate to */
    }
    tagquery = '';
    searchResults = { tags: [], recipes: [], users: [], notes: [], note: null };
    showAutocomplete = false;
  }

  function cancelNetworkSearch() {
    networkSearchVersion++;
    isNetworkSearching = false;
    for (const s of networkSearchSubs) {
      try { s.stop(); } catch { /* ignore */ }
    }
    networkSearchSubs = [];
    if (networkSearchTimeout) {
      clearTimeout(networkSearchTimeout);
      networkSearchTimeout = null;
    }
  }

  async function searchNetworkRecipes(query: string) {
    cancelNetworkSearch();
    const thisVersion = networkSearchVersion;

    const ndkInstance = get(ndk);
    if (!ndkInstance) return;

    // Clean what the user typed first: key:value words and a leading dash
    // are relay instructions too.
    const cleaned = cleanQuery(query);
    if (!cleaned) return;
    isNetworkSearching = true;

    // Pre-connect so the first REQ doesn't miss the relays
    await Promise.all(
      NIP50_SEARCH_RELAYS.map(async (url) => {
        try {
          const relay = ndkInstance.pool.getRelay(url, true, true);
          if (relay.connectivity?.status !== 1) await relay.connect();
        } catch { /* non-fatal */ }
      })
    );

    if (thisVersion !== networkSearchVersion) return;

    // Brainstorm's search filter carries the observer token; the loop
    // stays per-relay so another NIP-50 relay can join the list without
    // receiving the token, which it would match as literal words.
    for (const url of NIP50_SEARCH_RELAYS) {
      const relaySet = NDKRelaySet.fromRelayUrls([url], ndkInstance, false);
      const search = searchFor(url, cleaned);
      const recipeFilters = recipeSearchFilters(cleaned, 50).map((f) => ({ ...f, search }));
      const noteFilter = { kinds: [1, 1111], search, limit: 6 };
      const sub = ndkInstance.subscribe(
        [...recipeFilters, noteFilter] as any,
        { closeOnEose: true },
        relaySet
      );
      networkSearchSubs.push(sub);

      sub.on('event', (event: NDKEvent) => {
        if (thisVersion !== networkSearchVersion) return;
        if (isBlockedFromReads(event)) return;

        // Notes: kind-1 posts, newest-first, one snippet line each.
        if (event.kind === 1 || event.kind === 1111) {
          const snippet = previewContent(event).replace(/\s+/g, ' ').trim().slice(0, 90);
          if (!snippet || get(hiddenPosts).has(event.id)) return;
          const existing = searchResults.notes ?? [];
          if (existing.some((n) => n.id === event.id)) return;
          searchResults = {
            ...searchResults,
            notes: [...existing, { id: event.id, pubkey: event.pubkey, snippet, createdAt: event.created_at || 0 }]
              .sort((a, b) => b.createdAt - a.createdAt)
              .slice(0, 5)
          };
          return;
        }

        const recipe = recipeSearchResult(event);
        if (!recipe || searchResults.recipes.some((r) => r.naddr === recipe.naddr)) return;
        searchResults.recipes = [...searchResults.recipes, recipe].slice(0, 8);
        searchResults = searchResults;
      });

      const cleanup = () => {
        if (thisVersion !== networkSearchVersion) return;
        networkSearchVersion++;
        isNetworkSearching = false;
        if (networkSearchTimeout) { clearTimeout(networkSearchTimeout); networkSearchTimeout = null; }
        networkSearchSubs = networkSearchSubs.filter((s) => s !== sub);
      };

      sub.on('eose', cleanup);

      // Hard 5s timeout — matches Android app behaviour
      networkSearchTimeout = setTimeout(() => {
        cleanup();
        try { sub.stop(); } catch { /* ignore */ }
      }, 5000);
    }
  }

  onMount(() => {
    // Initialize empty search results
    searchResults = { tags: [], recipes: [], users: [], notes: [], note: null };

    // Recipe cache preload (and its relay subscription) is only needed by
    // the search bars; tag pickers complete from the static tag list and
    // never show recipe rows.
    if (!isTagPicker) preloadRecipes();
  });

  onDestroy(() => {
    if (searchTimeout) clearTimeout(searchTimeout);
    if (recipeSubscription) {
      recipeSubscription.stop();
      recipeSubscription = null;
    }
    cancelNetworkSearch();
  });
</script>

<div
  class="relative flex-1 print:hidden"
  bind:this={rootEl}
  on:focusin={(e) => (lastFocused = e.target instanceof HTMLElement ? e.target : null)}
  on:focusout={handleFocusOut}
>
  <form
    class="flex"
    on:submit|preventDefault={() => {
      if (tagquery.trim()) {
        // Tag pickers never navigate — the query becomes a tag, preferring
        // the first suggestion so Enter completes "mexi" to "Mexican".
        if (isTagPicker) {
          selectTag(searchResults.tags[0]?.title ?? tagquery.trim());
          return;
        }

        // If it's a note identifier, navigate directly
        if (searchResults.note) {
          selectNote(searchResults.note.id);
          return;
        }

        // In a search bar, the dropdown's pick-list is for jumping to one
        // specific thing — submitting the query means "show me posts about
        // this", so hand it to the results feed.
        if (onSubmitQuery) {
          const q = tagquery.trim();
          tagquery = '';
          searchResults = { tags: [], recipes: [], users: [], notes: [], note: null };
          showAutocomplete = false;
          onSubmitQuery(q);
          return;
        }

        // Tag pickers: select first result (priority: recipes > users > tags)
        if (searchResults.recipes.length > 0) {
          selectRecipe(searchResults.recipes[0].naddr);
          return;
        }

        if (searchResults.users.length > 0) {
          selectUser(searchResults.users[0].npub);
          return;
        }

        if (searchResults.tags.length > 0) {
          selectTag(searchResults.tags[0].title);
          return;
        }

        // Fallback: treat as tag search if no results
        action(tagquery.trim());
        tagquery = '';
        searchResults = { tags: [], recipes: [], users: [], notes: [], note: null };
      }
    }}
  >
    <div class="flex mx-0.5 items-stretch flex-grow focus-within:z-10">
      <input
        bind:this={inputEl}
        bind:value={tagquery}
        on:input={handleInputChange}
        on:focus={handleInputFocus}
        on:blur={handleInputBlur}
        class="block w-full input"
        placeholder={placeholderString}
      />
    </div>
    <input type="submit" class="hidden" />
  </form>

  {#if showAutocomplete && dropdownAvailable}
    <!--
      Section order: Users and Tags first. Typing a name is a people
      lookup first; post full-text matches buried the user rows — and on
      mobile, an iOS Safari bug (backdrop-filter on the header ancestor
      breaks touch scrolling inside this dropdown) made anything below
      the fold unreachable. Rows are capped so the priority sections fit
      without scrolling.
    -->
    <ul
      class="search-ac-list max-h-[320px] overflow-y-auto absolute top-full left-0 w-full bg-input border shadow-lg rounded-xl mt-1 z-[60]"
      style="border-color: var(--color-input-border); color: var(--color-text-primary);"
    >
      {#if searchResults.note}
        <li
          class="px-3 py-1.5 text-xs font-semibold text-caption bg-accent-gray border-b"
          style="border-color: var(--color-input-border)"
        >
          📝 Note
        </li>
        <!-- svelte-ignore a11y-click-events-have-key-events -->
        <!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
        <li
          on:click={() => selectNote(searchResults.note?.id || '')}
          class="cursor-pointer px-3 py-2 hover:bg-accent-gray"
        >
          <span class="text-sm">View note: </span>
          <span class="text-xs text-caption font-mono">{searchResults.note.id.slice(0, 24)}...</span
          >
        </li>
      {/if}

      {#if searchResults.users.length > 0}
        <li
          class="px-3 py-1.5 text-xs font-semibold text-caption bg-accent-gray border-b"
          style="border-color: var(--color-input-border)"
        >
          👤 Users
        </li>
        {#each searchResults.users.slice(0, 5) as user (user.npub)}
          <!-- svelte-ignore a11y-click-events-have-key-events -->
          <!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
          <li
            on:click={() => selectUser(user.npub)}
            class="cursor-pointer px-3 py-2 hover:bg-accent-gray flex items-center gap-2"
          >
            {#if user.picture}
              <img src={user.picture} alt="" class="w-6 h-6 rounded-full object-cover" />
            {/if}
            {user.name}
          </li>
        {/each}
      {/if}

      {#if searchResults.tags.length > 0}
        <li
          class="px-3 py-1.5 text-xs font-semibold text-caption bg-accent-gray border-b"
          style="border-color: var(--color-input-border)"
        >
          🏷️ Tags
        </li>
        {#each searchResults.tags as tag (tag.title)}
          <!-- svelte-ignore a11y-click-events-have-key-events -->
          <!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
          <li
            on:click={() => selectTag(tag.title)}
            class="cursor-pointer px-3 py-2 hover:bg-accent-gray"
          >
            {#if tag.emoji}<span>{tag.emoji} </span>{/if}
            {tag.title}
          </li>
        {/each}
      {/if}

      {#if searchResults.recipes.length > 0}
        <li
          class="px-3 py-1.5 text-xs font-semibold text-caption bg-accent-gray border-b border-t"
          style="border-color: var(--color-input-border)"
        >
          🍳 Recipes
        </li>
        {#each searchResults.recipes.slice(0, 3) as recipe (recipe.naddr)}
          <!-- svelte-ignore a11y-click-events-have-key-events -->
          <!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
          <li
            on:click={() => selectRecipe(recipe.naddr)}
            class="cursor-pointer px-3 py-2 hover:bg-accent-gray flex items-center gap-2"
          >
            {#if recipe.image}
              <img
                src={recipe.image}
                alt=""
                class="w-9 h-9 rounded-lg object-cover flex-shrink-0"
                loading="lazy"
              />
            {:else}
              <span
                class="w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0 text-base"
                style="background-color: var(--color-input-bg);"
                aria-hidden="true">🍳</span>
            {/if}
            <span class="truncate">{recipe.title}</span>
          </li>
        {/each}
      {/if}

      {#if (searchResults.notes?.length ?? 0) > 0}
        <li
          class="px-3 py-1.5 text-xs font-semibold text-caption bg-accent-gray border-b border-t"
          style="border-color: var(--color-input-border)"
        >
          📝 Notes
        </li>
        {#each searchResults.notes.slice(0, 5) as note (note.id)}
          <li>
            <button
              type="button"
              on:click={() => selectNote(note.id)}
              class="block w-full truncate text-left cursor-pointer px-3 py-2 hover:bg-accent-gray focus-visible:bg-accent-gray"
            >
              {note.snippet}
            </button>
          </li>
        {/each}
      {/if}

      {#if recipeCacheLoading}
        <li class="px-3 py-2 text-sm text-caption text-center">⏳ Loading recipes for search...</li>
      {/if}

      {#if isSearching || isNetworkSearching}
        <li class="px-3 py-2 text-sm text-caption text-center">Searching...</li>
      {/if}

      {#if !recipeCacheLoading && !isSearching && !isNetworkSearching && !searchResults.note && searchResults.tags.length === 0 && searchResults.recipes.length === 0 && searchResults.users.length === 0 && (searchResults.notes?.length ?? 0) === 0 && tagquery.length > 0}
        <li class="px-3 py-2 text-sm text-caption text-center">
          {#if isTagPicker}
            Press Enter to add "{tagquery}" as a tag
          {:else if !recipeCacheLoaded}
            ⏳ Loading recipes...
          {:else}
            No results found — try advanced search
          {/if}
        </li>
      {/if}

      {#if !isTagPicker && tagquery.trim().length > 0}
        <!-- Sticky footer row: pinned to the visible bottom of the list,
             so the hand-off to the advanced page stays reachable however
             long the results are. -->
        <li
          class="sticky bottom-0 bg-input border-t px-3 py-1.5"
          style="border-color: var(--color-input-border)"
        >
          <!-- svelte-ignore a11y-click-events-have-key-events -->
          <!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
          <button
            type="button"
            class="w-full text-left text-sm text-caption hover:text-primary transition-colors cursor-pointer"
            on:click={() => navigate(`/search/advanced?q=${encodeURIComponent(tagquery.trim())}`)}
          >
            ⚙️ Advanced search for “{tagquery.trim()}”
          </button>
        </li>
      {/if}
    </ul>
  {/if}
</div>

<style>
  /* Touch scrolling inside this dropdown is dead on iOS Safari: the
     header ancestor carries backdrop-filter, which breaks touch scrolling
     for positioned descendants. These properties restore the pan gesture;
     the row caps above keep the priority sections fitting without needing
     it at all. */
  .search-ac-list {
    -webkit-overflow-scrolling: touch;
    overscroll-behavior: contain;
    touch-action: pan-y;
  }
</style>
