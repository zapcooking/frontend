<script lang="ts">
  import { addressPath } from '$lib/nip19Input';
  import { routeForLoadedAddress } from '$lib/addressRoute';
  import { browser } from '$app/environment';
  import { page } from '$app/stores';
  import { ndk } from '$lib/nostr';
  import type { NDKEvent } from '@nostr-dev-kit/ndk';
  import { nip19 } from 'nostr-tools';
  import { goto } from '$app/navigation';
  import { onMount } from 'svelte';
  import Recipe from '../../../components/Recipe/Recipe.svelte';
  import HighlightsBar from '../../../components/HighlightsBar.svelte';
  import PanLoader from '../../../components/PanLoader.svelte';
  import RightRail from '../../../components/RightRail.svelte';
  import RailCard from '../../../components/RailCard.svelte';
  import {
    GATED_RECIPE_KIND,
    RECIPE_TAGS,
    isHiddenRecipeCoordinate,
    isHiddenRecipeEvent
  } from '$lib/consts';
  import { getRecipeOgMeta } from '$lib/recipeOgMeta';
  import { stripTrackingParams } from '$lib/utils/stripTrackingParams';
  import { fetchAuthorContent } from '$lib/authorContent';
  import { fetchEventWithRelayHints } from '$lib/eventFetch';
  import { openRecipe } from '$lib/openRecipe';
  import { ownRelayAddressOf } from '$lib/ownRelayRecipe';

  let event: NDKEvent | null = null;
  let naddr: string = '';
  let loading = true;
  let error: string | null = null;
  // Single-flight token for loadData (see guard inside).
  let lastRequestedSlug = '';

  // "More from this chef / this author" rails — one fetch, both types.
  let moreRecipes: { naddr: string; title: string; image: string; href: string }[] = [];
  let moreArticles: { naddr: string; title: string; image: string; href: string }[] = [];
  let moreFetchedFor = '';

  $: if (event && event.id !== moreFetchedFor) {
    moreFetchedFor = event.id;
    loadMoreFromAuthor(event);
  }

  async function loadMoreFromAuthor(current: NDKEvent) {
    moreRecipes = [];
    moreArticles = [];
    if (!$ndk || !current.pubkey) return;
    const split = await fetchAuthorContent($ndk, current.pubkey, current.id);
    moreRecipes = split.recipes;
    moreArticles = split.articles;
  }

  onMount(() => stripTrackingParams($page.url));

  $: {
    if (browser && $page.params.slug) {
      loadData();
    }
  }

  async function loadData() {
    const slug = $page.params.slug;
    if (!slug) return;

    // Single-flight: the reactive block re-runs on every `$page` store
    // emission; a duplicate run's null result could clobber an
    // already-loaded recipe.
    if (slug === lastRequestedSlug && (loading || event)) return;
    lastRequestedSlug = slug;

    loading = true;
    error = null;

    try {
      if (slug.startsWith('naddr1')) {
        const a = nip19.decode(slug);
        if (a.type !== 'naddr') {
          throw new Error('Invalid naddr format');
        }
        const b = a.data;

        // An naddr of some other kind (a live stream, a pack…) belongs on its
        // own page; this one only ever asks relays for recipe kinds, so it
        // could only report "not found". Replace the history entry so Back
        // does not land on a redirect.
        const elsewhere = addressPath(b.kind, slug);
        if (!elsewhere.startsWith('/recipe/')) {
          goto(elsewhere, { replaceState: true });
          return;
        }

        // Support both regular recipes (30023) and premium recipes (35000)
        const recipeKind = b.kind === GATED_RECIPE_KIND ? GATED_RECIPE_KIND : 30023;

        // Site-wide hidden coordinates 404 without hitting relays
        if (isHiddenRecipeCoordinate(recipeKind, b.pubkey, b.identifier)) {
          loading = false;
          error = 'Recipe not found';
          return;
        }

        naddr = nip19.naddrEncode({
          identifier: b.identifier,
          pubkey: b.pubkey,
          kind: recipeKind
        });

        // Explicit relay set (pool + naddr hints) — plain fetchEvent on a
        // cold pool can compute an empty relay set for unknown authors
        // and never send the REQ (see eventFetch.ts).
        const publicCopy = fetchEventWithRelayHints(
          $ndk,
          {
            '#d': [b.identifier],
            authors: [b.pubkey],
            kinds: [recipeKind as number]
          },
          { hintRelayUrls: b.relays, timeoutMs: 10_000 }
        );
        const show = (e: NDKEvent) => {
          if ($page.params.slug !== slug) return;
          // Kind 30023 is a recipe or an article. An article opened here (a
          // pasted link, a search hit) moves to the reader page.
          const moved = routeForLoadedAddress(e);
          if (moved) {
            goto(moved, { replaceState: true });
            return;
          }
          event = e;
          loading = false;
        };
        const e = await openRecipe(
          $ndk,
          { kind: recipeKind, pubkey: b.pubkey, identifier: b.identifier },
          publicCopy,
          show
        );
        if ($page.params.slug !== slug) return;
        if (e) {
          show(e);
        } else {
          loading = false;
          error = 'Recipe not found';
        }
      } else {
        // Direct event-ID (note1/nevent1) loading. These resolve to
        // ids-based filters inside NDK, which always go to the explicit
        // relay list — no empty-relay-set race here; just a timeout.
        const e = await Promise.race<NDKEvent | null>([
          $ndk.fetchEvent(slug),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000))
        ]);
        if ($page.params.slug !== slug) return;
        if (e) {
          if (isHiddenRecipeEvent(e)) {
            loading = false;
            error = 'Recipe not found';
            return;
          }
          event = e;
          const id = e.tags.find((z: any) => z[0] == 'd')?.[1];
          if (!id || !e.kind) {
            throw new Error('Invalid recipe event - missing d tag or kind');
          }
          naddr = nip19.naddrEncode({
            identifier: id,
            kind: e.kind,
            pubkey: e.pubkey
          });
          const c = nip19.naddrEncode({
            identifier: id,
            kind: e.kind,
            pubkey: e.pubkey
          });
          loading = false;
          goto(`/recipe/${c}`);
        } else {
          const address = await ownRelayAddressOf(slug, [30023, GATED_RECIPE_KIND]);
          if ($page.params.slug !== slug) return;
          if (address) {
            goto(`/recipe/${nip19.naddrEncode(address)}`, { replaceState: true });
            return;
          }
          loading = false;
          error = 'Recipe not found';
        }
      }
    } catch (err) {
      // Don't clobber a loaded recipe with a stale failure.
      if ($page.params.slug !== slug || event) {
        loading = false;
        return;
      }
      loading = false;
      error = err instanceof Error ? err.message : 'Failed to load recipe';
      event = null;
    }
  }

  // OG/meta derived entirely from the client-fetched NDK event, with static
  // defaults until it loads. No server load — see <svelte:head>. The same
  // derivation runs server-side for crawler UAs in src/hooks.server.ts, so both
  // paths share getRecipeOgMeta() and can't drift.
  $: ogMeta = getRecipeOgMeta(event);
</script>

<svelte:head>
  <title>{ogMeta.pageTitle}</title>
  <meta name="description" content={ogMeta.description} />

  <!-- Open Graph / Facebook -->
  <meta property="og:type" content="article" />
  <meta property="og:url" content={`https://zap.cooking/recipe/${$page.params.slug}`} />
  <meta property="og:title" content={ogMeta.ogTitle} />
  <meta property="og:description" content={ogMeta.description} />
  <meta property="og:image" content={ogMeta.image} />
  <meta property="og:image:secure_url" content={ogMeta.image} />
  <meta property="og:site_name" content="zap.cooking" />
  {#if ogMeta.publishedAt !== null}
    <meta
      property="article:published_time"
      content={new Date(ogMeta.publishedAt * 1000).toISOString()}
    />
  {/if}
  {#if event?.pubkey}
    <meta property="article:author" content={`https://zap.cooking/p/${event.pubkey}`} />
  {/if}

  <!-- Twitter -->
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:url" content={`https://zap.cooking/recipe/${$page.params.slug}`} />
  <meta name="twitter:title" content={ogMeta.ogTitle} />
  <meta name="twitter:description" content={ogMeta.description} />
  <meta name="twitter:image" content={ogMeta.image} />
</svelte:head>

{#if loading}
  <div class="flex justify-center items-center page-loader">
    <PanLoader />
  </div>
{:else if error}
  <div class="flex flex-col justify-center items-center page-loader gap-4">
    <h1 class="text-2xl font-bold text-red-600">Recipe Loading Error</h1>
    <p class="text-caption">{error}</p>
    <button
      class="px-4 py-2 bg-action text-on-action rounded hover:bg-action-hover"
      on:click={() => loadData()}
    >
      Try Again
    </button>
  </div>
{:else if event && (event.tags.some((t) => t[0] === 'deleted') || !event.content || event.content.trim() === '')}
  <div class="flex flex-col justify-center items-center page-loader gap-4">
    <h1 class="text-2xl font-bold" style="color: var(--color-text-primary);">Recipe Deleted</h1>
    <p class="text-caption">This recipe has been deleted by its author.</p>
    <a href="/" class="px-4 py-2 bg-action text-on-action rounded-full hover:opacity-80">
      Browse Recipes
    </a>
  </div>
{:else if event}
  {@const dTag = event.tags.find((t) => t[0] === 'd')?.[1] || ''}
  <div class="recipe-page-layout">
    <div class="recipe-main flex-1 min-w-0">
      <Recipe {event} />
      {#if dTag}
        <HighlightsBar
          addressTag={`${event.kind || 30023}:${event.pubkey}:${dTag}`}
          eventId={event.id}
          authorPubkey={event.pubkey}
          sourceUrl={browser ? window.location.href : undefined}
        />
      {/if}
    </div>
    {#if moreRecipes.length > 0 || moreArticles.length > 0}
      <RightRail>
        {#if moreRecipes.length > 0}
          <RailCard title="More from this chef">
            {#each moreRecipes as r (r.naddr)}
              <a class="recipe-rail-row" href={r.href}>
                <span
                  class="recipe-rail-thumb"
                  style:background-image={r.image ? `url('${r.image}')` : 'none'}
                ></span>
                <span class="recipe-rail-title">{r.title}</span>
              </a>
            {/each}
          </RailCard>
        {/if}
        {#if moreArticles.length > 0}
          <RailCard title="More from this author">
            {#each moreArticles as a (a.naddr)}
              <a class="recipe-rail-row" href={a.href}>
                <span
                  class="recipe-rail-thumb"
                  style:background-image={a.image ? `url('${a.image}')` : 'none'}
                ></span>
                <span class="recipe-rail-title">{a.title}</span>
              </a>
            {/each}
          </RailCard>
        {/if}
      </RightRail>
    {/if}
  </div>
{:else}
  <div class="flex justify-center items-center page-loader">
    <PanLoader />
  </div>
{/if}

<style>
  .recipe-page-layout {
    display: flex;
    align-items: flex-start;
    gap: 3rem;
  }
  .recipe-rail-row {
    display: flex;
    align-items: center;
    gap: 0.625rem;
    min-width: 0;
  }
  .recipe-rail-thumb {
    flex-shrink: 0;
    width: 2.75rem;
    height: 2.75rem;
    border-radius: 0.5rem;
    background-color: var(--color-input-bg);
    background-size: cover;
    background-position: center;
  }
  .recipe-rail-title {
    font-size: 0.875rem;
    font-weight: 500;
    color: var(--color-text-primary);
    line-height: 1.3;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
    transition: color 140ms ease;
  }
  .recipe-rail-row:hover .recipe-rail-title {
    color: var(--color-primary);
  }
</style>
