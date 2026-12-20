<script lang="ts">
  import { ndk, userPublickey, getCurrentRelayGeneration, ensureNdkConnected } from '$lib/nostr';
  import type { NDKEvent, NDKFilter, NDKSubscription } from '@nostr-dev-kit/ndk';
  import { onMount, onDestroy } from 'svelte';
  import Feed from '../../components/Feed.svelte';
  import PullToRefresh from '../../components/PullToRefresh.svelte';
  import { validateMarkdownTemplate } from '$lib/recipeValidator';
  import type { PageData } from './$types';
  import { RECIPE_TAGS, isHiddenRecipeCoordinate } from '$lib/consts';
  import { feedCacheService } from '$lib/feedCache';
  import { isBlockedFromReads } from '$lib/reads/moderationClient';
  import { hideImagelessRecipesSetting } from '$lib/recipeImageFilterSettings';
  import { isDiscoveryExcluded } from '$lib/discovery/exclusion';
  import { arrangeFeed } from '$lib/discovery/authorCap';
  import { RECIPE_FEED_CAP_WINDOW } from '$lib/discovery/config';

  function isDisplayableRecipe(event: NDKEvent): boolean {
    // Accounts held out of discovery ($lib/discovery/config) never enter the
    // feed, from the network or from this device's cached first page.
    if (isDiscoveryExcluded(event.pubkey)) return false;
    const dTag = event.tags.find((t) => t[0] === 'd')?.[1];
    if (isHiddenRecipeCoordinate(event.kind, event.pubkey, dTag)) return false;
    if (isBlockedFromReads(event)) return false;
    return validateMarkdownTemplate(event.content) !== null;
  }

  export const data: PageData = {} as PageData;

  // Pull-to-refresh refs
  let pullToRefreshEl: PullToRefresh;
  let subscription: NDKSubscription | null = null;
  // Tracked so a new loadRecipes() (e.g. pull-to-refresh) or onDestroy can
  // cancel a pending safety timeout. Without this, a stale timeout from the
  // previous load fires during the next load while `loaded` is still false
  // after the reset and forces `loaded=true` prematurely.
  let loadTimeout: ReturnType<typeof setTimeout> | null = null;
  let batchFlushTimer: ReturnType<typeof setTimeout> | null = null;

  type TabType = 'recent';
  let activeTab: TabType = 'recent';
  let events: NDKEvent[] = [];
  let loaded = false;

  // ─── "New recipes this week" pill ────────────────────────────────
  // Glanceable stat fetched from the SAME server-side proxy the /pantry
  // card uses (holds the relay secret server-side). This is a
  // nice-to-have signal, fully isolated from the recipe feed: its fetch
  // can never block or fail the feed, and any error/empty/all-zero
  // result simply hides the pill. Note the count is a superset of the
  // feed (kinds 30023 + 35000, all Pantry recipes) — an accepted product
  // choice, not filtered to match the 30023-only feed.
  interface RecipeWeek {
    week_start: string;
    count: number;
  }
  let recipeWeeks: RecipeWeek[] = [];
  let recipeWeeksMax = 0;
  let recipeWeeksLoaded = false;
  let recipeWeeksError = false;

  // Hero number = new recipes over the last 3 weeks (rolling window). A
  // shorter window reads as empty early in the week (few recipes yet); a
  // 3-week sum stays meaningful. slice(-3) safely handles a series shorter
  // than 3 elements.
  $: recentCount = recipeWeeks.slice(-3).reduce((sum, w) => sum + w.count, 0);

  // Keep the trend and active-tab underline in the selected style's accent.
  const BRAND_GRAD_FROM = 'var(--color-primary)';
  const BRAND_GRAD_TO = 'var(--color-primary)';

  // Sparkline geometry: a smooth curve over the 12-week series, y-scaled to
  // the series max (Math.max guard vs. div-by-0), with a soft gradient area
  // fill underneath and a dot on the last point to anchor "now".
  const SPARK_W = 96;
  const SPARK_H = 22;
  const SPARK_PAD = 3;
  $: sparkMax = Math.max(recipeWeeksMax, 1);
  $: sparkX = (i: number) =>
    recipeWeeks.length <= 1
      ? SPARK_W / 2
      : SPARK_PAD + (i / (recipeWeeks.length - 1)) * (SPARK_W - SPARK_PAD * 2);
  $: sparkY = (count: number) =>
    SPARK_PAD + (1 - count / sparkMax) * (SPARK_H - SPARK_PAD * 2);
  $: sparkPts = recipeWeeks.map((w, i) => ({ x: sparkX(i), y: sparkY(w.count) }));

  // Build a smooth SVG path from the points using a Catmull-Rom spline
  // converted to cubic béziers — no hard zig-zag corners like a raw
  // polyline. Falls back to a flat "M…L…" for 0/1-point edge cases.
  function smoothPath(pts: { x: number; y: number }[]): string {
    if (pts.length === 0) return '';
    if (pts.length === 1) return `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
    let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i - 1] ?? pts[i];
      const p1 = pts[i];
      const p2 = pts[i + 1];
      const p3 = pts[i + 2] ?? p2;
      const c1x = p1.x + (p2.x - p0.x) / 6;
      const c1y = p1.y + (p2.y - p0.y) / 6;
      const c2x = p2.x - (p3.x - p1.x) / 6;
      const c2y = p2.y - (p3.y - p1.y) / 6;
      d += ` C ${c1x.toFixed(1)} ${c1y.toFixed(1)} ${c2x.toFixed(1)} ${c2y.toFixed(1)} ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
    }
    return d;
  }
  $: sparkLinePath = smoothPath(sparkPts);
  // Same curve, then down to the baseline on both ends and closed — the
  // soft gradient area fill under the stroke.
  $: sparkAreaPath = sparkPts.length
    ? `${sparkLinePath} L ${sparkPts[sparkPts.length - 1].x.toFixed(1)} ${SPARK_H} L ${sparkPts[0].x.toFixed(1)} ${SPARK_H} Z`
    : '';
  $: sparkLastPoint = sparkPts.length ? sparkPts[sparkPts.length - 1] : null;

  // Show only on a clean, non-empty series AND when this week actually has
  // new recipes. Loading / error / empty / all-zero all fall through to
  // hidden — failing silent is correct for a nice-to-have signal.
  $: showTrend =
    recipeWeeksLoaded && !recipeWeeksError && recipeWeeks.length > 0 && recentCount > 0;

  async function loadRecipesByWeek() {
    try {
      const res = await fetch('/api/pantry/recipes-by-week');
      if (!res.ok) throw new Error(`stats request failed: ${res.status}`);
      const data = await res.json();
      const weeks: RecipeWeek[] = Array.isArray(data?.weeks) ? data.weeks : [];
      recipeWeeks = weeks;
      recipeWeeksMax = weeks.reduce((m, w) => Math.max(m, w.count), 0);
      recipeWeeksLoaded = true;
    } catch (err) {
      // Quiet failure — the pill just stays hidden, feed is unaffected.
      console.warn('[Recipes] weekly stats unavailable:', err);
      recipeWeeksError = true;
    }
  }

  // Cache filter for consistent cache keys
  const cacheFilter = { kinds: [30023], '#t': RECIPE_TAGS };

  // ─── Pagination ──────────────────────────────────────────────────
  // The first page (loadRecipes) fetches 100 most-recent recipes via
  // the existing path. Once that lands, an IntersectionObserver on a
  // sentinel just below the feed fires loadMoreRecipes() to walk
  // backwards in time — `until: oldestCreatedAt - 1` — and append
  // older recipes 50 at a time until the relays return EOSE with no
  // new events.
  //
  // Cache layer is unchanged: only the first page is persisted via
  // feedCacheService. Subsequent pages re-fetch on every visit. This
  // keeps the cache bounded at the cost of re-walking history when a
  // user re-opens the page mid-deep-scroll. Acceptable for v1.
  const FOLLOWUP_PAGE_SIZE = 50;
  // Don't paginate until the first page has clearly landed. Without
  // this, a sentinel that's already in-viewport on a tiny initial
  // result set can fire a follow-up before EOSE on the first batch
  // even reaches us.
  const MIN_EVENTS_BEFORE_PAGINATION = 10;
  let loadingMore = false;
  let exhausted = false;
  // Bumped on every fresh load (mount / pull-to-refresh) so an
  // in-flight pagination request from a prior session can't write
  // its results into the new state.
  let paginationGeneration = 0;
  let sentinelEl: HTMLDivElement | null = null;
  // The load-more cursor: the oldest created_at shown, or sent by a relay
  // on a load-more page whether shown or not. It can't come from the shown
  // recipes alone: a page made up entirely of recipes this feed doesn't
  // show (held out of discovery, unparseable) would otherwise be asked for
  // again and again, or read as the end of the catalog.
  let oldestFetched = Infinity;
  const noteFetched = (event: NDKEvent) => {
    const ts = event.created_at || 0;
    if (ts && ts < oldestFetched) oldestFetched = ts;
  };
  // Pages in a row with nothing to show before one load-more call gives up
  // (the next scroll tries again from where it stopped).
  const MAX_HIDDEN_PAGES_PER_LOAD = 6;
  let intersectionObserver: IntersectionObserver | null = null;

  // Sort events by created_at descending (most recent first)
  $: sortedEvents = [...events].sort((a, b) => (b.created_at || 0) - (a.created_at || 0));

  $: displayEvents = sortedEvents;

  // ─── Author spread ──────────────────────────────────────────────
  // No author takes more than RECIPE_FEED_AUTHOR_CAP of any block of
  // RECIPE_FEED_CAP_WINDOW cards, from the top of the feed down
  // ($lib/discovery/config). Feed applies `arrange` to the cards it is about
  // to render, so the cap counts what the reader sees (after mutes and
  // "Images only"). Over-cap recipes move to the next block, not out of the
  // feed: a prolific cook shows up all the way down, spread among others.
  //
  // Recipes over the cap for the block still being filled are held until
  // more results arrive. While any are held and the end of the feed is on
  // screen, older pages keep loading (the sentinel alone wouldn't fire again
  // if a page added nothing visible). Held recipes are released, in ranking
  // order, when the relays run out, or when the first block can't be filled
  // (a fetch fails, or OPENING_FILL_MAX_PAGES is spent), so a small catalog
  // shows a short opening and then everything else.
  const OPENING_FILL_MAX_PAGES = 8;
  let firstPageSettled = false;
  let openingFillPages = 0;
  // Latched: once the first block is given up on, held recipes stay released.
  let openingGaveUp = false;
  let heldCount = 0;
  let shownCount = 0;
  let sentinelInView = false;

  $: canPaginate = events.length >= MIN_EVENTS_BEFORE_PAGINATION;
  $: sourceExhausted = exhausted || openingGaveUp || (firstPageSettled && !canPaginate);
  $: openingShort = shownCount < RECIPE_FEED_CAP_WINDOW;

  function makeArrange(release: boolean) {
    return (visible: NDKEvent[]) => {
      const arranged = arrangeFeed(visible, (e) => e.pubkey, { sourceExhausted: release });
      heldCount = arranged.held;
      shownCount = arranged.visible.length;
      return arranged.visible;
    };
  }
  $: arrangeFeedCards = makeArrange(sourceExhausted);

  $: if (
    heldCount > 0 &&
    (openingShort || sentinelInView) &&
    firstPageSettled &&
    loaded &&
    !loadingMore &&
    !sourceExhausted
  ) {
    loadMoreRecipes(openingShort);
  }

  async function loadRecipes(skipCache = false) {
    const perfStart = performance.now();

    // Cancel any pending safety timeout from a prior load so it can't fire
    // during this load's `loaded=false` reset window and flip the flag early.
    if (loadTimeout) {
      clearTimeout(loadTimeout);
      loadTimeout = null;
    }
    if (batchFlushTimer) {
      clearTimeout(batchFlushTimer);
      batchFlushTimer = null;
    }

    // Invalidate any in-flight pagination so its results don't bleed
    // into this fresh load. Reset exhaustion + spinner so the sentinel
    // can re-fire once the first page settles.
    paginationGeneration++;
    loadingMore = false;
    exhausted = false;
    firstPageSettled = false;
    oldestFetched = Infinity;
    openingFillPages = 0;
    openingGaveUp = false;

    // Capture relay generation at start to detect stale data from relay switches
    const startGeneration = getCurrentRelayGeneration();

    try {
      // Stop existing subscription if any
      if (subscription) {
        subscription.stop();
        subscription = null;
      }

      // Check cache FIRST — before awaiting NDK WebSocket connections — so
      // returning visitors paint immediately from IndexedDB.
      if (!skipCache) {
        try {
          const cached = await feedCacheService.getCachedFeed({
            filter: cacheFilter,
            backgroundRefresh: true // Will refresh in background if stale
          });

          if (cached && cached.length > 0) {
            // Check generation hasn't changed during cache fetch
            if (getCurrentRelayGeneration() !== startGeneration) {
              console.log('🚫 Relay changed during cache fetch, ignoring cached data');
            } else {
              // Filter cached events for valid (non-hidden) recipes
              events = cached.filter(isDisplayableRecipe);
              loaded = true;
              firstPageSettled = true;
              console.log(`⚡ Cache hit: ${events.length} recipes in ${(performance.now() - perfStart).toFixed(0)}ms`);
              return;
            }
          }
        } catch (cacheError) {
          console.warn('Cache read failed, falling back to network:', cacheError);
        }
      }

      // Wait for NDK to connect before subscribing. Mirrors /polls' pattern.
      // On SvelteKit client-side nav from another tab, NDK may already be
      // connected — this is a near no-op in that case.
      try {
        await ensureNdkConnected();
      } catch {
        console.warn('[Recent] NDK connection timed out, trying anyway');
      }

      if (!$ndk) {
        console.warn('NDK not available, skipping subscription');
        loaded = true;
        firstPageSettled = true;
        return;
      }

      // Reset state for network fetch
      events = [];
      loaded = false;

      // Reduced limit from 256 to 100 for faster EOSE; closeOnEose prevents
      // leaking an open subscription after the initial page finishes.
      let filter: NDKFilter = { limit: 100, kinds: [30023], '#t': RECIPE_TAGS };
      subscription = $ndk.subscribe(filter, { closeOnEose: true });

      const fetchedEvents: NDKEvent[] = [];
      const seenIds = new Set<string>();

      const flushFetched = () => {
        if (batchFlushTimer) {
          clearTimeout(batchFlushTimer);
          batchFlushTimer = null;
        }
        if (getCurrentRelayGeneration() !== startGeneration) return;
        events = [...fetchedEvents];
      };

      subscription.on('event', (event: NDKEvent) => {
        // Ignore events from old relay generation (prevents stale data on relay switch)
        if (getCurrentRelayGeneration() !== startGeneration) {
          console.log('🚫 Ignoring event from old relay generation');
          return;
        }

        if (!event.id || seenIds.has(event.id)) return;
        if (isDisplayableRecipe(event)) {
          seenIds.add(event.id);
          fetchedEvents.push(event);

          // Progressive paint on FIRST valid event (was: >= 12), then batch
          // subsequent incoming events every 100ms instead of re-sorting &
          // re-rendering the entire recipe grid on every single event.
          if (!loaded) {
            loaded = true;
            flushFetched();
            console.log(`🚀 First paint: ${fetchedEvents.length} recipes in ${(performance.now() - perfStart).toFixed(0)}ms`);
          } else if (!batchFlushTimer) {
            batchFlushTimer = setTimeout(flushFetched, 100);
          }
        }
      });

      subscription.on('eose', async () => {
        // Check generation before finalizing
        if (getCurrentRelayGeneration() !== startGeneration) {
          console.log('🚫 Relay changed during fetch, discarding results');
          return;
        }

        flushFetched();
        loaded = true;
        firstPageSettled = true;
        console.log(`📡 Network load complete: ${fetchedEvents.length} recipes in ${(performance.now() - perfStart).toFixed(0)}ms`);

        // Cache the fetched events for next time
        if (fetchedEvents.length > 0) {
          try {
            await feedCacheService.setCachedFeed(fetchedEvents, {
              filter: cacheFilter
            });
            console.log(`💾 Cached ${fetchedEvents.length} recipes`);
          } catch (cacheError) {
            console.warn('Failed to cache feed:', cacheError);
          }
        }
      });

      // Safety timeout: flip loaded after 10s if neither an event nor EOSE
      // reached us. Prevents a stuck skeleton when SvelteKit nav lands on
      // /recipes and NDK's cache replay emits before handlers can attach,
      // or when EOSE is otherwise delayed. Mirrors /polls' timeout pattern.
      // Tracked in `loadTimeout` so a subsequent loadRecipes() call or
      // onDestroy can cancel it.
      loadTimeout = setTimeout(() => {
        loadTimeout = null;
        flushFetched();
        if (!loaded) {
          console.warn(`[Recent] Load timeout after 10s with ${fetchedEvents.length} events, forcing loaded=true`);
          loaded = true;
        }
        firstPageSettled = true;
      }, 10000);

    } catch (error) {
      console.error(error);
      loaded = true;
      firstPageSettled = true;
    }
  }

  /**
   * Fetch older recipes by walking the `created_at` cursor backwards.
   * Single-flight (loadingMore guards re-entry), relay-generation +
   * paginationGeneration guards drop stale results from prior sessions
   * or relay swaps. EOSE with zero new events flips `exhausted` so the
   * sentinel stops firing.
   */
  async function loadMoreRecipes(fillingOpening = false) {
    if (!$ndk || loadingMore || exhausted) return;
    if (!loaded) return;
    if (events.length < MIN_EVENTS_BEFORE_PAGINATION) return;

    // Walk back from the cursor (see `oldestFetched`).
    // `until` is exclusive in some relay implementations and inclusive in
    // others, so we subtract 1 to be safe — we'd rather miss a duplicate
    // event (deduped by id below anyway) than fetch the same recipe twice.
    for (const e of events) noteFetched(e);
    if (!isFinite(oldestFetched)) return;

    const startGeneration = getCurrentRelayGeneration();
    const localGen = ++paginationGeneration;
    loadingMore = true;
    if (fillingOpening) openingFillPages++;
    const stale = () =>
      getCurrentRelayGeneration() !== startGeneration || localGen !== paginationGeneration;

    let sub: NDKSubscription | null = null;
    let safetyTimeout: ReturnType<typeof setTimeout> | null = null;

    try {
      const seen = new Set(events.map((e) => e.id));
      // A page can come back with recipes but none to show. That is not the
      // end of the catalog: keep walking, a bounded number of pages per call.
      for (let page = 0; page < MAX_HIDDEN_PAGES_PER_LOAD; page++) {
        const until = oldestFetched - 1;
        const filter: NDKFilter = {
          kinds: [30023],
          '#t': RECIPE_TAGS,
          limit: FOLLOWUP_PAGE_SIZE,
          until
        };
        // closeOnEose so this subscription self-cleans after EOSE — we
        // don't need a long-lived sub for a one-off pagination fetch.
        sub = $ndk.subscribe(filter, { closeOnEose: true });
        const newEvents: NDKEvent[] = [];
        let received = 0;

        sub.on('event', (event: NDKEvent) => {
          if (stale()) return;
          if (seen.has(event.id)) return;
          seen.add(event.id);
          received++;
          noteFetched(event);
          if (isDisplayableRecipe(event)) {
            newEvents.push(event);
          }
        });

        await new Promise<void>((resolve) => {
          const finish = () => {
            if (safetyTimeout) {
              clearTimeout(safetyTimeout);
              safetyTimeout = null;
            }
            resolve();
          };
          sub!.on('eose', finish);
          // Safety: some relay sets never EOSE for a small window of
          // time. Cap the wait so the spinner can't spin forever.
          safetyTimeout = setTimeout(finish, 8000);
        });
        try {
          sub.stop();
        } catch {
          // Already stopped from closeOnEose — ignore.
        }

        if (stale()) return;

        if (received === 0) {
          exhausted = true;
          console.log('[Recipes] pagination exhausted — no older recipes returned');
          break;
        }
        if (newEvents.length > 0) {
          events = [...events, ...newEvents];
          // Log the exact `until` we asked the relays for so log lines line
          // up with the actual subscription filter when debugging "why
          // didn't this older recipe come back?"
          console.log(
            `[Recipes] pagination +${newEvents.length} (total ${events.length}, until=${until})`
          );
          break;
        }
        console.log(`[Recipes] pagination: ${received} older recipes, none to show (until=${until})`);
      }
    } catch (err) {
      console.warn('[Recipes] pagination failed:', err);
      // Don't keep a short opening waiting on a fetch that can't finish.
      // (Further down, the next scroll simply tries again.)
      if (fillingOpening && localGen === paginationGeneration) openingGaveUp = true;
    } finally {
      try {
        sub?.stop();
      } catch {
        // Already stopped from closeOnEose — ignore.
      }
      if (safetyTimeout) clearTimeout(safetyTimeout);
      // The first block still isn't full after OPENING_FILL_MAX_PAGES:
      // release what's held rather than keep the feed short.
      if (
        fillingOpening &&
        openingFillPages >= OPENING_FILL_MAX_PAGES &&
        localGen === paginationGeneration
      ) {
        openingGaveUp = true;
      }
      loadingMore = false;
    }
  }

  /** Tracks the DOM node we're currently observing so we can detect when
   *  Svelte has remounted the sentinel (pull-to-refresh sets loaded=false
   *  → {#if} unmounts → bind:this nulls → loaded flips back true → new
   *  node → bind:this assigns a fresh reference) and re-observe it. */
  let observedSentinel: HTMLDivElement | null = null;

  function setupIntersectionObserver() {
    if (!sentinelEl) return;
    if (typeof IntersectionObserver === 'undefined') return;
    // Idempotent: if we're already observing the current sentinel, no-op.
    if (intersectionObserver && observedSentinel === sentinelEl) return;
    teardownIntersectionObserver();
    intersectionObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          sentinelInView = entry.isIntersecting;
          if (entry.isIntersecting) {
            loadMoreRecipes();
          }
        }
      },
      // Pre-fetch when the sentinel is within 400px of the viewport so
      // the next page lands before the user actually hits the bottom.
      { rootMargin: '400px' }
    );
    intersectionObserver.observe(sentinelEl);
    observedSentinel = sentinelEl;
  }

  function teardownIntersectionObserver() {
    sentinelInView = false;
    if (intersectionObserver) {
      intersectionObserver.disconnect();
      intersectionObserver = null;
    }
    observedSentinel = null;
  }

  // Attach / re-attach the observer based on the current sentinel.
  // Pull-to-refresh and exhaustion both unmount the sentinel via the
  // {#if loaded && !exhausted} block, which nulls `sentinelEl`. Without
  // an explicit teardown branch the old observer would keep watching
  // a now-detached node and lazy-load would silently stop working
  // after the first refresh. Combining setup + teardown in one
  // reactive statement closes that gap and also handles the case where
  // the sentinel node is replaced (svelte unmount → remount produces
  // a new HTMLElement reference).
  $: if (loaded && events.length >= MIN_EVENTS_BEFORE_PAGINATION && sentinelEl) {
    if (observedSentinel !== sentinelEl) {
      setupIntersectionObserver();
    }
  } else if (intersectionObserver) {
    teardownIntersectionObserver();
  }

  async function handleRefresh() {
    try {
      // Skip cache on pull-to-refresh to get fresh data
      await loadRecipes(true);
      // Wait a bit for events to start coming in
      await new Promise(resolve => setTimeout(resolve, 1000));
    } finally {
      // Always complete the pull-to-refresh
      pullToRefreshEl?.complete();
    }
  }

  onMount(() => {
    loadRecipes();
    // Fire-and-forget: isolated from the feed so a stats failure or slow
    // response can never affect recipe loading.
    loadRecipesByWeek();
  });

  onDestroy(() => {
    if (subscription) {
      subscription.stop();
      subscription = null;
    }
    // Cancel a pending safety timeout so it can't fire on a destroyed
    // component and log a spurious warn.
    if (loadTimeout) {
      clearTimeout(loadTimeout);
      loadTimeout = null;
    }
    if (batchFlushTimer) {
      clearTimeout(batchFlushTimer);
      batchFlushTimer = null;
    }
    // Detach the lazy-load observer so it doesn't fire callbacks
    // against a destroyed component on SPA back-nav.
    teardownIntersectionObserver();
    // Bumping the generation invalidates any in-flight pagination
    // promise so it short-circuits before mutating freed state.
    paginationGeneration++;
  });
</script>

<svelte:head>
  <title>Recipes - zap.cooking</title>
  <meta name="description" content="Browse all recipes on zap.cooking" />
  <meta property="og:url" content="https://zap.cooking/recipes" />
  <meta property="og:type" content="website" />
  <meta property="og:title" content="Recipes - zap.cooking" />
  <meta property="og:description" content="Browse all recipes on zap.cooking" />
  <meta property="og:image" content="https://zap.cooking/social-share.png" />

  <meta name="twitter:card" content="summary_large_image" />
  <meta property="twitter:domain" content="zap.cooking" />
  <meta property="twitter:url" content="https://zap.cooking/recipes" />
  <meta name="twitter:title" content="Recipes - zap.cooking" />
  <meta name="twitter:description" content="Browse all recipes on zap.cooking" />
  <meta property="twitter:image" content="https://zap.cooking/social-share.png" />
</svelte:head>

<PullToRefresh bind:this={pullToRefreshEl} on:refresh={handleRefresh}>
<div class="flex flex-col gap-4 max-w-full md:max-w-none">
  <!-- Header with toggle -->
  <div class="flex flex-col gap-3">
    <!-- Tabs -->
    <div class="flex w-full border-b" style="border-color: var(--color-input-border)">
      <button
        on:click={() => { activeTab = 'recent'; }}
        class="flex-1 py-2.5 text-sm font-medium transition-colors relative cursor-pointer text-center"
        style="color: {activeTab === 'recent' ? 'var(--color-text-primary)' : 'var(--color-text-secondary)'}"
      >
        Recipes
        {#if activeTab === 'recent'}
          <span class="absolute bottom-0 left-0 right-0 h-0.5 bg-gradient-to-r from-primary to-primary"></span>
        {/if}
      </button>
      <a
        href="/packs"
        class="flex-1 py-2.5 text-sm font-medium transition-colors relative cursor-pointer text-center"
        style="color: var(--color-text-secondary)"
      >
        Packs
      </a>
    </div>

    <!-- Quiet, brand-aligned "new recipes" trend. No container/card: a
         brand-orange hero number (rolling 3-week new-recipe count) + up-arrow,
         a muted label, and a smooth orange→amber sparkline anchored with a dot
         on the latest week. Hidden while loading and on any error/empty/
         all-zero result. Never blocks the feed. -->
    {#if showTrend}
      <div
        class="flex items-center gap-1.5 pt-1"
        title="New recipes added to the Pantry over the last 3 weeks (line is weekly, UTC)"
      >
        <span class="text-sm font-semibold leading-none" style="color: var(--color-primary)">
          <span aria-hidden="true">↑</span>{recentCount}
        </span>
        <span class="text-xs leading-none" style="color: var(--color-text-secondary)"
          >new recipes</span
        >
        <svg
          class="shrink-0"
          width={SPARK_W}
          height={SPARK_H}
          viewBox="0 0 {SPARK_W} {SPARK_H}"
          fill="none"
          role="img"
          aria-label="New recipes per week over the last {recipeWeeks.length} weeks"
        >
          <defs>
            <linearGradient id="recipesTrendStroke" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stop-color={BRAND_GRAD_FROM} />
              <stop offset="100%" stop-color={BRAND_GRAD_TO} />
            </linearGradient>
            <linearGradient id="recipesTrendFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color={BRAND_GRAD_FROM} stop-opacity="0.20" />
              <stop offset="100%" stop-color={BRAND_GRAD_FROM} stop-opacity="0" />
            </linearGradient>
          </defs>
          <path d={sparkAreaPath} fill="url(#recipesTrendFill)" stroke="none" />
          <path
            d={sparkLinePath}
            fill="none"
            stroke="url(#recipesTrendStroke)"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
          {#if sparkLastPoint}
            <circle cx={sparkLastPoint.x.toFixed(1)} cy={sparkLastPoint.y.toFixed(1)} r="2" fill={BRAND_GRAD_TO} />
          {/if}
        </svg>
      </div>
    {/if}

    <!-- Orientation text for signed-out users -->
    {#if $userPublickey === ''}
      <div class="pt-1">
        <p class="text-sm text-caption">
          Latest recipes, freshly published.
        </p>
      </div>
    {/if}
  </div>

  <div class="flex flex-col gap-2">
    <!-- Compact "Images only" switch — same setting as Settings → Content
         Filters, surfaced next to the grid it filters. -->
    <div class="flex items-center justify-end gap-2 pb-3">
      <span class="text-xs" style="color: var(--color-text-secondary)">Images only</span>
      <button
        role="switch"
        aria-checked={$hideImagelessRecipesSetting}
        aria-label="Hide recipes without images"
        title="Hide recipes without images (applies to all recipe grids)"
        class="relative w-9 h-5 rounded-full transition-colors cursor-pointer flex-shrink-0 {$hideImagelessRecipesSetting
          ? 'bg-action'
          : 'bg-[var(--color-light-accent-gray,var(--color-gray-300))]'}"
        on:click={() => hideImagelessRecipesSetting.setEnabled(!$hideImagelessRecipesSetting)}
      >
        <span
          class="absolute top-0.5 left-0.5 w-4 h-4 bg-white rounded-full shadow transition-transform {$hideImagelessRecipesSetting
            ? 'translate-x-4'
            : ''}"
        ></span>
      </button>
    </div>

    <Feed events={displayEvents} hideHide={true} {loaded} arrange={arrangeFeedCards} />

    {#if loaded && !exhausted}
      <!-- Sentinel: when this scrolls into view (or within 400px of it)
           the IntersectionObserver fires loadMoreRecipes(). The spinner
           inside is a visible signal during the fetch; the empty state
           when not loadingMore keeps the sentinel measurable so the
           observer can detect intersection. -->
      <div
        bind:this={sentinelEl}
        class="py-6 flex items-center justify-center text-caption text-sm"
      >
        {#if loadingMore}
          <div
            class="w-5 h-5 rounded-full border-2 border-primary border-t-primary animate-spin mr-2"
          ></div>
          <span>Loading more recipes…</span>
        {/if}
      </div>
    {:else if exhausted && events.length > 0}
      <p class="py-6 text-center text-xs text-caption">
        That's every recipe we know about. ⚡️
      </p>
    {/if}
  </div>
</div>
</PullToRefresh>