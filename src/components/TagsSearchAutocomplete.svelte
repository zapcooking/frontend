<script lang="ts">
  import { afterUpdate, onMount, onDestroy } from 'svelte';
  import { goto } from '$app/navigation';
  import { page } from '$app/stores';
  import { mobileSearchOpen } from '$lib/stores/mobileSearch';
  import { recipeTags, type recipeTagSimple, RECIPE_TAGS } from '$lib/consts';
  import { ndk } from '$lib/nostr';
  import { NDKRelaySet, type NDKEvent, type NDKSubscription } from '@nostr-dev-kit/ndk';
  import { get } from 'svelte/store';
  import { searchProfiles, type SearchProfile } from '$lib/profileSearchService';
  import { parseNip19Input, isSecretKeyInput } from '$lib/nip19Input';
  import { feedCacheService } from '$lib/feedCache';
  import { isBlockedFromReads } from '$lib/reads/moderationClient';
  import { isBlockedPubkey } from '$lib/blockedAccounts';
  import { mutedPubkeys } from '$lib/muteListStore';
  import { cleanQuery, searchFor, SEARCH_OPTIONS, SEARCH_RELAY } from '$lib/nameSearch';
  import {
    recipeSearchFilters,
    recipeSearchResult,
    type RecipeSearchEvent,
    type RecipeSearchResult
  } from '$lib/recipeSearch';
  import CookName from './CookName.svelte';
  import PersonSummary from './PersonSummary.svelte';
  import RecipePhoto from './RecipePhoto.svelte';
  import SearchIcon from 'phosphor-svelte/lib/MagnifyingGlass';
  import XIcon from 'phosphor-svelte/lib/X';

  export let placeholderString: string;
  export let autofocus = false;
  export let action: (query: string) => void;
  // Global search bars pass this so submitting a keyword opens the results
  // page. Tag pickers leave it unset and keep picking the first match.
  export let onSubmitQuery: ((query: string) => void) | null = null;

  // The global search bars (Header, sidebar, MobileSearchOverlay, the results
  // page on phones) pass onSubmitQuery; tag pickers (TagsComboBox in the recipe
  // editors) don't. A tag picker only ever completes tags: no people or recipe
  // rows, no network queries, and submitting adds a tag — the recipe being
  // edited has unsaved state, so a pick must never navigate away.
  $: isTagPicker = !onSubmitQuery;

  const MAX_TAGS = 5;
  const MAX_RECIPES = 3;
  const MAX_PEOPLE = 2;
  const DEBOUNCE_MS = 300;
  // The groups below wait for the recipes, so no row moves once it is shown.
  // After this long they stop waiting, and later recipes are left out.
  const RECIPE_WAIT_MS = 1800;

  const uid = `search-${Math.random().toString(36).slice(2, 8)}`;

  let tagquery = '';
  let showAutocomplete = false;

  let inputEl: HTMLInputElement;
  let rootEl: HTMLDivElement | undefined;
  let listEl: HTMLElement | undefined;

  // Auto-focus on mount for mobile overlays where HTML autofocus is unreliable
  $: if (autofocus && inputEl) {
    inputEl.focus();
  }

  let tags: recipeTagSimple[] = [];
  let recipes: RecipeSearchResult[] = [];
  let people: SearchProfile[] = [];
  let noteId: string | null = null;
  let recipesSettled = true;
  let peopleSettled = true;

  /** The words the suggestions belong to, and a number that drops late answers to older ones. */
  let searchedFor = '';
  let generation = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let recipeTimer: ReturnType<typeof setTimeout> | undefined;
  let networkSub: NDKSubscription | undefined;

  // Recipe cache for fast client-side search
  type CachedRecipe = RecipeSearchResult & { summary: string };
  let recipeCache: CachedRecipe[] = [];
  let recipeCacheLoaded = false;
  let recipeCacheLoading = false;
  let recipeSubscription: any = null;
  // What the search relay answered earlier, so the next letter typed has
  // something to show right away.
  const foundRecipes = new Map<string, CachedRecipe>();

  function toCached(event: RecipeSearchEvent): CachedRecipe | null {
    const recipe = recipeSearchResult(event);
    const summary = event.tags.find((t) => t[0] === 'summary')?.[1] || '';
    return recipe && { ...recipe, summary };
  }

  const isHiddenPerson = (pubkey: string) =>
    get(mutedPubkeys).has(pubkey) || isBlockedPubkey(pubkey);

  // The results page's words stay in the box, also after Back or a shared link.
  let pageQuery: string | null | undefined;
  $: if (!isTagPicker) followPage($page.url);
  function followPage(url: URL) {
    const q = url.pathname === '/search' ? (url.searchParams.get('q') || '').trim() : null;
    if (q === pageQuery) return;
    const wasResults = typeof pageQuery === 'string';
    pageQuery = q;
    if (q === null && !wasResults) return;
    reset(q && !isSecretKeyInput(q) ? q : '');
  }

  function stopSearching() {
    generation++;
    clearTimeout(debounceTimer);
    clearTimeout(recipeTimer);
    try {
      networkSub?.stop();
    } catch {
      /* already closed */
    }
    networkSub = undefined;
  }

  function clearSuggestions() {
    stopSearching();
    tags = [];
    recipes = [];
    people = [];
    noteId = null;
    recipesSettled = peopleSettled = true;
    searchedFor = '';
    activeId = '';
  }

  function reset(text = '') {
    clearSuggestions();
    tagquery = text;
    showAutocomplete = false;
  }

  function handleInputChange(event: Event) {
    const input = event.target as HTMLInputElement;
    tagquery = input.value;
    runSearchFor(tagquery.trim());
  }

  const matchingTags = (query: string) =>
    recipeTags.filter((tag) => tag.title.toLowerCase().includes(query)).slice(0, MAX_TAGS);

  function runSearchFor(rawQuery: string) {
    const query = rawQuery.toLowerCase();
    clearSuggestions();

    // A mis-pasted secret key must not become a relay query: NIP-50 sends
    // the term verbatim, so one keystroke of bad luck would publish it.
    if (!query || isSecretKeyInput(rawQuery)) {
      showAutocomplete = false;
      return;
    }

    // Tag pickers complete from the static tag list only. Everything past
    // this point exists for the search bars and must not run per keystroke
    // in a tag field.
    if (isTagPicker) {
      tags = matchingTags(query);
      showAutocomplete = true;
      return;
    }

    searchedFor = rawQuery;

    // NIP-19 identifiers, with or without NIP-21's `nostr:` scheme — which
    // is the form every client's copy button produces, so it is what people
    // actually paste. Profiles and addresses have no row of their own here;
    // submitting opens them.
    const target = parseNip19Input(rawQuery);
    if (target) {
      noteId = target.kind === 'note' ? target.id : null;
      showAutocomplete = noteId !== null;
      return;
    }

    showAutocomplete = true;
    tags = matchingTags(query);
    recipesSettled = peopleSettled = false;
    addRecipes(knownRecipes(query, 'title'));

    const current = generation;
    recipeTimer = setTimeout(() => {
      if (current === generation) settleRecipes(query);
    }, RECIPE_WAIT_MS);
    debounceTimer = setTimeout(() => {
      searchPeople(query, current);
      if (!recipesSettled) searchRelayRecipes(query, current);
    }, DEBOUNCE_MS);
  }

  // A placeholder that goes away leaves its space at the end of the list, so
  // the links below it stay where they are until the words change.
  $: emptyRows =
    (recipesSettled ? MAX_RECIPES - recipes.length : 0) +
    (peopleSettled ? MAX_PEOPLE - people.length : 0);
  $: emptyHeadings =
    Number(recipesSettled && !recipes.length) + Number(peopleSettled && !people.length);
  // Only when every group is done. Posts may still match, so it promises
  // nothing about the results page.
  $: nothingToSuggest =
    open &&
    !!searchedFor &&
    !noteId &&
    recipesSettled &&
    peopleSettled &&
    !(recipes.length || tags.length || people.length)
      ? `No suggestions for “${searchedFor}”`
      : '';

  /** Adds below what is already shown; a full group is done. */
  function addRecipes(found: RecipeSearchResult[]) {
    if (recipesSettled) return;
    const fresh = found.filter(
      (r) => !isHiddenPerson(r.author) && !recipes.some((shown) => shown.naddr === r.naddr)
    );
    if (fresh.length) recipes = [...recipes, ...fresh].slice(0, MAX_RECIPES);
    if (recipes.length === MAX_RECIPES) recipesSettled = true;
  }

  function addPeople(found: SearchProfile[]) {
    const fresh = found.filter(
      (p) => !isHiddenPerson(p.pubkey) && !people.some((shown) => shown.pubkey === p.pubkey)
    );
    if (fresh.length) people = [...people, ...fresh].slice(0, MAX_PEOPLE);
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
        const map = new Map<string, CachedRecipe>();
        for (const event of cachedEvents) {
          if (isBlockedFromReads(event)) continue;
          const recipe = toCached(event);
          if (recipe && !map.has(recipe.naddr)) map.set(recipe.naddr, recipe);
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

      const tempMap = new Map<string, CachedRecipe>();

      recipeSubscription.on('event', (event: any) => {
        if (isBlockedFromReads(event)) return;
        const recipe = toCached(event);
        if (!recipe) return;
        if (!tempMap.has(recipe.naddr)) tempMap.set(recipe.naddr, recipe);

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

  /** Recipes we already have with every word in the title, or only in the summary. */
  function knownRecipes(query: string, where: 'title' | 'summary'): CachedRecipe[] {
    const words = query.split(/\s+/).filter(Boolean);
    const has = (text: string) => words.every((word) => text.toLowerCase().includes(word));
    return [...recipeCache, ...foundRecipes.values()].filter((recipe) =>
      where === 'title'
        ? has(recipe.title)
        : !has(recipe.title) && has(`${recipe.title} ${recipe.summary}`)
    );
  }

  /** No more recipes are coming. Looser matches fill what is still empty. */
  function settleRecipes(query: string) {
    addRecipes(knownRecipes(query, 'summary'));
    recipesSettled = true;
  }

  async function searchPeople(query: string, current: number) {
    const show = (found: SearchProfile[]) => {
      if (current === generation) addPeople(found);
    };
    try {
      show(await searchProfiles(query, 5, { onPartial: show }));
    } catch (e) {
      console.warn('People search failed:', e);
    } finally {
      if (current === generation) peopleSettled = true;
    }
  }

  async function searchRelayRecipes(query: string, current: number) {
    const ndkInstance = get(ndk);
    // Clean what the user typed first: key:value words and a leading dash
    // are relay instructions too.
    const cleaned = cleanQuery(query);
    if (!ndkInstance || !cleaned) {
      settleRecipes(query);
      return;
    }
    // Pre-connect so the first request doesn't miss the relay
    try {
      const relay = ndkInstance.pool.getRelay(SEARCH_RELAY, true, true);
      if (relay.connectivity?.status !== 1) await relay.connect();
    } catch {
      /* non-fatal: the wait above is bounded */
    }
    if (current !== generation) return;

    const search = searchFor(SEARCH_RELAY, cleaned);
    const sub = ndkInstance.subscribe(
      recipeSearchFilters(cleaned, 20).map((f) => ({ ...f, search })),
      SEARCH_OPTIONS,
      NDKRelaySet.fromRelayUrls([SEARCH_RELAY], ndkInstance, false)
    );
    networkSub = sub;
    sub.on('event', (event: NDKEvent) => {
      if (current !== generation || isBlockedFromReads(event)) return;
      const recipe = toCached(event);
      if (!recipe) return;
      foundRecipes.set(recipe.naddr, recipe);
      addRecipes([recipe]);
    });
    sub.on('eose', () => {
      if (current === generation) settleRecipes(query);
    });
  }

  function handleInputFocus() {
    const query = tagquery.trim();
    // Words that came from the address haven't been looked up yet.
    if (!isTagPicker && query && query !== searchedFor) runSearchFor(query);
    else showAutocomplete = tagquery.length > 0;
  }

  // Close once focus has left the widget, not just the input: the dropdown
  // holds rows that have to be reachable with Tab.
  function handleFocusOut() {
    // Delay to allow click events to propagate
    setTimeout(() => {
      if (rootEl?.contains(document.activeElement)) return;
      showAutocomplete = false;
      activeId = '';
    }, 200);
  }

  // If the focused row goes away, hand focus back to the input. The reader
  // didn't leave.
  let lastFocused: HTMLElement | null = null;
  afterUpdate(() => {
    if (!showAutocomplete || !lastFocused || lastFocused.isConnected) return;
    lastFocused = null;
    if (document.activeElement === document.body) inputEl?.focus();
  });

  // A search bar's dropdown stays open for any text, since its footer always
  // offers the results page. Two exceptions: a secret key, which must not be
  // put in a link, and a profile or address, which submitting opens.
  function offersDropdown(query: string): boolean {
    if (!query || isSecretKeyInput(query)) return false;
    const target = parseNip19Input(query);
    return !target || target.kind === 'note';
  }
  $: open =
    showAutocomplete && (isTagPicker ? tagquery.length > 0 : offersDropdown(tagquery.trim()));

  // --- Keyboard ---------------------------------------------------------------
  // Arrow keys mark a row while typing goes on; Tab moves to the rows
  // themselves. Enter opens either.
  let activeId = '';

  /** Rows that can be chosen, top to bottom; not those still waiting, which are hidden. */
  const options = () =>
    [...(listEl?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])].filter(
      (el) => !el.closest('.waiting')
    );

  function handleKeydown(event: KeyboardEvent) {
    if (isTagPicker || event.isComposing) return;
    const onRow = event.target instanceof HTMLElement && event.target.getAttribute('role') === 'option';
    if (event.target !== inputEl && !onRow) return;

    if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      inputEl.focus();
      showAutocomplete = false;
      activeId = '';
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) {
        handleInputFocus();
        return;
      }
      const rows = options();
      const at = rows.findIndex((el) => el.id === activeId);
      const step = event.key === 'ArrowDown' ? 1 : -1;
      // One step past either end is the input again.
      const next = at < 0 && step < 0 ? rows.length - 1 : at + step;
      const row = rows[next];
      activeId = row?.id ?? '';
      if (onRow) (row ?? inputEl).focus();
      else row?.scrollIntoView?.({ block: 'nearest' });
    } else if (event.key === 'Enter' && !onRow && open && activeId) {
      const row = options().find((el) => el.id === activeId);
      if (!row) return;
      event.preventDefault();
      row.click();
    }
  }

  // --- Room above the keyboard ------------------------------------------------
  const FULL_HEIGHT = 480;
  let roomBelow = FULL_HEIGHT;
  function measure() {
    if (!open || !inputEl) return;
    const view = window.visualViewport;
    const bottom = view ? view.offsetTop + view.height : window.innerHeight;
    roomBelow = Math.min(
      FULL_HEIGHT,
      Math.max(160, bottom - inputEl.getBoundingClientRect().bottom - 12)
    );
  }
  $: if (open && inputEl) measure();

  // --- Choosing something -----------------------------------------------------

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

  /** Rows are real links, so opening one in a new tab works as it does anywhere. */
  function follow(event: MouseEvent, path: string) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigate(path);
    reset(pageQuery ?? '');
  }

  function selectTag(title: string) {
    action(title);
    reset();
  }

  function submit() {
    const query = tagquery.trim();
    if (!query) return;

    // Tag pickers never navigate — the query becomes a tag, preferring
    // the first suggestion so Enter completes "mexi" to "Mexican".
    if (!onSubmitQuery) {
      selectTag(tags[0]?.title ?? query);
      return;
    }

    // Search words stay in the box. A pasted link or a secret key doesn't.
    const isWords = !parseNip19Input(query) && !isSecretKeyInput(query);
    reset(isWords ? query : '');
    onSubmitQuery(query);
  }

  function clearSearch() {
    reset();
    inputEl.focus();
  }

  onMount(() => {
    // The recipe cache (and its relay subscription) is only needed by the
    // search bars; tag pickers never show recipe rows.
    if (!isTagPicker) preloadRecipes();
    const view = window.visualViewport;
    view?.addEventListener('resize', measure);
    view?.addEventListener('scroll', measure);
    return () => {
      view?.removeEventListener('resize', measure);
      view?.removeEventListener('scroll', measure);
    };
  });

  onDestroy(() => {
    stopSearching();
    recipeSubscription?.stop();
    recipeSubscription = null;
  });
</script>

<svelte:window on:resize={measure} />

<!-- svelte-ignore a11y-no-static-element-interactions -->
<div
  class="relative flex-1 print:hidden"
  bind:this={rootEl}
  on:focusin={(e) => (lastFocused = e.target instanceof HTMLElement ? e.target : null)}
  on:focusout={handleFocusOut}
  on:keydown={handleKeydown}
>
  <form class="flex" on:submit|preventDefault={submit}>
    <div class="relative flex mx-0.5 items-stretch flex-grow focus-within:z-10">
      {#if isTagPicker}
        <input
          bind:this={inputEl}
          bind:value={tagquery}
          on:input={handleInputChange}
          on:focus={handleInputFocus}
          class="block w-full input"
          placeholder={placeholderString}
        />
      {:else}
        <span class="search-icon" aria-hidden="true"><SearchIcon size={18} /></span>
        <input
          bind:this={inputEl}
          bind:value={tagquery}
          on:input={handleInputChange}
          on:focus={handleInputFocus}
          class="block w-full input search-input"
          placeholder={placeholderString}
          aria-label={placeholderString}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls="{uid}-list"
          aria-activedescendant={open && activeId ? activeId : undefined}
          autocomplete="off"
          enterkeyhint="search"
        />
        {#if tagquery}
          <button type="button" class="clear" aria-label="Clear search" on:click={clearSearch}>
            <XIcon size={16} weight="bold" />
          </button>
        {/if}
      {/if}
    </div>
    <input type="submit" class="hidden" />
  </form>

  {#if !isTagPicker}
    <!-- Always there, so screen readers announce the text when it comes. -->
    <div role="status" class="sr-only">{nothingToSuggest}</div>
  {/if}

  {#if open && isTagPicker}
    <ul
      class="search-ac-list max-h-[320px] overflow-y-auto absolute top-full left-0 w-full bg-input border shadow-lg rounded-xl mt-1 z-[60]"
      style="border-color: var(--color-input-border); color: var(--color-text-primary);"
    >
      {#if tags.length > 0}
        <li
          class="px-3 py-1.5 text-xs font-semibold text-caption bg-accent-gray border-b"
          style="border-color: var(--color-input-border)"
        >
          🏷️ Tags
        </li>
        {#each tags as tag (tag.title)}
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
      {:else}
        <li class="px-3 py-2 text-sm text-caption text-center">
          Press Enter to add "{tagquery}" as a tag
        </li>
      {/if}
    </ul>
  {:else if open}
    <!-- Pressing a row must not take focus from the input: the blur would
         close the list under a slow click. -->
    <!-- svelte-ignore a11y-interactive-supports-focus -->
    <div
      bind:this={listEl}
      id="{uid}-list"
      class="panel"
      role="listbox"
      aria-label="Suggestions"
      style="max-height: {roomBelow}px;"
      on:mousedown|preventDefault
      on:focusin={(e) => {
        if (e.target instanceof HTMLElement && e.target.id) activeId = e.target.id;
      }}
    >
      <div class="rows search-ac-list">
        {#if noteId}
          {@const id = `${uid}-note`}
          <div role="group" aria-label="Note">
            <a
              {id}
              href="/{noteId}"
              role="option"
              aria-selected={activeId === id}
              class="row"
              on:click={(e) => follow(e, `/${noteId}`)}
            >
              <span class="text-sm">View note</span>
              <span class="truncate text-xs font-mono" style="color: var(--color-caption);"
                >{noteId.slice(0, 24)}…</span
              >
            </a>
          </div>
        {/if}

        {#if recipes.length > 0 || !recipesSettled}
          <div role="group" aria-labelledby="{uid}-recipes">
            <div id="{uid}-recipes" class="heading">Recipes</div>
            {#each recipes as recipe (recipe.naddr)}
              {@const id = `${uid}-${recipe.naddr}`}
              <a
                {id}
                href="/recipe/{recipe.naddr}"
                role="option"
                aria-selected={activeId === id}
                class="row"
                on:click={(e) => follow(e, `/recipe/${recipe.naddr}`)}
              >
                <RecipePhoto
                  src={recipe.image}
                  width={40}
                  className="w-10 h-10 rounded-lg flex-shrink-0"
                />
                <span class="min-w-0">
                  <span class="block truncate text-sm font-medium">{recipe.title}</span>
                  <CookName pubkey={recipe.author} />
                </span>
              </a>
            {/each}
            {#if !recipesSettled}
              {#each Array(MAX_RECIPES - recipes.length) as _}
                <div class="row" aria-hidden="true">
                  <span class="bone w-10 h-10 rounded-lg flex-shrink-0"></span>
                  <span class="bone h-4 w-2/3 rounded"></span>
                </div>
              {/each}
            {/if}
          </div>
        {/if}

        <!-- Takes up its space from the start, but shows only once the recipes
             above can no longer push it down. -->
        <div class:waiting={!recipesSettled}>
          {#if tags.length > 0}
            <div role="group" aria-labelledby="{uid}-tags">
              <div id="{uid}-tags" class="heading">Tags</div>
              <div class="pills">
                {#each tags as tag (tag.title)}
                  {@const id = `${uid}-tag-${tag.title.replace(/\W+/g, '-')}`}
                  <button
                    {id}
                    type="button"
                    role="option"
                    aria-selected={activeId === id}
                    class="pill"
                    on:click={() => selectTag(tag.title)}
                  >
                    {#if tag.emoji}<span aria-hidden="true">{tag.emoji}</span>{/if}
                    {tag.title}
                  </button>
                {/each}
              </div>
            </div>
          {/if}

          {#if people.length > 0 || !peopleSettled}
            <div role="group" aria-labelledby="{uid}-people">
              <div id="{uid}-people" class="heading">People</div>
              {#each people as person (person.pubkey)}
                {@const id = `${uid}-${person.pubkey}`}
                <a
                  {id}
                  href="/user/{person.npub}"
                  role="option"
                  aria-selected={activeId === id}
                  class="row"
                  on:click={(e) => follow(e, `/user/${person.npub}`)}
                >
                  <PersonSummary {person} />
                </a>
              {/each}
              {#if !peopleSettled}
                {#each Array(MAX_PEOPLE - people.length) as _}
                  <div class="row" aria-hidden="true">
                    <span class="bone w-10 h-10 rounded-full flex-shrink-0"></span>
                    <span class="bone h-4 w-1/2 rounded"></span>
                  </div>
                {/each}
              {/if}
            </div>
          {/if}
        </div>

        {#if !noteId}
          <div
            class="spare"
            style="--rows: {emptyRows}; --headings: {emptyHeadings};"
            aria-hidden="true"
          >
            {#if nothingToSuggest}
              <p class="nothing">{nothingToSuggest}</p>
            {/if}
          </div>
        {/if}
      </div>

      <!-- Below the scrolling rows, so it is always in reach. -->
      <div class="footer">
        {#if !noteId}
          <button
            id="{uid}-all"
            type="button"
            role="option"
            aria-selected={activeId === `${uid}-all`}
            class="all"
            on:click={submit}
          >
            <span class="truncate">See all results for “{tagquery.trim()}”</span>
            <span aria-hidden="true">→</span>
          </button>
        {/if}
        <a
          id="{uid}-advanced"
          href="/search/advanced?q={encodeURIComponent(tagquery.trim())}"
          role="option"
          aria-selected={activeId === `${uid}-advanced`}
          class="advanced"
          on:click={(e) => follow(e, `/search/advanced?q=${encodeURIComponent(tagquery.trim())}`)}
        >
          Advanced
        </a>
      </div>
    </div>
  {/if}
</div>

<style>
  .search-ac-list {
    -webkit-overflow-scrolling: touch;
    overscroll-behavior: contain;
    touch-action: pan-y;
  }

  .search-input {
    padding-left: 2.5rem;
    padding-right: 2.75rem;
  }

  .search-input:focus {
    border-color: var(--color-primary);
    /* With the border, a 2px outline. */
    box-shadow: inset 0 0 0 1px var(--color-primary) !important;
  }

  .search-icon {
    position: absolute;
    left: 0.875rem;
    top: 0;
    bottom: 0;
    display: flex;
    align-items: center;
    color: var(--color-caption);
    pointer-events: none;
  }

  .clear {
    position: absolute;
    right: 0;
    top: 50%;
    display: flex;
    width: 44px;
    height: 44px;
    align-items: center;
    justify-content: center;
    transform: translateY(-50%);
    border-radius: 0.75rem;
    color: var(--color-caption);
    cursor: pointer;
  }

  .clear:hover {
    color: var(--color-text-primary);
  }

  .panel {
    --row: 56px;
    --heading: calc(1.75rem + 1px);
    position: absolute;
    top: 100%;
    left: 0;
    z-index: 60;
    display: flex;
    width: 100%;
    flex-direction: column;
    overflow: hidden;
    margin-top: 0.25rem;
    border: 1px solid var(--color-input-border);
    border-radius: 0.75rem;
    background-color: var(--color-bg-primary);
    color: var(--color-text-primary);
    box-shadow: 0 10px 20px -5px rgb(0 0 0 / 0.2);
  }

  .rows {
    min-height: 0;
    flex: 1 1 auto;
    overflow-y: auto;
  }

  .waiting {
    visibility: hidden;
  }

  .spare {
    height: calc(var(--rows) * var(--row) + var(--headings) * var(--heading));
  }

  .nothing {
    padding: 0.75rem;
    color: var(--color-caption);
    font-size: 0.875rem;
    overflow-wrap: anywhere;
  }

  .heading {
    height: var(--heading);
    padding: 0.375rem 0.75rem;
    border-bottom: 1px solid var(--color-input-border);
    background-color: var(--color-bg-secondary);
    color: var(--color-caption);
    font-size: 0.75rem;
    font-weight: 600;
    line-height: 1rem;
  }

  .row {
    display: flex;
    height: var(--row);
    align-items: center;
    gap: 0.75rem;
    padding: 0 0.75rem;
    cursor: pointer;
  }

  .pills {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    padding: 0.5rem 0.75rem;
  }

  .pill {
    display: inline-flex;
    min-height: 36px;
    align-items: center;
    gap: 0.375rem;
    padding: 0 0.75rem;
    border: 1px solid color-mix(in srgb, var(--color-primary) 28%, transparent);
    border-radius: 9999px;
    background-color: var(--color-hashtag-bg);
    color: var(--color-auth-link);
    font-size: 0.875rem;
    font-weight: 500;
    cursor: pointer;
  }

  .footer {
    display: flex;
    flex: none;
    min-height: 44px;
    align-items: stretch;
    justify-content: space-between;
    border-top: 1px solid var(--color-input-border);
    background-color: var(--color-bg-secondary);
    font-size: 0.875rem;
  }

  .all,
  .advanced {
    display: flex;
    align-items: center;
    padding: 0 0.75rem;
    cursor: pointer;
  }

  .all {
    min-width: 0;
    flex: 1 1 auto;
    gap: 0.25rem;
    color: var(--color-auth-link);
    font-weight: 600;
    text-align: left;
  }

  .advanced {
    flex: none;
    margin-left: auto;
    color: var(--color-caption);
  }

  .row[role='option']:hover,
  .row[aria-selected='true'],
  .all:hover,
  .all[aria-selected='true'],
  .advanced:hover,
  .advanced[aria-selected='true'] {
    background-color: var(--color-selected-bg);
  }

  .pill[aria-selected='true'] {
    border-color: var(--color-primary);
    box-shadow: 0 0 0 1px var(--color-primary);
  }

  .panel [role='option']:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: -2px;
  }

  .clear:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: -4px;
  }

  .bone {
    display: block;
    background-color: var(--color-input-bg);
  }
</style>
