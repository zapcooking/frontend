<script lang="ts">
  import { page } from '$app/stores';
  import { afterNavigate, goto } from '$app/navigation';
  import { browser } from '$app/environment';
  import { onDestroy, tick } from 'svelte';
  import { nip19 } from 'nostr-tools';
  import { ndk } from '$lib/nostr';
  import { mutedPubkeys } from '$lib/muteListStore';
  import { hiddenPosts } from '$lib/deletedPosts';
  import { NDKRelaySet, type NDKEvent, type NDKSubscription } from '@nostr-dev-kit/ndk';
  import { cleanQuery, searchFor, SEARCH_RELAY } from '$lib/nameSearch';
  import { isHiddenRecipeEvent } from '$lib/consts';
  import { isBlockedFromReads } from '$lib/reads/moderationClient';
  import { createRecipeSearch, type RecipeSearchResult } from '$lib/recipeSearch';
  import { searchProfiles, type SearchProfile } from '$lib/profileSearchService';
  import { hiddenListChanges, isBlockedPubkey } from '$lib/blockedAccounts';
  import { openSearch, openTag } from '$lib/searchNav';
  import { isHumanReadablePostContent } from '$lib/postContentReadability';
  import { parseNip19Input, isSecretKeyInput } from '$lib/nip19Input';
  import { eventPath } from '$lib/utils/eventUrl';
  import { rememberNote } from '$lib/shownNotes';
  import Avatar from '../../components/Avatar.svelte';
  import CustomName from '../../components/CustomName.svelte';
  import NoteContent from '../../components/NoteContent.svelte';
  import PollDisplay from '../../components/PollDisplay.svelte';
  import CookName from '../../components/CookName.svelte';
  import PersonSummary from '../../components/PersonSummary.svelte';
  import RecipePhoto from '../../components/RecipePhoto.svelte';
  import TagsSearchAutocomplete from '../../components/TagsSearchAutocomplete.svelte';

  import ArrowLeftIcon from 'phosphor-svelte/lib/ArrowLeft';
  import WarningIcon from 'phosphor-svelte/lib/Warning';

  // NIP-50 full-text search relays (same pair the header dropdown uses;
  // both verified answering {kinds:[1], search} REQs).
  const SEARCH_RELAYS = [SEARCH_RELAY];
  const RESULT_LIMIT = 100;
  const RECIPE_LIMIT = 100;
  const PEOPLE_LIMIT = 20;
  const RECIPE_PAGE = 12;
  const SEARCH_TIMEOUT_MS = 6000;

  $: query = ($page.url.searchParams.get('q') || '').trim();

  // ── Posts (NIP-50 kind 1/1068) ─────────────────────────────────────
  let results: NDKEvent[] = [];
  let loading = false;
  let postsFailed = false;
  let searchedFor = '';
  let subs: NDKSubscription[] = [];
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  const seen = new Set<string>();

  // Batch arrivals into one store update per frame-ish window — a relay
  // can dump dozens of events in one burst.
  let pending: NDKEvent[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  function flushPending() {
    flushTimer = null;
    if (pending.length === 0) return;
    // Two relays fanned in answer out of order — keep the feed newest-first.
    // Brainstorm ignores limit for short and prefix queries: cap client-side.
    results = [...results, ...pending]
      .sort((a, b) => (b.created_at || 0) - (a.created_at || 0))
      .slice(0, RESULT_LIMIT);
    pending = [];
  }

  function stopSearch() {
    for (const s of subs) {
      try {
        s.stop();
      } catch {
        /* repeated stop can throw */
      }
    }
    subs = [];
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
      timeoutHandle = null;
    }
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    pending = [];
  }

  async function preconnectRelays() {
    await Promise.all(
      SEARCH_RELAYS.map(async (url) => {
        try {
          const relay = $ndk.pool.getRelay(url, true, true);
          if (relay.connectivity?.status !== 1) await relay.connect();
        } catch {
          /* one relay being down shouldn't kill the search */
        }
      })
    );
  }

  async function runSearch(q: string) {
    stopSearch();
    seen.clear();
    results = [];
    pending = [];
    searchedFor = q;
    loading = false;
    postsFailed = false;
    if (!q || !$ndk) return;

    loading = true;

    await preconnectRelays();
    if (searchedFor !== q) return; // superseded by a newer query

    // One subscription per relay: the Brainstorm filter carries the
    // observer token, the other relay's must not (it would match the
    // token as literal words). Clean what was typed for both.
    const cleaned = cleanQuery(q);
    if (!cleaned) {
      loading = false;
      return;
    }
    try {
      // Relays that haven't finished. One that never does is a failure, not an
      // empty answer; what it did send stays.
      let waiting = SEARCH_RELAYS.length;
      const finish = (timedOut = false) => {
        if (searchedFor !== q || !loading) return;
        if (!timedOut && --waiting > 0) return;
        postsFailed = timedOut;
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        flushPending();
        loading = false;
        if (timeoutHandle) clearTimeout(timeoutHandle);
        timeoutHandle = null;
      };
      for (const url of SEARCH_RELAYS) {
        const relaySet = NDKRelaySet.fromRelayUrls([url], $ndk, false);
        const filter = {
          kinds: [1, 1068, 1111] as any,
          search: searchFor(url, cleaned),
          limit: RESULT_LIMIT
        };
        const s = $ndk.subscribe(filter, { closeOnEose: true, groupable: false }, relaySet);
        subs.push(s);

        s.on('event', (event: NDKEvent) => {
          if (searchedFor !== q) return;
          if (!event.id || seen.has(event.id)) return;
          if (isHiddenRecipeEvent(event) || isBlockedFromReads(event)) return;
          // Polls carry their question in content; everything else must
          // read as prose — search relays index JSON payloads and data
          // walls that render as garbage otherwise.
          if (event.kind !== 1068 && !isHumanReadablePostContent(event.content)) return;
          seen.add(event.id);
          pending.push(event);
          if (flushTimer === null) {
            flushTimer = setTimeout(flushPending, 150);
          }
        });

        s.on('eose', () => finish());
      }

      timeoutHandle = setTimeout(() => finish(true), SEARCH_TIMEOUT_MS);
    } catch {
      loading = false;
      postsFailed = true;
    }
  }

  // ── Users (Primal-backed profile search) ───────────────────────────
  let userResults: SearchProfile[] = [];
  let usersLoading = false;

  let usersFailed = false;
  let userSearch = 0;

  async function runUserSearch(q: string, retry = false) {
    const current = ++userSearch;
    userResults = [];
    usersFailed = false;
    usersLoading = !!q;
    if (!q) return;
    let failed = false;
    let found: SearchProfile[] = [];
    try {
      found = await searchProfiles(q, PEOPLE_LIMIT, { retry, onFailed: () => (failed = true) });
    } catch {
      failed = true;
    }
    if (current !== userSearch) return; // superseded by a newer query
    userResults = found;
    usersFailed = failed;
    usersLoading = false;
  }

  // ── Recipes: tagged recipe events only, never general long-form articles ──
  let recipeResults: RecipeSearchResult[] = [];
  let recipesLoading = false;
  let recipesFailed = false;
  let recipesShown = RECIPE_PAGE;
  $: if (query) recipesShown = RECIPE_PAGE;
  const recipeSearch = createRecipeSearch<NDKEvent>({
    connect: preconnectRelays,
    subscribe: (filters, onEvent, onComplete) => {
      const relaySet = NDKRelaySet.fromRelayUrls(SEARCH_RELAYS, $ndk, false);
      // The relay refuses a search that names no observer.
      const observed = filters.map((f) => ({ ...f, search: searchFor(SEARCH_RELAY, f.search ?? '') }));
      const subscription = $ndk.subscribe(observed, { closeOnEose: true, groupable: false }, relaySet);
      subscription.on('event', onEvent);
      subscription.on('eose', onComplete);
      return subscription;
    },
    isBlocked: isBlockedFromReads,
    onResults: (results) => { recipeResults = results; },
    onLoading: (loading) => { recipesLoading = loading; },
    onFailed: (failed) => { recipesFailed = failed; },
    limit: RECIPE_LIMIT,
    timeoutMs: SEARCH_TIMEOUT_MS
  });

  // All three searches run again when the words change, also through Back and
  // Forward. In a function, so a tab switch (only `type` changes) doesn't.
  $: if (browser) search(query);

  function search(q: string) {
    // An identifier that reached this page — pasted into the results page's
    // own box, or arriving in a shared link — names one thing, so searching
    // for its text would be answering a question nobody asked. It is sent
    // where it points instead, replacing the history entry so Back goes to
    // where the reader came from rather than to a search that never ran.
    const target = parseNip19Input(q);
    if (target) {
      goto(target.path, { replaceState: true });
    } else if (isSecretKeyInput(q)) {
      // Never hand a secret key to the relays: NIP-50 sends the term
      // verbatim, so running this search would publish it. Also scrub it
      // from the address bar and this history entry, keeping the other
      // params (e.g. `type`) so the page is otherwise unchanged.
      searchedFor = '';
      stopSearch();
      runUserSearch('');
      recipeSearch.stop();
      const params = new URLSearchParams($page.url.searchParams);
      params.delete('q');
      const rest = params.toString();
      goto(`/search${rest ? `?${rest}` : ''}`, {
        replaceState: true,
        keepFocus: true,
        noScroll: true
      });
    } else {
      runSearch(q);
      runUserSearch(q);
      recipeSearch.run(cleanQuery(q)); // an empty query asks nothing
    }
  }

  onDestroy(() => {
    searchedFor = ''; // a search still connecting must not subscribe
    userSearch++;
    stopSearch();
    recipeSearch.stop();
  });

  function formatTimeAgo(timestamp: number): string {
    const seconds = Math.floor(Date.now() / 1000 - timestamp);
    if (seconds < 60) return 'now';
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h`;
    const days = Math.floor(hours / 24);
    if (days < 30) return `${days}d`;
    const date = new Date(timestamp * 1000);
    return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  // ── What is shown ──────────────────────────────────────────────────
  $: visibleResults = results.filter(
    (e) => !$mutedPubkeys.has(e.author?.hexpubkey || e.pubkey) && !$hiddenPosts.has(e.id)
  );
  const notHidden = (pubkey: string, muted: Set<string>, _changes: number) =>
    !muted.has(pubkey) && !isBlockedPubkey(pubkey);
  $: visibleRecipes = recipeResults.filter((r) =>
    notHidden(r.author, $mutedPubkeys, $hiddenListChanges)
  );
  $: visiblePeople = userResults.filter((p) =>
    notHidden(p.pubkey, $mutedPubkeys, $hiddenListChanges)
  );

  const TABS = ['recipes', 'people', 'posts'] as const;
  type Tab = (typeof TABS)[number];
  const TITLES: Record<Tab, string> = { recipes: 'Recipes', people: 'People', posts: 'Posts' };

  interface Group {
    count: number;
    /** The count as shown: with a plus when there may be more than we asked for. */
    label: string;
    loading: boolean;
    failed: boolean;
  }
  const group = (count: number, asked: boolean, loading: boolean, failed: boolean): Group => ({
    count,
    label: loading ? '…' : failed && !count ? '' : `${count}${asked && count ? '+' : ''}`,
    loading,
    failed
  });
  let groups: Record<Tab, Group>;
  $: groups = {
    recipes: group(
      visibleRecipes.length,
      recipeResults.length >= RECIPE_LIMIT,
      recipesLoading,
      recipesFailed
    ),
    people: group(
      visiblePeople.length,
      userResults.length >= PEOPLE_LIMIT,
      usersLoading,
      usersFailed
    ),
    posts: group(visibleResults.length, results.length >= RESULT_LIMIT, loading, postsFailed)
  };

  // `notes` is the older name for posts, still in shared links.
  const tabOf = (type: string | null): Tab =>
    type === 'notes' ? 'posts' : (TABS.find((t) => t === type) ?? 'recipes');
  $: tab = tabOf($page.url.searchParams.get('type'));
  $: shown = groups[tab];

  function statusText(t: Tab, g: Group): string {
    if (g.failed) return `We couldn't load ${t}. Check your connection and try again.`;
    if (g.count) return '';
    if (g.loading) return `Looking for ${t}…`;
    const hint = t === 'recipes' ? ' Check the spelling or try one ingredient.' : '';
    return `No ${t} found for “${query}”.${hint}`;
  }
  $: isEmpty = !shown.loading && !shown.failed && shown.count === 0;
  // Other groups with matches, offered when there are no recipes.
  $: others =
    tab === 'recipes' && isEmpty ? TABS.filter((t) => t !== 'recipes' && groups[t].count > 0) : [];

  let heading: HTMLElement;
  let status: HTMLElement;
  let panel: HTMLElement;
  const tabEls: Partial<Record<Tab, HTMLButtonElement>> = {};
  let switchingTab = false;

  // Changes the address only, so nothing is searched again. It replaces the
  // history entry: Back leaves the search instead of walking through the tabs.
  async function showTab(next: Tab) {
    if (next !== tab) {
      const params = new URLSearchParams($page.url.searchParams);
      if (next === 'recipes') params.delete('type');
      else params.set('type', next);
      switchingTab = true;
      try {
        await goto(`/search?${params}`, { replaceState: true, keepFocus: true, noScroll: true });
      } finally {
        switchingTab = false;
      }
      await tick();
    }
    tabEls[next]?.focus();
  }

  function handleTabKey(event: KeyboardEvent) {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    showTab(TABS[(TABS.indexOf(tab) + step + TABS.length) % TABS.length]);
  }

  async function showMoreRecipes() {
    const first = recipesShown;
    recipesShown += RECIPE_PAGE;
    await tick();
    panel.querySelectorAll<HTMLElement>('.card')[first]?.focus({ preventScroll: true });
  }

  function tryAgain() {
    if (tab === 'recipes') recipeSearch.run(cleanQuery(query));
    else if (tab === 'people') runUserSearch(query, true);
    else runSearch(query);
    status.focus();
  }

  // A new search starts reading at its title. Back and a fresh page load don't.
  afterNavigate(({ type }) => {
    if (type === 'goto' && !switchingTab && query) heading?.focus({ preventScroll: true });
  });
</script>

<svelte:head>
  <title>{query ? `"${query}" — search` : 'Search'} - zap.cooking</title>
  <meta name="robots" content="noindex" />
</svelte:head>

<div class="max-w-5xl w-full">
  <!-- On phones the header has no search box, so the words live here. -->
  <div class="flex items-center gap-1 mb-4 sm:hidden">
    <a href="/" class="back-arrow" aria-label="Back"><ArrowLeftIcon size={20} weight="bold" /></a>
    <TagsSearchAutocomplete
      placeholderString="Search recipes, tags, or people"
      action={openTag}
      onSubmitQuery={openSearch}
    />
  </div>
  <a
    href="/"
    class="hidden sm:inline-flex items-center gap-1.5 text-sm font-medium mt-4 mb-2 hover:opacity-80"
    style="color: var(--color-text-secondary);"
  >
    <ArrowLeftIcon size={16} weight="bold" />
    <span>Back</span>
  </a>

  <div class="flex items-baseline justify-between gap-3 mb-3">
    <h1
      bind:this={heading}
      tabindex="-1"
      class="min-w-0 text-xl font-bold break-words focus:outline-none"
      style="color: var(--color-text-primary);"
    >
      {query ? `Results for “${query}”` : 'Search'}
    </h1>
    <a
      href="/search/advanced{query ? `?q=${encodeURIComponent(query)}` : ''}"
      class="flex-shrink-0 py-2 text-sm font-medium hover:underline"
      style="color: var(--color-text-caption);"
    >
      Advanced
    </a>
  </div>

  {#if query}
    <div class="tabs" role="tablist" aria-label="Search results">
      {#each TABS as t (t)}
        <button
          bind:this={tabEls[t]}
          type="button"
          role="tab"
          id="search-tab-{t}"
          aria-selected={tab === t}
          aria-controls="search-panel"
          tabindex={tab === t ? 0 : -1}
          class="tab"
          on:click={() => showTab(t)}
          on:keydown={handleTabKey}
        >
          {TITLES[t]}
          {#if groups[t].label}<span class="count">{groups[t].label}</span>{/if}
        </button>
      {/each}
    </div>

    <div
      bind:this={panel}
      id="search-panel"
      role="tabpanel"
      aria-labelledby="search-tab-{tab}"
      class="flex flex-col"
    >
      <!-- One box for loading, empty and failed, so screen readers hear each
           change. Below results that did arrive, above everything else. -->
      <div class:warning={shown.failed} class:order-last={shown.count > 0} class="notice">
        <div class="flex items-start gap-2">
          {#if shown.failed}
            <span class="flex-shrink-0 mt-0.5" style="color: var(--color-warning);">
              <WarningIcon size={18} weight="bold" />
            </span>
          {/if}
          <p bind:this={status} role="status" tabindex="-1" class="status">
            {statusText(tab, shown)}
          </p>
        </div>
        {#if shown.failed}
          <button type="button" class="outlined mt-3" on:click={tryAgain}>Try again</button>
        {:else if others.length > 0}
          <div class="flex flex-wrap gap-2 mt-3">
            {#each others as t (t)}
              <button type="button" class="outlined" on:click={() => showTab(t)}>
                See {t} ({groups[t].count}{groups[t].label.endsWith('+') ? '+' : ''})
              </button>
            {/each}
          </div>
        {/if}
      </div>

      {#if tab === 'recipes'}
        {#if shown.count > 0}
          <div class="cards">
            {#each visibleRecipes.slice(0, recipesShown) as recipe (recipe.naddr)}
              <a href="/recipe/{recipe.naddr}" class="card">
                <RecipePhoto src={recipe.image} width={320} className="w-full aspect-[4/3] text-3xl block" />
                <span class="block px-3 py-2.5">
                  <span class="card-title">{recipe.title}</span>
                  <CookName pubkey={recipe.author} />
                </span>
              </a>
            {/each}
          </div>
          {#if visibleRecipes.length > recipesShown}
            <button type="button" class="outlined more" on:click={showMoreRecipes}>
              Show more recipes
            </button>
          {/if}
        {:else if shown.loading}
          <div class="cards" aria-hidden="true">
            {#each Array(6) as _}
              <div class="card">
                <div class="w-full aspect-[4/3] bone"></div>
                <div class="px-3 py-2.5"><div class="card-title bone rounded"></div></div>
              </div>
            {/each}
          </div>
        {/if}
      {:else if tab === 'people'}
        {#if shown.count > 0}
          <ul class="people">
            {#each visiblePeople as person (person.pubkey)}
              <li><a href="/user/{person.npub}" class="person"><PersonSummary {person} /></a></li>
            {/each}
          </ul>
        {:else if shown.loading}
          <div class="people" aria-hidden="true">
            {#each Array(6) as _}
              <div class="person">
                <span class="w-10 h-10 rounded-full bone"></span>
                <span class="h-4 w-1/3 rounded bone"></span>
              </div>
            {/each}
          </div>
        {/if}
      {:else if shown.count > 0}
        <div class="flex flex-col gap-4 max-w-2xl">
          {#each visibleResults as post (post.id)}
            <article
              class="rounded-2xl border p-4 transition-colors"
              style="border-color: var(--color-input-border); background-color: var(--color-bg-secondary);"
            >
              <div class="flex items-center justify-between gap-3 mb-2">
                <div class="flex items-center gap-3 min-w-0">
                  <a
                    href="/user/{nip19.npubEncode(post.author?.hexpubkey || post.pubkey)}"
                    class="flex-shrink-0"
                  >
                    <Avatar pubkey={post.author?.hexpubkey || post.pubkey} size={36} interactive={false} />
                  </a>
                  <div class="flex items-center gap-2 min-w-0">
                    <a
                      href="/user/{nip19.npubEncode(post.author?.hexpubkey || post.pubkey)}"
                      class="font-semibold text-sm truncate hover:underline"
                      style="color: var(--color-text-primary);"
                    >
                      <CustomName pubkey={post.author?.hexpubkey || post.pubkey} />
                    </a>
                    <a
                      href={eventPath(post)}
                      on:click={() => rememberNote(post)}
                      class="text-xs whitespace-nowrap hover:underline"
                      style="color: var(--color-caption);"
                      aria-label="Open note"
                    >
                      {post.created_at ? formatTimeAgo(post.created_at) : 'Open'}
                    </a>
                  </div>
                </div>
              </div>
              <div
                class="leading-normal text-[14px]"
                style="color: var(--color-text-primary);"
              >
                {#if post.kind === 1068}
                  <PollDisplay event={post} />
                {:else}
                  <NoteContent content={post.content} event={post} showNostrEmbeds={false} />
                {/if}
              </div>
            </article>
          {/each}
        </div>
      {:else if shown.loading}
        <div class="flex flex-col gap-4 max-w-2xl" aria-hidden="true">
          {#each Array(3) as _}<div class="h-32 rounded-2xl bone"></div>{/each}
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .back-arrow {
    display: flex;
    width: 44px;
    height: 44px;
    flex: none;
    align-items: center;
    justify-content: center;
    margin-left: -0.75rem;
    color: var(--color-text-primary);
  }

  .tabs {
    display: flex;
    margin-bottom: 1rem;
    border-bottom: 1px solid var(--color-input-border);
  }

  .tab {
    display: flex;
    min-height: 44px;
    flex: 1 1 0;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    margin-bottom: -1px;
    padding: 0 0.5rem;
    border-bottom: 2px solid transparent;
    color: var(--color-caption);
    font-size: 0.9375rem;
    font-weight: 500;
    cursor: pointer;
  }

  .tab[aria-selected='true'] {
    border-bottom-color: var(--color-primary);
    color: var(--color-text-primary);
    font-weight: 600;
  }

  .count {
    padding: 0 0.5rem;
    border-radius: 9999px;
    background-color: var(--color-input-bg);
    color: var(--color-text-primary);
    font-size: 0.75rem;
    line-height: 1.25rem;
  }

  /* Three tabs with "100+" each still fit at 320px. */
  @media (max-width: 379.98px) {
    .tab {
      gap: 0.25rem;
      padding: 0 0.25rem;
      font-size: 0.875rem;
    }

    .count {
      padding: 0 0.375rem;
    }
  }

  @media (min-width: 640px) {
    .tab {
      flex: none;
      padding: 0 1rem;
    }
  }

  .status {
    color: var(--color-text-primary);
    font-size: 0.9375rem;
    line-height: 1.375rem;
  }

  .status:focus {
    outline: none;
  }

  .notice:has(.status:not(:empty)) {
    margin-bottom: 1rem;
  }

  .warning {
    padding: 1rem;
    border: 1px solid color-mix(in srgb, var(--color-warning) 35%, var(--color-input-border));
    border-radius: 0.75rem;
    background-color: color-mix(in srgb, var(--color-warning) 8%, var(--color-bg-primary));
  }

  .warning.order-last {
    margin-top: 1rem;
  }

  .outlined {
    min-height: 44px;
    padding: 0 1.25rem;
    border: 1px solid var(--color-caption);
    border-radius: 9999px;
    background-color: var(--color-bg-primary);
    color: var(--color-text-primary);
    font-size: 0.9375rem;
    font-weight: 600;
    cursor: pointer;
  }

  .outlined:hover {
    background-color: var(--color-hover-bg);
  }

  .more {
    margin: 1.25rem auto 0;
    width: 100%;
  }

  .cards {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.75rem;
  }

  @media (min-width: 640px) {
    .cards {
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 1rem;
    }

    .more {
      width: auto;
    }
  }

  .card {
    display: block;
    overflow: hidden;
    border: 1px solid var(--color-input-border);
    border-radius: 0.75rem;
    background-color: var(--color-bg-secondary);
  }

  /* Two lines always, so cards in a row are the same height. */
  .card-title {
    display: -webkit-box;
    min-height: 2.5rem;
    overflow: hidden;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    margin-bottom: 0.25rem;
    color: var(--color-text-primary);
    font-size: 0.875rem;
    font-weight: 600;
    line-height: 1.25rem;
  }

  .people {
    display: flex;
    max-width: 42rem;
    flex-direction: column;
    gap: 0.5rem;
  }

  .person {
    display: flex;
    min-height: 56px;
    align-items: center;
    gap: 0.75rem;
    padding: 0.5rem 0.75rem;
    border: 1px solid var(--color-input-border);
    border-radius: 0.75rem;
    background-color: var(--color-bg-secondary);
    color: var(--color-text-primary);
  }

  a.card:hover,
  a.person:hover {
    border-color: var(--color-caption);
  }

  a.card:focus-visible,
  a.person:focus-visible,
  .tab:focus-visible,
  .outlined:focus-visible,
  .back-arrow:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 2px;
  }

  .tab:focus-visible {
    outline-offset: -2px;
  }

  .bone {
    background-color: var(--color-input-bg);
  }
</style>
