<script context="module" lang="ts">
  import type { KitchenRecipe } from '$lib/kitchenPage/kitchenPage';

  /** Filled in the browser only, so coming back from a recipe doesn't load the list again. */
  const loadedLists = new Map<string, KitchenRecipe[]>();
</script>

<script lang="ts">
  import { onDestroy, onMount, tick } from 'svelte';
  import { browser } from '$app/environment';
  import { afterNavigate } from '$app/navigation';
  import type { PageData, Snapshot } from './$types';
  import KitchenBio from '../../../components/kitchenPage/KitchenBio.svelte';
  import KitchenFollow from '../../../components/kitchenPage/KitchenFollow.svelte';
  import KitchenRecipeCard from '../../../components/kitchenPage/KitchenRecipeCard.svelte';
  import { avatarUrl } from '$lib/imageOptimizer';
  import { RECIPES_AT_A_TIME, isRecipeMuted, searchRecipes } from '$lib/kitchenPage/kitchenPage';
  import { isOnBlog } from '$lib/kitchenPage/links';
  import { siteOf } from '$lib/kitchenPage/site';
  import { userHref } from '$lib/landing/content';
  import { responsiveImg } from '$lib/landing/responsiveImg';
  import { isEventMutedBy, isPubkeyMuted } from '$lib/muteFilter';
  import { muteListStore } from '$lib/muteListStore';
  import { userPublickey } from '$lib/nostr';
  import { isValidImageUrl } from '$lib/placeholderImages';
  import { hideImagelessRecipesSetting } from '$lib/recipeImageFilterSettings';
  import { capRecipeDescription } from '$lib/recipeOgMeta';

  export let data: PageData;
  $: page = data.kitchenPage;

  let cook = '';
  let recipes: KitchenRecipe[] = [];
  /** `recipes` is every recipe, not only the first ones. */
  let complete = false;
  let status: 'loading' | 'done' | 'failed' = 'loading';
  let shown = RECIPES_AT_A_TIME;
  const SEARCH_ID = 'kitchen-search';
  // Someone can type before the page's code has loaded. Keep what they typed.
  let query = browser
    ? ((document.getElementById(SEARCH_ID) as HTMLInputElement | null)?.value ?? '')
    : '';
  let bioOpen = false;
  /** Links to the cook's blog shown before "Show all". */
  const FIRST_LINKS = 12;
  let allLinks = false;
  let request: AbortController | null = null;

  let recipesTop: HTMLElement;
  let end: HTMLElement;
  let observer: IntersectionObserver | null = null;
  /** A saved position further down than the recipes loaded so far. */
  let returnTo: number | null = null;

  const scroller = () => document.getElementById('app-scroll');

  function start(next: PageData['kitchenPage']) {
    if (cook === next.pubkey) return;
    if (cook) {
      query = '';
      bioOpen = false;
      allLinks = false;
    }
    cook = next.pubkey;
    const known = loadedLists.get(cook);
    recipes = known ?? next.recipes;
    complete = !!known || next.complete;
    status = complete ? 'done' : 'loading';
    shown = RECIPES_AT_A_TIME;
  }
  $: start(page);

  async function loadAll() {
    request?.abort();
    const mine = (request = new AbortController());
    const pubkey = cook;
    status = 'loading';
    try {
      const res = await fetch(`/api/kitchen-page/${pubkey}/recipes`, { signal: mine.signal });
      if (!res.ok) throw new Error(String(res.status));
      const all = (await res.json()) as { recipes: KitchenRecipe[]; complete: boolean };
      if (mine !== request) return;
      await show(all.recipes, all.complete);
      if (all.complete) loadedLists.set(pubkey, all.recipes);
    } catch (error) {
      if (mine !== request) return;
      console.warn('[kitchen page] Could not load every recipe:', error);
      status = 'failed';
    }
  }

  async function show(all: KitchenRecipe[], everything: boolean) {
    // A short answer never takes away recipes that are already on the page.
    const extra = everything
      ? []
      : recipes.filter((r) => !all.some((a) => a.coordinate === r.coordinate));
    const next = [...all, ...extra];
    // The first recipes can be in a slightly different order from the full list. Someone
    // already reading them keeps them where they are; the rest follow.
    const reading = recipesTop && recipesTop.getBoundingClientRect().top < 0 && returnTo === null;
    if (reading) {
      const there = new Set(recipes.slice(0, shown).map((r) => r.coordinate));
      const now = new Map(next.map((r) => [r.coordinate, r]));
      recipes = [
        ...[...there].flatMap((c) => now.get(c) ?? []),
        ...next.filter((r) => !there.has(r.coordinate))
      ];
    } else recipes = next;
    complete = everything;
    status = everything ? 'done' : 'failed';
    if (returnTo !== null) {
      await tick();
      scroller()?.scrollTo({ top: returnTo, behavior: 'instant' });
      returnTo = null;
    }
  }

  onMount(() => {
    observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) showMore();
      },
      { rootMargin: '600px' }
    );
  });
  // Also when the reader goes straight from one cook's page to another's.
  $: if (observer && cook && !complete && status === 'loading' && asked !== cook) {
    asked = cook;
    void loadAll();
  }
  let asked = '';
  $: if (observer && end) {
    observer.disconnect();
    observer.observe(end);
  }
  onDestroy(() => {
    request?.abort();
    observer?.disconnect();
  });

  async function showMore() {
    if (shown >= results.length) return;
    shown += RECIPES_AT_A_TIME;
    await tick();
    // Still on screen: the observer only reports a change, so look again.
    if (end) {
      observer?.unobserve(end);
      observer?.observe(end);
    }
  }

  // The app scrolls this element, not the window, so the page keeps its own place.
  export const snapshot: Snapshot<{
    top: number;
    shown: number;
    query: string;
    bioOpen: boolean;
    allLinks?: boolean;
  }> = {
    capture: () => ({ top: scroller()?.scrollTop ?? 0, shown, query, bioOpen, allLinks }),
    restore: async (saved) => {
      query = saved.query;
      shown = saved.shown;
      bioOpen = saved.bioOpen;
      allLinks = saved.allLinks ?? false;
      await tick();
      const el = scroller();
      if (!el) return;
      el.scrollTo({ top: saved.top, behavior: 'instant' });
      if (!complete && el.scrollTop < saved.top - 1) returnTo = saved.top;
    }
  };
  afterNavigate(({ type, to }) => {
    if (type === 'enter' || type === 'popstate' || to?.url.hash) return;
    const el = scroller();
    if (el) el.scrollTop = 0;
  });

  $: if (browser && $userPublickey) void muteListStore.load();
  $: muteList = $muteListStore.muteList;
  $: cookMuted = !!muteList && isPubkeyMuted(muteList, page.pubkey);
  $: unmuted = recipes.filter((r) => !isRecipeMuted(muteList, page.pubkey, r));
  // "Hide recipes without images" works here as it does on every other recipe grid.
  $: visible = $hideImagelessRecipesSetting
    ? unmuted.filter((r) => isValidImageUrl(r.image))
    : unmuted;
  $: withoutPhoto = unmuted.length - visible.length;
  $: featured = page.featured.filter((r) => !isRecipeMuted(muteList, page.pubkey, r));
  $: searching = query.trim() !== '';
  $: results = searchRecipes(visible, query);
  $: onScreen = results.slice(0, shown);
  $: unmutedLinks = page.links.filter(
    (l) => !isEventMutedBy(muteList, { pubkey: page.pubkey, content: l.title })
  );
  $: visibleLinks = $hideImagelessRecipesSetting
    ? unmutedLinks.filter((l) => isValidImageUrl(l.image))
    : unmutedLinks;
  $: linksWithoutPhoto = unmutedLinks.length - visibleLinks.length;
  $: links = searchRecipes(visibleLinks, query);
  $: linksOnScreen = searching || allLinks ? links : links.slice(0, FIRST_LINKS);
  /** Someone whose recipes are all on their blog hasn't got an empty kitchen. */
  $: onlyLinks = status === 'done' && !recipes.length && page.links.length > 0;

  $: name = page.displayName || page.name;
  $: address = `https://zap.cooking/kitchen/${page.name}`;
  $: title = `${name} - zap.cooking`;
  $: description =
    capRecipeDescription(page.about.replace(/\s+/g, ' ')) || `Recipes by ${name} on Zap Cooking.`;
  $: shareImage =
    page.banner ||
    page.picture ||
    [...page.featured, ...page.recipes, ...page.links].find((r) => /^https:/.test(r.image))
      ?.image ||
    'https://zap.cooking/social-share.png';
  $: banner = page.banner
    ? responsiveImg(page.banner, [640, 960, 1600], '(min-width: 1024px) 56rem, 100vw')
    : null;
  const hiddenText = (n: number) =>
    n === 1 ? '1 recipe without a photo is hidden.' : `${n} recipes without photos are hidden.`;
  $: count = `${results.length} ${results.length === 1 ? 'recipe' : 'recipes'}`;
</script>

<svelte:head>
  <title>{title}</title>
  <meta name="description" content={description} />
  <link rel="canonical" href={address} />
  <meta property="og:type" content="profile" />
  <meta property="og:url" content={address} />
  <meta property="og:title" content={name} />
  <meta property="og:description" content={description} />
  <meta property="og:image" content={shareImage} />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content={name} />
  <meta name="twitter:description" content={description} />
  <meta name="twitter:image" content={shareImage} />
</svelte:head>

<div class="mx-auto w-full max-w-4xl pb-12">
  <header>
    <div class="banner -mx-4 -mt-3 h-32 overflow-hidden sm:mx-0 sm:mt-0 sm:h-48 sm:rounded-2xl">
      {#if banner}
        <img
          src={banner.src}
          srcset={banner.srcset}
          sizes={banner.sizes}
          alt=""
          class="h-full w-full object-cover"
        />
      {/if}
    </div>
    <div class="-mt-10 flex items-end justify-between gap-4 sm:px-4">
      <a href={userHref(page.pubkey)} class="photo" aria-label="{name}’s profile">
        {#if page.picture}
          <img src={avatarUrl(page.picture, 192) || page.picture} alt="" width="96" height="96" />
        {:else}
          <span aria-hidden="true">{[...name][0]?.toUpperCase()}</span>
        {/if}
      </a>
      <KitchenFollow pubkey={page.pubkey} />
    </div>
    <div class="mt-3 sm:px-4">
      <h1 class="text-2xl font-bold break-words">{name}</h1>
      {#if page.about}
        <div class="mt-2">
          <KitchenBio text={page.about} blog={page.blog?.host} bind:open={bioOpen} />
        </div>
      {/if}
      {#if !cookMuted && (page.blog || page.more.length)}
        <ul class="places">
          {#if page.blog}
            <li>
              <a
                class="more visit"
                href={page.blog.url}
                target="_blank"
                rel="noopener"
                referrerpolicy="strict-origin">Visit {siteOf(page.blog.host)}</a
              >
            </li>
          {/if}
          {#each page.more as place (place.url)}
            <li>
              <a
                class="place"
                href={place.url}
                target="_blank"
                rel={isOnBlog(place.url, page.blog?.host)
                  ? 'noopener'
                  : 'noopener noreferrer nofollow'}
                referrerpolicy={isOnBlog(place.url, page.blog?.host) ? 'strict-origin' : undefined}
                >{place.title}</a
              >
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  </header>

  {#if cookMuted}
    <p class="mt-8">You’ve muted this cook, so their recipes are hidden.</p>
  {:else}
    <form role="search" class="mt-6" on:submit|preventDefault>
      <input
        id={SEARCH_ID}
        type="search"
        bind:value={query}
        on:input={() => (shown = RECIPES_AT_A_TIME)}
        aria-label="Search these recipes"
        placeholder="Search these recipes"
        enterkeyhint="search"
        class="input w-full"
      />
    </form>

    {#if !searching && featured.length}
      <section class="mt-8" aria-labelledby="featured">
        <h2 id="featured" class="mb-4 text-xl font-bold">Featured</h2>
        <ul class="grid-cards">
          {#each featured as recipe, i (recipe.coordinate)}
            <li>
              <KitchenRecipeCard
                href={recipe.href}
                title={recipe.title}
                image={recipe.image}
                seed={recipe.coordinate}
                eager={i < 2}
              />
            </li>
          {/each}
        </ul>
      </section>
    {/if}

    {#if !searching && page.collections.length}
      <section class="mt-8" aria-labelledby="collections">
        <h2 id="collections" class="mb-4 text-xl font-bold">Collections</h2>
        <ul class="grid-cards">
          {#each page.collections as pack (pack.coordinate)}
            <li>
              <KitchenRecipeCard
                href={pack.href}
                title={pack.title}
                image={pack.image}
                seed={pack.coordinate}
                note="{pack.recipeCount} {pack.recipeCount === 1 ? 'recipe' : 'recipes'}"
              />
            </li>
          {/each}
        </ul>
      </section>
    {/if}

    {#if links.length || (linksWithoutPhoto && !searching)}
      <section class="mt-8" aria-labelledby="links">
        <h2 id="links" class="mb-4 text-xl font-bold">On the blog</h2>
        <ul class="grid-cards">
          {#each linksOnScreen as link (link.url)}
            <li>
              <KitchenRecipeCard
                href={link.url}
                title={link.title}
                image={link.image}
                seed={link.url}
                note="On {siteOf(new URL(link.url).hostname)}"
                away
                ownBlog={isOnBlog(link.url, page.blog?.host)}
              />
            </li>
          {/each}
        </ul>
        {#if links.length > linksOnScreen.length}
          <div class="mt-6 text-center">
            <button type="button" class="more" on:click={() => (allLinks = true)}
              >Show all {links.length}</button
            >
          </div>
        {/if}
        {#if linksWithoutPhoto && !searching}
          <p class="text-caption mt-6 text-sm">
            {hiddenText(linksWithoutPhoto)}
            <a href="/settings" class="underline">Change this in Settings</a>
          </p>
        {/if}
      </section>
    {/if}

    {#if !onlyLinks || (searching && !links.length)}
      <section class="mt-8" aria-labelledby="recipes">
        <h2 id="recipes" bind:this={recipesTop} class="mb-1 text-xl font-bold">
          {searching ? 'Search results' : page.links.length ? 'On Zap Cooking' : 'All recipes'}
        </h2>
        <p class="text-caption mb-4 text-sm" role="status">
          {#if status === 'loading'}
            {searching ? `${count} so far. Still loading the rest…` : 'Loading all recipes…'}
          {:else if status === 'failed'}
            {#if results.length}Some recipes may be missing.{:else}Recipes couldn’t be loaded.{/if}
          {:else if results.length}
            {count}
          {:else if searching && links.length}
            Nothing else matches.
          {:else if searching}
            No recipes match “{query.trim()}”.
          {:else if !withoutPhoto}
            No recipes yet.
          {/if}
        </p>
        {#if status === 'failed'}
          <button type="button" class="more mb-4" on:click={loadAll}>Try again</button>
        {/if}

        <ul class="grid-cards">
          {#each onScreen as recipe (recipe.coordinate)}
            <li>
              <KitchenRecipeCard
                href={recipe.href}
                title={recipe.title}
                image={recipe.image}
                seed={recipe.coordinate}
              />
            </li>
          {/each}
        </ul>
        {#if results.length > shown}
          <div bind:this={end} class="mt-6 text-center">
            <button type="button" class="more" on:click={showMore}>Show more</button>
          </div>
        {/if}
        {#if withoutPhoto && status === 'done' && !searching}
          <p class="text-caption mt-6 text-sm">
            {hiddenText(withoutPhoto)}
            <a href="/settings" class="underline">Change this in Settings</a>
          </p>
        {/if}
      </section>
    {/if}
  {/if}
</div>

<style>
  .banner {
    background: linear-gradient(135deg, var(--color-primary), var(--color-action));
  }
  .photo {
    display: flex;
    flex-shrink: 0;
    align-items: center;
    justify-content: center;
    width: 6rem;
    height: 6rem;
    overflow: hidden;
    border: 4px solid var(--color-bg-primary);
    border-radius: 999px;
    background-color: var(--color-input-bg);
    color: var(--color-text-primary);
    font-size: 2.25rem;
    font-weight: 700;
  }
  .photo img {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .places {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.25rem 1.25rem;
    margin: 0.75rem 0 0;
    padding: 0;
    list-style: none;
  }
  .places li {
    min-width: 0;
  }
  .visit,
  .place {
    display: inline-flex;
    align-items: center;
    overflow-wrap: anywhere;
  }
  .visit {
    padding: 0.5rem 1.25rem;
  }
  .place {
    min-height: 2.75rem;
    font-weight: 600;
    text-decoration: underline;
  }
  .grid-cards {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 1.5rem 1rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  @media (min-width: 640px) {
    .grid-cards {
      grid-template-columns: repeat(3, minmax(0, 1fr));
    }
  }
  .more {
    min-height: 2.75rem;
    border-radius: 999px;
    padding: 0 1.25rem;
    font-weight: 600;
    color: var(--color-text-primary);
    background-color: var(--color-input-bg);
  }
  .more:hover {
    background-color: var(--color-hover-bg);
  }
</style>
