<script lang="ts">
  import { page } from '$app/stores';
  import { goto } from '$app/navigation';
  import { browser } from '$app/environment';
  import { onDestroy } from 'svelte';
  import { nip19 } from 'nostr-tools';
  import { ndk } from '$lib/nostr';
  import { mutedPubkeys } from '$lib/muteListStore';
  import { NDKRelaySet, type NDKEvent, type NDKSubscription } from '@nostr-dev-kit/ndk';
  import { cleanQuery, searchFor } from '$lib/nameSearch';
  import { isHiddenRecipeEvent } from '$lib/consts';
  import { isBlockedFromReads } from '$lib/reads/moderationClient';
  import { createRecipeSearch, type RecipeSearchResult } from '$lib/recipeSearch';
  import { searchProfiles, getDisplayName, type SearchProfile } from '$lib/profileSearchService';
  import { isHumanReadablePostContent } from '$lib/postContentReadability';
  import { parseNip19Input, isSecretKeyInput } from '$lib/nip19Input';
  import { eventPath } from '$lib/utils/eventUrl';
  import Avatar from '../../components/Avatar.svelte';
  import CustomName from '../../components/CustomName.svelte';
  import NoteContent from '../../components/NoteContent.svelte';
  import PollDisplay from '../../components/PollDisplay.svelte';
  import NoteActionBar from '../../components/NoteActionBar.svelte';
  import PostActionsMenu from '../../components/PostActionsMenu.svelte';
  import PanLoader from '../../components/PanLoader.svelte';
  import ArrowLeftIcon from 'phosphor-svelte/lib/ArrowLeft';

  // NIP-50 full-text search relays (same pair the header dropdown uses;
  // both verified answering {kinds:[1], search} REQs).
  const SEARCH_RELAYS = ['wss://search.brainstorm.world'];
  const RESULT_LIMIT = 100;
  const RECIPE_LIMIT = 25;
  const SEARCH_TIMEOUT_MS = 6000;

  $: query = ($page.url.searchParams.get('q') || '').trim();
  $: type = (['posts', 'users', 'recipes'] as const).includes(
    $page.url.searchParams.get('type') as 'posts'
  )
    ? ($page.url.searchParams.get('type') as 'posts' | 'users' | 'recipes')
    : 'posts';

  function switchType(next: string) {
    if (next !== 'posts' && next !== 'users' && next !== 'recipes') return;
    if (next === type) return;
    const params = new URLSearchParams($page.url.searchParams);
    params.set('type', next);
    goto(`/search?${params.toString()}`, { keepFocus: true, noScroll: true });
  }

  // ── Posts (NIP-50 kind 1/1068) ─────────────────────────────────────
  let results: NDKEvent[] = [];
  let loading = false;
  let searchedFor = '';
  let sub: NDKSubscription | null = null;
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
    if (sub) {
      try {
        sub.stop();
      } catch {
        /* repeated stop can throw */
      }
      sub = null;
    }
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
    if (!q || !$ndk) return;

    searchedFor = q;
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
      const subs: any[] = [];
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
          kinds: [1, 1068] as any,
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
  const recipeSearch = createRecipeSearch<NDKEvent>({
    connect: preconnectRelays,
    subscribe: (filters, onEvent, onComplete) => {
      const relaySet = NDKRelaySet.fromRelayUrls(SEARCH_RELAYS, $ndk, false);
      const subscription = $ndk.subscribe(filters, { closeOnEose: true, groupable: false }, relaySet);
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
      recipeSearch.run(query);
    }
  }

  onDestroy(() => {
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

  $: visibleResults = results.filter((e) => !$mutedPubkeys.has(e.author?.hexpubkey || e.pubkey));

  $: tabs = [
    { id: 'posts', label: 'Notes', count: visibleResults.length, active: loading },
    { id: 'users', label: 'Users', count: userResults.length, active: usersLoading },
    { id: 'recipes', label: 'Recipes', count: recipeResults.length, active: recipesLoading }
  ];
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

  <div class="lg:hidden flex gap-1 mb-4 border-b" style="border-color: var(--color-input-border);" role="tablist">
    {#each tabs as tab (tab.id)}
      <button
        type="button"
        role="tab"
        aria-selected={type === tab.id}
        on:click={() => switchType(tab.id)}
        class="px-3 py-2 text-sm font-medium transition-colors border-b-2 -mb-px {type === tab.id
          ? 'border-primary'
          : 'border-transparent hover:opacity-80'}"
        style="color: {type === tab.id ? 'var(--color-text-primary)' : 'var(--color-text-caption)'};"
      >
        {tab.label}
        <span class="ml-1 text-xs opacity-70">
          {#if tab.active}…{:else}{tab.count}{/if}
        </span>
      </button>
    {/each}
  </div>

  <!-- Desktop: three side-by-side columns, one per type. Phones keep
       the tab bar above and show only the active section. -->
  <div class="lg:grid lg:grid-cols-3 lg:gap-6 lg:items-start">
    <section class="min-w-0 {type !== 'posts' ? 'hidden' : ''} lg:block">
      <h2 class="hidden lg:flex items-center justify-between text-xs font-semibold uppercase tracking-wider mb-3 pb-2 border-b" style="color: var(--color-text-caption); border-color: var(--color-input-border);">
        Notes
        <span class="normal-case tracking-normal">{#if loading}…{:else}{visibleResults.length}{/if}</span>
      </h2>
    {#if loading && visibleResults.length === 0}
      <div class="flex justify-center items-center page-loader">
        <PanLoader />
      </div>
    {:else if visibleResults.length === 0}
      <div class="flex flex-col items-center py-16 gap-2">
        <p class="text-sm font-medium" style="color: var(--color-text-primary);">
          No posts found{query ? ` for “${query}”` : ''}
        </p>
        <p class="text-xs" style="color: var(--color-text-caption);">
          Try a different keyword, or the Users and Recipes tabs.
        </p>
      </div>
    {:else}
      <div class="flex flex-col gap-4 pb-16">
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
                  <Avatar pubkey={post.author?.hexpubkey || post.pubkey} size={32} />
                </a>
                <div class="flex flex-col min-w-0">
                  <a
                    href="/user/{nip19.npubEncode(post.author?.hexpubkey || post.pubkey)}"
                    class="font-semibold text-[15px] transition-colors username-link truncate min-w-0"
                    style="color: var(--color-text-primary)"
                  >
                    <CustomName pubkey={post.author?.hexpubkey || post.pubkey} />
                  </a>
                  <span class="text-xs" style="color: var(--color-caption)">
                    {post.created_at ? formatTimeAgo(post.created_at) : ''}
                  </span>
                </div>
              </div>
              <PostActionsMenu event={post} />
            </div>
            <a href={eventPath(post)} class="block">
              <div class="text-[14px] leading-normal" style="color: var(--color-text-primary);">
                {#if post.kind === 1068}
                  <PollDisplay event={post} />
                {:else}
                  <NoteContent content={post.content} event={post} showNostrEmbeds={false} />
                {/if}
              </div>
            </a>
            <div class="mt-2">
              <NoteActionBar event={post} showCheffy={false} />
            </div>
          </article>
        {/each}
      </div>
    {/if}
    </section>

    <section class="min-w-0 {type !== 'users' ? 'hidden' : ''} lg:block">
      <h2 class="hidden lg:flex items-center justify-between text-xs font-semibold uppercase tracking-wider mb-3 pb-2 border-b" style="color: var(--color-text-caption); border-color: var(--color-input-border);">
        Users
        <span class="normal-case tracking-normal">{#if usersLoading}…{:else}{userResults.length}{/if}</span>
      </h2>
    {#if usersLoading && userResults.length === 0}
      <div class="flex justify-center items-center page-loader">
        <PanLoader />
      </div>
    {:else if userResults.length === 0}
      <div class="flex flex-col items-center py-16 gap-2">
        <p class="text-sm font-medium" style="color: var(--color-text-primary);">
          No users found{query ? ` for “${query}”` : ''}
        </p>
      </div>
    {:else}
      <div class="flex flex-col gap-2 pb-16">
        {#each userResults as user (user.npub)}
          <a
            href="/user/{user.npub}"
            class="flex items-center gap-3 rounded-2xl border p-3 transition-colors hover:bg-accent-gray"
            style="border-color: var(--color-input-border);"
          >
            {#if user.picture}
              <img
                src={user.picture}
                alt=""
                class="w-10 h-10 rounded-full object-cover flex-shrink-0"
                loading="lazy"
              />
            {:else}
              <div class="flex-shrink-0"><Avatar pubkey={user.pubkey} size={40} /></div>
            {/if}
            <div class="flex flex-col min-w-0">
              <span class="font-semibold text-[15px] truncate" style="color: var(--color-text-primary);">
                {getDisplayName(user)}
              </span>
              {#if user.nip05}
                <span class="text-xs truncate" style="color: var(--color-text-caption);">
                  {user.nip05}
                </span>
              {:else}
                <span class="text-xs truncate font-mono" style="color: var(--color-text-caption);">
                  {user.npub.slice(0, 16)}…
                </span>
              {/if}
            </div>
          </a>
        {/each}
      </div>
    {/if}
    </section>

    <section class="min-w-0 {type !== 'recipes' ? 'hidden' : ''} lg:block">
      <h2 class="hidden lg:flex items-center justify-between text-xs font-semibold uppercase tracking-wider mb-3 pb-2 border-b" style="color: var(--color-text-caption); border-color: var(--color-input-border);">
        Recipes
        <span class="normal-case tracking-normal">{#if recipesLoading}…{:else}{recipeResults.length}{/if}</span>
      </h2>
    {#if recipesLoading && recipeResults.length === 0}
      <div class="flex justify-center items-center page-loader">
        <PanLoader />
      </div>
    {:else if recipeResults.length === 0}
      <div class="flex flex-col items-center py-16 gap-2">
        <p class="text-sm font-medium" style="color: var(--color-text-primary);">
          No recipes found{query ? ` for “${query}”` : ''}
        </p>
      </div>
    {:else}
      <div class="flex flex-col gap-2 pb-16">
        {#each recipeResults as recipe (recipe.naddr)}
          <a
            href="/recipe/{recipe.naddr}"
            class="flex items-center gap-3 rounded-2xl border p-3 transition-colors hover:bg-accent-gray"
            style="border-color: var(--color-input-border);"
          >
            <span class="font-medium text-[15px] truncate" style="color: var(--color-text-primary);">
              {recipe.title}
            </span>
          </a>
        {/each}
      </div>
    {/if}
    </section>
  </div>
</div>
