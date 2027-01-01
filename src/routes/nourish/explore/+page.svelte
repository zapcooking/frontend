<script lang="ts">
  import { hiddenPosts, withoutHidden } from '$lib/deletedPosts';
  import { onMount } from 'svelte';
  import { ndk, ensureNdkConnected } from '$lib/nostr';
  import { browser } from '$app/environment';
  import LeafIcon from 'phosphor-svelte/lib/Leaf';
  import SpinnerIcon from 'phosphor-svelte/lib/SpinnerGap';
  import NourishRecipeCard from '../../../components/nourish/NourishRecipeCard.svelte';
  import {
    fetchNourishRankedRecipes,
    filterCacheKey,
    getDimensionScore,
    labelsFromChipIds,
    NOURISH_FILTER_CHIPS,
    peekDiscoveryCache,
    type NourishRankedRecipe,
    type SortDimension
  } from '$lib/nourish/nourishDiscovery';

  // Fetched recipes for the current filter set — re-sorted client-side on sort change
  let allRecipes: NourishRankedRecipe[] = [];
  let loading = false;
  /** Soft revalidate while cached results are already on screen. */
  let refreshing = false;
  let loadStarted = false;
  let error = false;
  let degraded = false;
  let sortBy: SortDimension = 'overall';
  /** Active filter chip ids (AND composition). */
  let activeChipIds: string[] = [];
  /** Bumps on each load so stale in-flight responses are dropped. */
  let loadGen = 0;
  /** Cache key for the recipes currently shown — enforces filter isolation. */
  let shownCacheKey = '';

  const SORT_OPTIONS: { id: SortDimension; label: string; icon: string }[] = [
    { id: 'overall', label: 'Overall', icon: '🌿' },
    { id: 'realFood', label: 'Real Food', icon: '🥬' },
    { id: 'gut', label: 'Gut Health', icon: '🌱' },
    { id: 'protein', label: 'Protein', icon: '💪' }
  ];

  // Re-sort client-side when dimension changes (no refetch)
  $: shown = new Set(withoutHidden(allRecipes.map((r) => r.recipe), $hiddenPosts));
  $: recipes = allRecipes.filter((r) => shown.has(r.recipe)).sort((a, b) => {
    const scoreA = getDimensionScore(a.nourish, sortBy);
    const scoreB = getDimensionScore(b.nourish, sortBy);
    if (scoreB !== scoreA) return scoreB - scoreA;
    return b.nourish.createdAt - a.nourish.createdAt;
  });

  async function loadRecipes() {
    if (!$ndk) return;
    const gen = ++loadGen;
    const filters = labelsFromChipIds(activeChipIds);
    const cacheKey = filterCacheKey(filters);

    // SWR: paint cached results for THIS filter set immediately.
    // Never show chips-A results while chips-B is selected (filter isolation).
    const cached = peekDiscoveryCache(filters);
    if (cached && cached.recipes.length > 0) {
      allRecipes = cached.recipes;
      degraded = cached.degraded;
      shownCacheKey = cacheKey;
      loading = false;
      refreshing = true;
    } else {
      // Different filter with no cache — clear prior set, show spinner.
      if (shownCacheKey !== cacheKey) {
        allRecipes = [];
        degraded = false;
        shownCacheKey = cacheKey;
      }
      loading = allRecipes.length === 0;
      refreshing = allRecipes.length > 0;
    }

    loadStarted = true;
    error = false;

    try {
      await ensureNdkConnected();
      // Re-read chips after await — a newer toggle may have changed them.
      const latestFilters = labelsFromChipIds(activeChipIds);
      const result = await fetchNourishRankedRecipes($ndk, 'overall', 40, latestFilters);
      if (gen !== loadGen) return;
      // Only apply if still on the same filter set the request was for.
      if (filterCacheKey(latestFilters) !== filterCacheKey(labelsFromChipIds(activeChipIds))) {
        return;
      }
      allRecipes = result.recipes;
      degraded = result.degraded;
      shownCacheKey = filterCacheKey(latestFilters);
    } catch (err) {
      if (gen !== loadGen) return;
      console.error('[Nourish Explore] Failed to load:', err);
      // Keep showing cached/previous recipes on error when we have them.
      if (allRecipes.length === 0) {
        error = true;
        degraded = false;
      }
    } finally {
      if (gen === loadGen) {
        loading = false;
        refreshing = false;
      }
    }
  }

  function handleSort(dim: SortDimension) {
    sortBy = dim;
  }

  function toggleChip(chipId: string) {
    if (activeChipIds.includes(chipId)) {
      activeChipIds = activeChipIds.filter((id) => id !== chipId);
    } else {
      activeChipIds = [...activeChipIds, chipId];
    }
    // Filters need a relay REQ — refetch (sort stays client-side).
    loadRecipes();
  }

  onMount(() => {
    if (browser && $ndk) {
      loadRecipes();
    }
  });

  // Reload when NDK becomes available (if onMount fired before connection)
  $: if (browser && $ndk && !loadStarted && !error) {
    loadRecipes();
  }
</script>

<svelte:head>
  <title>Nourish Explore — Beta | Zap Cooking</title>
</svelte:head>

<div class="explore-page">
  <!-- Header -->
  <div class="header">
    <div class="header-top">
      <LeafIcon size={22} weight="fill" class="nourish-accent-icon" />
      <h1 class="page-title">Nourish Explore</h1>
      <span class="beta-badge">Beta</span>
    </div>
    <p class="page-subtitle">Browse recipes by what they bring to the table.</p>
    <p class="page-note">Profiles are AI-generated estimates — use as guidance, not gospel.</p>
  </div>

  <!-- Filter chips (AND) -->
  <div class="filter-bar">
    <span class="filter-label">Filters</span>
    <div class="filter-chips" role="group" aria-label="Nourish filters">
      {#each NOURISH_FILTER_CHIPS as chip}
        <button
          type="button"
          class="filter-chip"
          class:active={activeChipIds.includes(chip.id)}
          aria-pressed={activeChipIds.includes(chip.id)}
          on:click={() => toggleChip(chip.id)}
        >
          {chip.label}
        </button>
      {/each}
    </div>
  </div>

  <!-- Sort controls -->
  <div class="sort-bar">
    <span class="sort-label">Sort by</span>
    <div class="sort-options">
      {#each SORT_OPTIONS as opt}
        <button
          class="sort-btn"
          class:active={sortBy === opt.id}
          on:click={() => handleSort(opt.id)}
          disabled={loading}
        >
          <span class="sort-icon">{opt.icon}</span>
          {opt.label}
        </button>
      {/each}
    </div>
  </div>

  <!-- Content -->
  {#if loading}
    <div class="state-center">
      <SpinnerIcon size={28} class="animate-spin nourish-accent-icon" />
      <p class="state-text">Finding analyzed recipes...</p>
    </div>

  {:else if error}
    <div class="state-center">
      <p class="state-text">Something went wrong. Please try again.</p>
      <button class="retry-btn" on:click={loadRecipes}>Retry</button>
    </div>

  {:else if recipes.length === 0}
    <div class="state-center">
      <LeafIcon size={32} weight="light" class="nourish-accent-icon" style="opacity: 0.3;" />
      <p class="state-text">No analyzed recipes yet.</p>
      <p class="state-sub">Once recipes are analyzed with Nourish, they'll appear here ranked by their nutrition profile.</p>
      <a href="/nourish" class="state-link">Try Nourish</a>
    </div>

  {:else}
    {#if degraded}
      <p class="degrade-note" role="status">
        More recipes being analyzed — showing the full ranked list for now.
      </p>
    {/if}

    {#if refreshing}
      <p class="refresh-note" aria-live="polite">Updating…</p>
    {/if}

    <div class="recipe-grid" class:thin={recipes.length > 0 && recipes.length <= 3}>
      {#each recipes as item (item.recipe.id)}
        <NourishRecipeCard {item} highlightDimension={sortBy} />
      {/each}
    </div>

    <p class="grid-footer">
      {#if activeChipIds.length > 0 && !degraded}
        {recipes.length} recipe{recipes.length !== 1 ? 's' : ''} matching your filters
      {:else}
        {recipes.length} recipe{recipes.length !== 1 ? 's' : ''} with Nourish profiles
      {/if}
    </p>
  {/if}
</div>

<style>
  .explore-page {
    max-width: 720px;
    margin: 0 auto;
    padding: 1.5rem 1rem 3rem;
    display: flex;
    flex-direction: column;
    gap: 1.25rem;
  }

  /* Header */
  .header {
    display: flex;
    flex-direction: column;
    gap: 0.125rem;
  }
  .header-top {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .explore-page :global(.nourish-accent-icon) {
    color: var(--color-nourish);
  }
  .page-title {
    font-size: 1.375rem;
    font-weight: 700;
    color: var(--color-text-primary);
    margin: 0;
  }
  .beta-badge {
    font-size: 0.625rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    padding: 0.125rem 0.375rem;
    border-radius: 0.25rem;
    background: color-mix(in srgb, var(--color-nourish) 10%, transparent);
    color: var(--color-nourish);
  }
  .page-subtitle {
    font-size: 0.875rem;
    color: var(--color-text-secondary);
    margin: 0;
  }
  .page-note {
    font-size: 0.6875rem;
    color: var(--color-text-secondary);
    opacity: 0.5;
    margin: 0;
  }

  /* Filter chips */
  .filter-bar {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
  }
  .filter-label {
    font-size: 0.75rem;
    font-weight: 500;
    color: var(--color-text-secondary);
    opacity: 0.6;
  }
  .filter-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 0.375rem;
  }
  .filter-chip {
    display: inline-flex;
    align-items: center;
    padding: 0.35rem 0.7rem;
    border-radius: 9999px;
    border: 1px solid var(--color-input-border);
    background: var(--color-input-bg);
    color: var(--color-text-secondary);
    font-size: 0.75rem;
    font-weight: 500;
    font-family: inherit;
    cursor: pointer;
    transition: background 150ms, border-color 150ms, color 150ms;
  }
  .filter-chip:hover:not(:disabled) {
    background: color-mix(in srgb, var(--color-nourish) 8%, transparent);
    border-color: color-mix(in srgb, var(--color-nourish) 25%, transparent);
  }
  .filter-chip.active {
    background: color-mix(in srgb, var(--color-nourish) 10%, transparent);
    border-color: color-mix(in srgb, var(--color-nourish) 40%, transparent);
    color: var(--color-nourish);
    font-weight: 600;
  }
  .filter-chip:focus-visible,
  .sort-btn:focus-visible {
    outline: 2px solid var(--color-nourish);
    outline-offset: 2px;
  }
  .degrade-note {
    font-size: 0.8125rem;
    color: var(--color-text-secondary);
    margin: 0;
    padding: 0.5rem 0.75rem;
    border-radius: 0.5rem;
    background: color-mix(in srgb, var(--color-primary) 6%, transparent);
    border: 1px solid color-mix(in srgb, var(--color-primary) 15%, transparent);
  }
  .refresh-note {
    font-size: 0.6875rem;
    color: var(--color-text-secondary);
    opacity: 0.5;
    margin: 0;
  }

  /* Sort bar */
  .sort-bar {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
  }
  .sort-label {
    font-size: 0.75rem;
    font-weight: 500;
    color: var(--color-text-secondary);
    opacity: 0.6;
  }
  .sort-options {
    display: flex;
    gap: 0.375rem;
  }
  .sort-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.3rem 0.625rem;
    border-radius: 9999px;
    border: 1px solid var(--color-input-border);
    background: var(--color-input-bg);
    color: var(--color-text-secondary);
    font-size: 0.75rem;
    font-weight: 500;
    font-family: inherit;
    cursor: pointer;
    transition: background 150ms, border-color 150ms, color 150ms;
  }
  .sort-btn:hover:not(:disabled) {
    background: color-mix(in srgb, var(--color-nourish) 8%, transparent);
    border-color: color-mix(in srgb, var(--color-nourish) 25%, transparent);
  }
  .sort-btn.active {
    background: color-mix(in srgb, var(--color-nourish) 10%, transparent);
    border-color: color-mix(in srgb, var(--color-nourish) 35%, transparent);
    color: var(--color-nourish);
    font-weight: 600;
  }
  .sort-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .sort-icon {
    font-size: 0.75rem;
  }

  /* States */
  .state-center {
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: 0.5rem;
    padding: 3rem 1rem;
  }
  .state-text {
    font-size: 0.875rem;
    color: var(--color-text-secondary);
    margin: 0;
  }
  .state-sub {
    font-size: 0.75rem;
    color: var(--color-text-secondary);
    opacity: 0.6;
    margin: 0;
    max-width: 280px;
  }
  .state-link {
    font-size: 0.8125rem;
    font-weight: 500;
    color: var(--color-primary);
    text-decoration: none;
    margin-top: 0.25rem;
  }
  .state-link:hover {
    text-decoration: underline;
  }
  .retry-btn {
    font-size: 0.8125rem;
    font-weight: 500;
    color: var(--color-primary);
    background: none;
    border: 1px solid color-mix(in srgb, var(--color-primary) 30%, transparent);
    border-radius: 0.375rem;
    padding: 0.375rem 0.75rem;
    cursor: pointer;
    font-family: inherit;
    transition: background 150ms;
  }
  .retry-btn:hover {
    background: color-mix(in srgb, var(--color-primary) 8%, transparent);
  }

  /* Recipe grid — thin sets (n≤3) stay readable, not a sparse dashboard */
  .recipe-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
    gap: 1rem;
  }
  .recipe-grid.thin {
    grid-template-columns: repeat(auto-fit, minmax(240px, 320px));
    justify-content: start;
  }

  @media (max-width: 540px) {
    .recipe-grid,
    .recipe-grid.thin {
      grid-template-columns: 1fr;
    }
  }

  .grid-footer {
    font-size: 0.6875rem;
    color: var(--color-text-secondary);
    opacity: 0.4;
    text-align: center;
    margin: 0;
  }
</style>
