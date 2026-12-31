<script lang="ts">
  import { page } from '$app/stores';
  import { goto } from '$app/navigation';
  import { browser } from '$app/environment';
  import { onDestroy } from 'svelte';
  import { nip19 } from 'nostr-tools';
  import { ndk } from '$lib/nostr';
  import { mutedPubkeys } from '$lib/muteListStore';
  import { hiddenPosts } from '$lib/deletedPosts';
  import { NDKRelaySet, type NDKEvent, type NDKSubscription } from '@nostr-dev-kit/ndk';
  import { cleanQuery, searchFor, SEARCH_RELAY } from '$lib/nameSearch';
  import { isHiddenRecipeEvent } from '$lib/consts';
  import { isBlockedFromReads } from '$lib/reads/moderationClient';
  import { createRecipeSearch, type RecipeSearchResult } from '$lib/recipeSearch';
  import { searchProfiles, getDisplayName, type SearchProfile } from '$lib/profileSearchService';
  import { isHumanReadablePostContent } from '$lib/postContentReadability';
  import { parseNip19Input, isSecretKeyInput } from '$lib/nip19Input';
  import { eventPath } from '$lib/utils/eventUrl';
  import { rememberNote } from '$lib/shownNotes';
  import Avatar from '../../components/Avatar.svelte';
  import CustomName from '../../components/CustomName.svelte';
  import NoteContent from '../../components/NoteContent.svelte';
  import PollDisplay from '../../components/PollDisplay.svelte';
  import PanLoader from '../../components/PanLoader.svelte';
  import RailCard from '../../components/RailCard.svelte';

  import ArrowLeftIcon from 'phosphor-svelte/lib/ArrowLeft';

  // NIP-50 full-text search relays (same pair the header dropdown uses;
  // both verified answering {kinds:[1], search} REQs).
  const SEARCH_RELAYS = [SEARCH_RELAY];
  const RESULT_LIMIT = 100;
  const RECIPE_LIMIT = 25;
  const SEARCH_TIMEOUT_MS = 6000;

  $: query = ($page.url.searchParams.get('q') || '').trim();

  // ── Posts (NIP-50 kind 1/1068) ─────────────────────────────────────
  let results: NDKEvent[] = [];
  let loading = false;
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
      const finish = () => {
        if (searchedFor !== q) return;
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        flushPending();
        loading = false;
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
          if (isHiddenRecipeEvent(event)) return;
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

        s.on('eose', finish);
      }

      timeoutHandle = setTimeout(finish, SEARCH_TIMEOUT_MS);
    } catch {
      loading = false;
    }
  }

  // ── Users (Primal-backed profile search) ───────────────────────────
  let userResults: SearchProfile[] = [];
  let usersLoading = false;

  async function runUserSearch(q: string) {
    if (!q) {
      userResults = [];
      return;
    }
    usersLoading = true;
    try {
      userResults = await searchProfiles(q, 20);
    } catch {
      userResults = [];
    } finally {
      usersLoading = false;
    }
  }

  // ── Recipes: tagged recipe events only, never general long-form articles ──
  let recipeResults: RecipeSearchResult[] = [];
  let recipesLoading = false;
  let showAllRecipes = false;
  $: if (query) showAllRecipes = false;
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
    limit: RECIPE_LIMIT,
    timeoutMs: SEARCH_TIMEOUT_MS
  });

  // An identifier that reached this page — pasted into the results page's
  // own box, or arriving in a shared link — names one thing, so searching
  // for its text would be answering a question nobody asked. It is sent
  // where it points instead, replacing the history entry so Back goes to
  // where the reader came from rather than to a search that never ran.
  $: identifier = browser ? parseNip19Input(query) : null;

  // Re-run all three searches when the query changes (URL-driven —
  // back/forward works). Tab switches don't re-fetch.
  $: if (browser && query !== undefined) {
    if (identifier) {
      goto(identifier.path, { replaceState: true });
    } else if (isSecretKeyInput(query)) {
      // Never hand a secret key to the relays: NIP-50 sends the term
      // verbatim, so running this search would publish it. Also scrub it
      // from the address bar and this history entry, keeping the other
      // params (e.g. `type`) so the page is otherwise unchanged.
      stopSearch();
      recipeSearch.stop();
      const params = new URLSearchParams($page.url.searchParams);
      params.delete('q');
      const rest = params.toString();
      goto(`/search${rest ? `?${rest}` : ''}`, { replaceState: true, keepFocus: true, noScroll: true });
    } else {
      runSearch(query);
      runUserSearch(query);
      recipeSearch.run(cleanQuery(query)); // an empty query asks nothing
    }
  }

  onDestroy(() => {
    searchedFor = ''; // a search still connecting must not subscribe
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

  $: visibleResults = results.filter(
    (e) => !$mutedPubkeys.has(e.author?.hexpubkey || e.pubkey) && !$hiddenPosts.has(e.id)
  );

</script>

<svelte:head>
  <title>{query ? `"${query}" — search` : 'Search'} - zap.cooking</title>
  <meta name="robots" content="noindex" />
</svelte:head>

<div class="max-w-2xl w-full mx-auto sm:mx-0 px-4 lg:px-0">
  <a
    href="/"
    class="inline-flex items-center gap-1.5 text-sm font-medium mt-4 mb-2 hover:opacity-80"
    style="color: var(--color-text-secondary);"
  >
    <ArrowLeftIcon size={16} weight="bold" />
    <span>Back</span>
  </a>

  <div class="flex items-center justify-between mb-3">
    <h1 class="text-xl font-bold" style="color: var(--color-text-primary);">
      Results{query ? ` for “${query}”` : ''}
    </h1>
    <a
      href="/search/advanced{query ? `?q=${encodeURIComponent(query)}` : ''}"
      class="text-sm font-medium hover:underline"
      style="color: var(--color-text-caption);"
    >
      Advanced
    </a>
  </div>

  <div class="flex flex-col lg:flex-row lg:gap-8 lg:items-start">
    <!-- Notes: the main results column, read like the feed. -->
    <div class="min-w-0 flex-1">
      <h2 class="section-title mb-3 pb-2 border-b flex items-center justify-between" style="color: var(--color-text-caption); border-color: var(--color-input-border);">
        Notes
        <span class="normal-case tracking-normal">{#if loading}…{:else}{visibleResults.length}{/if}</span>
      </h2>
      {#if loading && visibleResults.length === 0}
        <div class="flex justify-center items-center page-loader">
          <PanLoader />
        </div>
      {:else if visibleResults.length === 0}
        <div class="flex flex-col items-center py-12 gap-2">
          <p class="text-sm font-medium" style="color: var(--color-text-primary);">
            No notes found{query ? ` for “${query}”` : ''}
          </p>
          <p class="text-xs" style="color: var(--color-text-caption);">
            Try a different keyword, or the People and Recipes panels.
          </p>
        </div>
      {:else}
        <div class="flex flex-col gap-4">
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
      {/if}
    </div>

    <!-- People and Recipes: the discovery-style rail. -->
    <aside class="flex flex-col gap-6 mt-10 lg:mt-0 lg:w-72 lg:flex-shrink-0">
      <RailCard panel title="People">
        {#if usersLoading && userResults.length === 0}
          <p class="text-sm text-caption text-center py-2">…</p>
        {:else if userResults.length === 0}
          <p class="text-sm text-caption">No people matched.</p>
        {:else}
          <ul class="search-list">
            {#each userResults as user (user.npub)}
              <li>
                <a href="/user/{user.npub}" class="search-row">
                  {#if user.picture}
                    <img
                      src={user.picture}
                      alt=""
                      class="w-10 h-10 rounded-full object-cover flex-shrink-0"
                      loading="lazy"
                    />
                  {:else}
                    <span class="flex-shrink-0"><Avatar pubkey={user.pubkey} size={40} interactive={false} /></span>
                  {/if}
                  <span class="min-w-0">
                    <span class="block truncate search-row-name">
                      {getDisplayName(user)}
                    </span>
                    {#if user.nip05}
                      <span class="block truncate search-row-sub">{user.nip05}</span>
                    {:else}
                      <span class="block truncate search-row-sub font-mono">{user.npub.slice(0, 16)}…</span>
                    {/if}
                  </span>
                </a>
              </li>
            {/each}
          </ul>
        {/if}
      </RailCard>

      <RailCard panel title="Recipes ({recipeResults.length})">
        {#if recipesLoading && recipeResults.length === 0}
          <p class="text-sm text-caption text-center py-2">…</p>
        {:else if recipeResults.length === 0}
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

      <a
        href="/search/advanced{query ? `?q=${encodeURIComponent(query)}` : ''}"
        class="text-sm font-medium hover:underline"
        style="color: var(--color-text-caption);"
      >
        Advanced search
      </a>
    </aside>
  </div>
</div>

<style>
  /* Match the RailCard title exactly — a global h2 rule otherwise wins
     over the utility classes. */
  .section-title {
    font-size: 0.75rem;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--color-caption);
  }
</style>
