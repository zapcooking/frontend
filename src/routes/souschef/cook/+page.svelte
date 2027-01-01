<script lang="ts">
  /**
   * Sous Chef cooking: Prep and Cook views for one recipe.
   *
   * Opened from the recipe page or a planned meal with a cooking context
   * (`$lib/souschef/cook/context`) saved in this tab. Everything the cook
   * changes here (servings, the current step, the view) stays in this tab's
   * session; the recipe, meal plan, grocery list and preferences are only
   * read. No AI is called: the views are built from the recipe's own text.
   */
  import { onMount, onDestroy } from 'svelte';
  import { browser } from '$app/environment';
  import { page } from '$app/stores';
  import { nip19 } from 'nostr-tools';
  import { ndk, userPublickey } from '$lib/nostr';
  import { keepersFlag } from '$lib/stores/keepers';
  import { usualSwaps } from '$lib/stores/kitchenProfile';
  import { usualSwapFor, usualSwapNote } from '$lib/souschef/cook/usualSwap';
  import { mealTotal } from '$lib/keepers/mealNutrition';
  import KeeperEndCard from '../../../components/keepers/KeeperEndCard.svelte';
  import { sousChefCookFlag } from '$lib/souschef/cook/flag';
  import {
    COOK_CONTEXT_VERSION,
    readCookingContext,
    validServings,
    type CookingContext
  } from '$lib/souschef/cook/context';
  import {
    loadRecipeForCooking,
    nourishReadDeps,
    readNourishEvidence,
    recipeLoadDeps,
    type LoadedRecipe,
    type NourishEvidence,
    type RecipeLoadResult
  } from '$lib/souschef/cook/load';
  import {
    buildCookSession,
    ingredientPrep,
    scalingMessage,
    servingsView,
    adjustServings,
    SWAP_NOTE_UNMATCHED,
    stepAfter,
    stepReviewMessage,
    swapLabel,
    SWAPPED_AMOUNT_NOTE,
    type CookSessionResult
  } from '$lib/souschef/cook/session';
  import { setBottomDockClaim } from '$lib/stores/bottomDock';
  import { extractRecipeDetails } from '$lib/recipeValidator';
  import { isPantryOnly } from '$lib/pantryPosts';
  import { askCheffyRecipeFlag } from '$lib/cheffyRecipeFlag';
  import {
    buildCookRecipeContext,
    validateRecipeCoordinate
  } from '$lib/cheffyRecipeContext';
  import {
    attachCheffyRecipe,
    cheffyAttachedRecipe,
    cheffyPendingSignInRecipe,
    cheffyRecipeDocked,
    detachCheffyRecipe,
    syncCheffyRecipe
  } from '$lib/stores/cheffyChat';
  import CheffyIcon from '../../../components/icons/CheffyIcon.svelte';
  import PanLoader from '../../../components/PanLoader.svelte';
  import CaretLeftIcon from 'phosphor-svelte/lib/CaretLeft';
  import CaretRightIcon from 'phosphor-svelte/lib/CaretRight';
  import ClockIcon from 'phosphor-svelte/lib/Clock';
  import WarningIcon from 'phosphor-svelte/lib/Warning';
  import ArrowsLeftRightIcon from 'phosphor-svelte/lib/ArrowsLeftRight';
  import LeafIcon from 'phosphor-svelte/lib/Leaf';

  const DAY_LABELS: Record<string, string> = {
    mon: 'Monday',
    tue: 'Tuesday',
    wed: 'Wednesday',
    thu: 'Thursday',
    fri: 'Friday',
    sat: 'Saturday',
    sun: 'Sunday'
  };

  let recipeParam: string | null = null;
  let sessionId: string | null = null;
  let ctx: CookingContext | null = null;
  /** True when the URL named a session this tab doesn't have (e.g. opened in a new tab). */
  let contextMissing = false;

  let load: RecipeLoadResult | null = null;
  let recipe: LoadedRecipe | null = null;
  let nourish: NourishEvidence | null = null;
  let nourishChecked = false;

  let view: 'prep' | 'cook' = 'prep';
  let stepIndex = 0;
  /** Servings for this session; starts from the context. */
  let servings: number | null = null;
  /** True once the cook changes servings on this page (label: selected for this session). */
  let servingsChanged = false;

  const STATE_PREFIX = 'zc.sousChef.cookState.v1:';

  onMount(() => {
    recipeParam = $page.url.searchParams.get('recipe');
    sessionId = $page.url.searchParams.get('s');
    const stored = readCookingContext(sessionStorage, sessionId);
    if (stored && stored.recipe === recipeParam) {
      ctx = stored;
    } else if (recipeParam) {
      contextMissing = Boolean(sessionId);
      ctx = {
        v: COOK_CONTEXT_VERSION,
        recipe: recipeParam,
        servings: null,
        servingsSource: 'recipe-yield',
        swaps: [],
        swapNote: 'none',
        origin: { kind: 'recipe' }
      };
    }
    servings = ctx?.servings ?? null;
    restoreState();
    mounted = true;
  });

  let mounted = false;
  let started = false;
  $: if (mounted && $sousChefCookFlag && !started) {
    started = true;
    void start();
  }

  function restoreState() {
    if (!sessionId || contextMissing) return;
    try {
      const raw = JSON.parse(sessionStorage.getItem(STATE_PREFIX + sessionId) || 'null');
      if (raw?.view === 'cook' || raw?.view === 'prep') view = raw.view;
      if (Number.isInteger(raw?.step) && raw.step >= 0) stepIndex = raw.step;
      if (raw?.servingsChanged === true) {
        servingsChanged = true;
        servings = raw.servings === null ? null : validServings(raw.servings);
      }
    } catch {
      /* Storage off or corrupt: start fresh. */
    }
  }

  $: if (browser && sessionId && !contextMissing && ctx) {
    try {
      sessionStorage.setItem(
        STATE_PREFIX + sessionId,
        JSON.stringify({ view, step: stepIndex, servings, servingsChanged })
      );
    } catch {
      /* Session state is a convenience. */
    }
  }

  async function start() {
    if (!ctx) {
      load = { status: 'invalid' };
      return;
    }
    load = null;
    const result = await loadRecipeForCooking(ctx.recipe, recipeLoadDeps($ndk));
    load = result;
    if (result.status !== 'ok') return;
    recipe = result.recipe;
    try {
      nourish = await readNourishEvidence(result.recipe, nourishReadDeps($ndk), {
        preferCurrent: $keepersFlag
      });
    } catch {
      nourish = null;
    }
    nourishChecked = true;
  }

  $: result =
    recipe && ctx
      ? (buildCookSession(recipe, { servings, swaps: ctx.swaps }) as CookSessionResult)
      : null;
  $: session = result?.status === 'ok' ? result.session : null;
  $: if (session && stepIndex > session.steps.length - 1) stepIndex = session.steps.length - 1;
  $: step = session ? session.steps[stepIndex] : null;
  $: prepList = session ? ingredientPrep(session) : [];
  $: laterLeadTime = session ? session.leadTime.filter((l) => l.step > 1) : [];
  $: recipeYield = recipe ? extractRecipeDetails(recipe.content).servings : null;
  $: servingsInfo = ctx
    ? servingsView(ctx, { servings, changed: servingsChanged }, recipeYield)
    : null;

  $: recipeHref = recipe
    ? `/recipe/${nip19.naddrEncode({ kind: 30023, pubkey: recipe.pubkey, identifier: recipe.identifier })}`
    : '/recipes';
  $: originLabel =
    ctx?.origin.kind === 'plan'
      ? `From your meal plan · ${DAY_LABELS[ctx.origin.day]} ${ctx.origin.slot}`
      : ctx?.origin.kind === 'cheffy'
        ? 'Found with Cheffy'
        : 'From the recipe';
  $: doneHref = ctx?.origin.kind === 'plan' ? '/my-kitchen/planner' : recipeHref;
  $: account = String($userPublickey || '')
    .trim()
    .toLowerCase();
  $: mealSwapped = Boolean(
    session && (session.swaps.length || session.swapsDropped || ctx?.swapNote === 'unreliable')
  );
  $: total = mealTotal({
    macros: nourish?.macros ?? null,
    recipeYield,
    servings: servingsInfo?.count ?? null,
    swapped: mealSwapped
  });
  function stepServings(delta: number) {
    const next = adjustServings(servingsInfo?.count ?? null, delta, recipeYield);
    if (next === null || next === servingsInfo?.count) return;
    servings = next;
    servingsChanged = true;
  }

  function resetServings() {
    servings = ctx?.servings ?? null;
    servingsChanged = false;
  }

  function go(delta: number) {
    if (!session) return;
    stepIndex = stepAfter(stepIndex, delta, session.steps.length);
  }

  $: cookCoord = ctx ? validateRecipeCoordinate(ctx.recipe) : null;
  $: canAskCheffy = Boolean(
    $askCheffyRecipeFlag &&
      recipe &&
      session &&
      cookCoord &&
      !isPantryOnly(recipe.event)
  );

  function buildCurrentCookCheffyContext(liveServings: number | null, liveStep: number | null) {
    if (!recipe || !session || !cookCoord) return null;
    // Sous correction #5: buildCookRecipeContext always builds with swaps: []
    // while scaling ingredient amounts to the servings shown on screen.
    return buildCookRecipeContext(recipe, {
      a: cookCoord,
      servings: liveServings,
      activeStep: liveStep
    });
  }

  function askCheffyAboutStep() {
    // Sous correction #6: run isPantryOnly right at tap time.
    if (!canAskCheffy || !recipe || !session || isPantryOnly(recipe.event)) return;
    const contextInput = buildCurrentCookCheffyContext(
      servingsInfo?.count ?? servings,
      view === 'cook' && step ? step.number : null
    );
    if (!contextInput) return;
    attachCheffyRecipe(contextInput, {
      surface: 'cook',
      hasSwaps: session.swaps.length > 0
    });
  }

  // Live sync when the cook presses Next/Back, switches Cook/Prep, or changes
  // servings (Check 5). Never steals focus from the page controls.
  // Reference view, step, servings, and servingsInfo lexically so Svelte 4 tracks all of them.
  $: if (browser && cookCoord && recipe && session) {
    const liveServings = servingsInfo?.count ?? servings;
    const liveStep = view === 'cook' && step ? step.number : null;
    const attached = $cheffyAttachedRecipe;
    const pending = $cheffyPendingSignInRecipe;
    if (attached?.a === cookCoord || pending?.a === cookCoord) {
      if (!$askCheffyRecipeFlag || isPantryOnly(recipe.event)) {
        detachCheffyRecipe();
      } else {
        const contextInput = buildCurrentCookCheffyContext(liveServings, liveStep);
        if (contextInput) {
          syncCheffyRecipe(contextInput, {
            surface: 'cook',
            hasSwaps: session.swaps.length > 0
          });
        }
      }
    } else if (attached && attached.a !== cookCoord) {
      detachCheffyRecipe();
    }
  }

  function onKey(e: KeyboardEvent) {
    if (view !== 'cook' || !session) return;
    if (e.defaultPrevented) return;
    const target = e.target as HTMLElement | null;
    if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
    // Check 17: arrow keys anywhere inside Cheffy (or while a modal Cheffy
    // covers the page) never change the step behind it.
    if (
      target?.closest?.('.cheffy-dialog') ||
      document.activeElement?.closest?.('.cheffy-dialog') ||
      document.querySelector('.cheffy-dialog[aria-modal="true"]')
    ) {
      return;
    }
    if (e.key === 'ArrowRight') go(1);
    else if (e.key === 'ArrowLeft') go(-1);
  }

  // Keep the screen on while cooking, where the browser allows it.
  let wakeLock: { release(): Promise<void> } | null = null;
  $: if (browser && view === 'cook' && session) void requestWakeLock();
  $: if (browser && view !== 'cook') releaseWakeLock();
  async function requestWakeLock() {
    if (wakeLock) return;
    try {
      const nav = navigator as Navigator & {
        wakeLock?: { request(type: 'screen'): Promise<{ release(): Promise<void> }> };
      };
      wakeLock = (await nav.wakeLock?.request('screen')) ?? null;
    } catch {
      wakeLock = null;
    }
  }
  function releaseWakeLock() {
    const lock = wakeLock;
    wakeLock = null;
    lock?.release().catch(() => {});
  }
  // The floating create and scroll buttons would cover Back/Next on a phone.
  $: if (browser) setBottomDockClaim('souschef-cook', view === 'cook' && Boolean(session));
  onDestroy(() => {
    if (!browser) return;
    releaseWakeLock();
    setBottomDockClaim('souschef-cook', false);
  });
</script>

<svelte:head>
  <title>{session ? `Cook ${session.title}` : 'Cook with Sous Chef'} - zap.cooking</title>
</svelte:head>

<svelte:window on:keydown={onKey} />

<div
  class="cook-shell max-w-3xl mx-auto px-4 py-6 flex flex-col gap-5"
  class:cheffy-recipe-docked={$cheffyRecipeDocked}
  data-testid="souschef-cook"
>
  {#if !$sousChefCookFlag}
    <p class="text-sm" style="color: var(--color-text-secondary);">
      Cooking with Sous Chef isn’t available yet.
    </p>
  {:else if load === null}
    <div class="flex justify-center py-16"><PanLoader /></div>
  {:else if load.status === 'invalid'}
    <div class="cook-card" role="alert" data-testid="cook-error">
      <h1 class="text-xl font-bold mb-1">Sous Chef can’t open this recipe</h1>
      <p class="text-sm text-caption">
        The link doesn’t point to a recipe. Open a recipe and choose “Cook with Sous Chef”.
      </p>
      <a class="cook-link" href="/recipes">Browse recipes</a>
    </div>
  {:else if load.status === 'not-found'}
    <div class="cook-card" role="alert" data-testid="cook-error">
      <h1 class="text-xl font-bold mb-1">Recipe not found</h1>
      <p class="text-sm text-caption">
        Sous Chef couldn’t load this recipe. It may have been deleted, or the relays didn’t answer.
        Nothing was changed.
      </p>
      <div class="flex gap-3 flex-wrap">
        <button type="button" class="cook-link" on:click={start}>Try again</button>
        {#if ctx?.origin.kind === 'plan'}<a class="cook-link" href="/my-kitchen/planner"
            >Back to your meal plan</a
          >{/if}
      </div>
    </div>
  {:else if load.status === 'not-a-recipe' || result?.status === 'no-directions'}
    <div class="cook-card" role="alert" data-testid="cook-error">
      <h1 class="text-xl font-bold mb-1">Nothing to cook step by step</h1>
      <p class="text-sm text-caption">This recipe has no directions Sous Chef can follow.</p>
      <a class="cook-link" href={recipeHref}>Open the recipe</a>
    </div>
  {:else if session}
    <!-- Header -->
    <header class="flex flex-col gap-1">
      <span class="text-xs uppercase tracking-wide text-caption">Sous Chef · {originLabel}</span>
      <h1
        class="text-2xl font-bold"
        style="color: var(--color-text-primary);"
        data-testid="cook-title"
      >
        {session.title}
      </h1>
      <a class="text-sm text-caption underline w-fit" href={recipeHref}>Original recipe</a>
    </header>

    {#if contextMissing}
      <p class="cook-note" data-testid="cook-context-missing">
        This tab doesn’t have the servings or swaps you started with, so the recipe is shown as
        written.
      </p>
    {/if}

    {#if session.swaps.length > 0}
      <section class="cook-card cook-adapted" data-testid="cook-adaptation" aria-label="Adaptation">
        <h2 class="flex items-center gap-2 font-semibold">
          <ArrowsLeftRightIcon size={18} /> Adapted for this cook
        </h2>
        <ul class="list-disc pl-5 text-sm">
          {#each session.swaps as s}
            <li>{swapLabel(s)}</li>
          {/each}
        </ul>
        <p class="text-xs text-caption">
          {ctx?.origin.kind === 'plan'
            ? 'You approved these swaps in your meal plan.'
            : 'You approved these swaps.'}
          The original recipe is unchanged.
          {#if session.stepsToReview.length}
            Steps that still need your review: {session.stepsToReview.join(', ')}.
          {:else}
            No step mentions the swapped ingredients.
          {/if}
        </p>
      </section>
    {/if}
    {#if session.swapsDropped || ctx?.swapNote === 'unreliable'}
      <p class="cook-note" data-testid="cook-swap-unmatched">{SWAP_NOTE_UNMATCHED}</p>
    {/if}

    <!-- Servings: adjustable in both views, for this session only -->
    {#if servingsInfo}
      <section class="cook-card" aria-label="Servings" data-testid="cook-servings-card">
        <div class="flex items-center justify-between gap-3 flex-wrap">
          <div class="flex flex-col">
            <h2 class="font-semibold">Servings</h2>
            <span class="text-xs text-caption" data-testid="cook-servings-label"
              >{servingsInfo.label}</span
            >
          </div>
          <div class="flex items-center gap-2">
            <button
              type="button"
              class="cook-step-btn"
              aria-label="Fewer servings"
              disabled={servingsInfo.count === null || servingsInfo.count <= 1}
              on:click={() => stepServings(-1)}
              data-testid="cook-servings-minus">−</button
            >
            <span
              class="font-semibold tabular-nums min-w-[1.5rem] text-center"
              data-testid="cook-servings">{servingsInfo.count ?? '—'}</span
            >
            <button
              type="button"
              class="cook-step-btn"
              aria-label="More servings"
              on:click={() => stepServings(1)}
              data-testid="cook-servings-plus">+</button
            >
          </div>
        </div>
        {#if servingsChanged}
          <button
            type="button"
            class="cook-link text-xs"
            on:click={resetServings}
            data-testid="cook-servings-reset"
          >
            Back to {ctx?.servingsSource === 'household'
              ? 'household preference'
              : ctx?.servingsSource === 'session'
                ? ctx.origin.kind === 'cheffy'
                  ? 'the servings you asked for'
                  : 'the servings you picked on the recipe page'
                : 'recipe yield'}
          </button>
        {/if}
        {#if view === 'prep'}
          <p class="text-sm" data-testid="cook-scaling">{scalingMessage(session, servings)}</p>
        {/if}
      </section>
    {/if}

    <!-- View switch -->
    <div
      class="flex rounded-full border w-fit overflow-hidden"
      style="border-color: var(--color-input-border);"
      role="tablist"
    >
      <button
        type="button"
        role="tab"
        aria-selected={view === 'prep'}
        class="cook-tab"
        class:is-active={view === 'prep'}
        on:click={() => (view = 'prep')}
        data-testid="cook-tab-prep">Prep</button
      >
      <button
        type="button"
        role="tab"
        aria-selected={view === 'cook'}
        class="cook-tab"
        class:is-active={view === 'cook'}
        on:click={() => (view = 'cook')}
        data-testid="cook-tab-cook">Cook</button
      >
    </div>

    {#if view === 'prep'}
      <!-- What to do first -->
      <section class="cook-card" aria-label="What to do first" data-testid="cook-first">
        <h2 class="font-semibold">What to do first</h2>
        <p class="text-sm"><strong>Start with step 1:</strong> {session.steps[0].text}</p>
        {#if laterLeadTime.length}
          <p class="text-xs text-caption">
            Read ahead: these later steps take time to get going. The steps stay in the recipe’s
            order.
          </p>
          <ul class="flex flex-col gap-1 text-sm" data-testid="cook-read-ahead">
            {#each laterLeadTime as l}
              <li><strong>Step {l.step} · {l.reason}:</strong> {l.text}</li>
            {/each}
          </ul>
        {/if}
        {#if session.prepTime || session.cookTime}
          <p class="text-xs text-caption">
            {[
              session.prepTime && `Prep ${session.prepTime}`,
              session.cookTime && `Cook ${session.cookTime}`
            ]
              .filter(Boolean)
              .join(' · ')} (as written)
          </p>
        {/if}
      </section>

      <!-- Equipment -->
      <section class="cook-card" aria-label="Equipment" data-testid="cook-equipment">
        <h2 class="font-semibold">Equipment</h2>
        {#if session.equipment.length}
          <ul class="flex flex-wrap gap-2">
            {#each session.equipment as e}
              <li class="cook-chip">{e.name} <span class="text-caption">· step {e.step}</span></li>
            {/each}
          </ul>
          <p class="text-xs text-caption">
            Found in the recipe’s directions. Check the recipe for anything it doesn’t name.
          </p>
        {:else}
          <p class="text-sm text-caption">The directions don’t name any equipment.</p>
        {/if}
      </section>

      <!-- Ingredients -->
      <section class="cook-card" aria-label="Ingredients" data-testid="cook-ingredients">
        <h2 class="font-semibold">Ingredients</h2>
        <ul class="flex flex-col gap-2 text-sm">
          {#each session.ingredients as ing}
            {@const usual = ing.swap ? null : usualSwapFor(ing.original, $usualSwaps)}
            <li data-amount={ing.amount}>
              <span class:line-through={ing.leftOut}
                >{ing.leftOut ? ing.original : ing.display}</span
              >
              {#if session.scaling === 'scaled' && ing.amount === 'as-written'}
                <span class="cook-badge" data-testid="cook-unscaled">as written</span>
              {/if}
              {#if ing.swap && !ing.leftOut}
                <span class="block text-xs text-caption"
                  >Swap for: {ing.original}. {SWAPPED_AMOUNT_NOTE}</span
                >
              {:else if ing.leftOut}
                <span class="block text-xs text-caption">Left out (approved swap).</span>
              {:else if usual}
                <span class="block text-xs text-caption" data-testid="cook-usual-swap"
                  >{usualSwapNote(usual)}</span
                >
              {/if}
            </li>
          {/each}
        </ul>
      </section>

      <!-- Ingredient prep -->
      {#if prepList.length}
        <section class="cook-card" aria-label="Ingredient prep" data-testid="cook-prep">
          <h2 class="font-semibold">Ingredient prep</h2>
          <ul class="flex flex-col gap-1 text-sm">
            {#each prepList as p}
              <li><span class="cook-chip">{p.prep.join(', ')}</span> {p.line}</li>
            {/each}
          </ul>
        </section>
      {/if}

      <!-- Nutrition: the original recipe, kept apart from the adapted dish -->
      <section class="cook-card" aria-label="Nutrition" data-testid="cook-nutrition">
        <h2 class="flex items-center gap-2 font-semibold">
          <LeafIcon size={18} /> Nourish (original recipe)
        </h2>
        {#if nourish}
          {#if $keepersFlag && !nourish.current}
            <p class="text-sm" data-testid="cook-nourish-outdated">
              This recipe changed after Nourish estimated it, so there’s no current estimate.
            </p>
          {:else}
            {#if nourish.scores}
              <p class="text-sm">
                Overall {nourish.scores.overall.score}/10 · {nourish.scores.overall.label}
              </p>
            {/if}
            {#if nourish.macros && $keepersFlag}
              {@const rough = nourish.macros.confidence === 'rough' ? 'rough estimate' : 'estimate'}
              <p class="text-sm" data-testid="cook-per-serving">
                {session.swaps.length ? 'Original recipe, per serving' : 'Per serving'} ({rough}):
                {Math.round(nourish.macros.perServing.kcal)} kcal ·
                {Math.round(nourish.macros.perServing.protein_g)} g protein ·
                {Math.round(nourish.macros.perServing.carbs_g)} g carbs ·
                {Math.round(nourish.macros.perServing.fat_g)} g fat
              </p>
              {#if total}
                <p class="text-sm" data-testid="cook-meal-total">
                  This meal, {total.servings}
                  {total.servings === 1 ? 'serving' : 'servings'} ({rough}): {total.kcal} kcal ·
                  {total.protein_g} g protein · {total.carbs_g} g carbs · {total.fat_g} g fat
                </p>
              {/if}
            {:else if nourish.macros}
              <p class="text-sm">
                Per serving of the original: {Math.round(nourish.macros.perServing.kcal)} kcal ·
                {Math.round(nourish.macros.perServing.protein_g)} g protein ·
                {Math.round(nourish.macros.perServing.carbs_g)} g carbs ·
                {Math.round(nourish.macros.perServing.fat_g)} g fat (estimate)
              </p>
            {/if}
            <p class="text-xs text-caption">
              {#if !nourish.current}This analysis may describe an earlier version of the recipe.{/if}
              Per-serving figures don’t change with the servings you cook.
              {#if session.swaps.length}
                <strong
                  >They describe the original recipe, not your adapted dish, which hasn’t been
                  estimated.</strong
                >
              {/if}
            </p>
          {/if}
        {:else if nourishChecked}
          <p class="text-sm text-caption">No Nourish analysis for this recipe yet.</p>
        {:else}
          <p class="text-sm text-caption">Checking Nourish…</p>
        {/if}
      </section>

      <button
        type="button"
        class="cook-primary"
        on:click={() => (view = 'cook')}
        data-testid="cook-start"
      >
        Start cooking
      </button>
    {:else if step}
      <!-- Cook: one step at a time -->
      <section class="flex flex-col gap-4" aria-live="polite">
        <div class="flex items-center justify-between text-sm text-caption">
          <span data-testid="cook-step-count">Step {step.number} of {session.steps.length}</span>
          <div class="flex gap-1" aria-hidden="true">
            {#each session.steps as s, i}
              <span
                class="cook-dot"
                class:is-done={i < stepIndex}
                class:is-current={i === stepIndex}
              ></span>
            {/each}
          </div>
        </div>
        <div class="cook-step-grid grid gap-4 {step.swaps.length ? 'md:grid-cols-2' : ''}">
          <div class="cook-card">
            <p class="text-lg leading-relaxed" data-testid="cook-step-text">{step.text}</p>
            {#if step.times.length}
              <div class="flex flex-wrap gap-2">
                {#each step.times as t}
                  <span class="cook-chip"><ClockIcon size={14} /> {t}</span>
                {/each}
              </div>
            {/if}
            {#if canAskCheffy}
              <div class="mt-3">
                <button
                  type="button"
                  class="ask-cheffy-btn"
                  on:click={askCheffyAboutStep}
                  aria-label={`Ask Cheffy about step ${step.number}`}
                  data-testid="cook-ask-cheffy"
                >
                  <CheffyIcon size={18} mono />
                  <span>Ask Cheffy</span>
                </button>
              </div>
            {/if}
          </div>
          {#if step.swaps.length}
            <aside class="cook-card cook-review" data-testid="cook-step-review">
              <h3 class="flex items-center gap-2 font-semibold">
                <WarningIcon size={18} /> Needs your review
              </h3>
              <ul class="list-disc pl-5 text-sm">
                {#each step.swaps as s}<li>{swapLabel(s)}</li>{/each}
              </ul>
              <p class="text-sm">{stepReviewMessage(step.swaps)}</p>
            </aside>
          {/if}
        </div>
        <div class="flex items-center justify-between gap-3">
          <button
            type="button"
            class="cook-nav"
            on:click={() => go(-1)}
            disabled={stepIndex === 0}
            data-testid="cook-back"
          >
            <CaretLeftIcon size={18} /> Back
          </button>
          {#if stepIndex < session.steps.length - 1}
            <button
              type="button"
              class="cook-primary"
              on:click={() => go(1)}
              data-testid="cook-next"
            >
              Next <CaretRightIcon size={18} />
            </button>
          {:else if !($keepersFlag && account)}
            <a class="cook-primary" href={doneHref} data-testid="cook-done">Done</a>
          {/if}
        </div>
      </section>
      {#if $keepersFlag && account && ctx && recipe && stepIndex === session.steps.length - 1}
        <!-- Re-created when the account changes, so a save can't cross accounts. -->
        {#key account}
          <KeeperEndCard pubkey={account} a={ctx.recipe} content={recipe.content} {doneHref} />
        {/key}
      {/if}
    {/if}

    <p class="text-xs text-caption" data-testid="cook-local-note">
      Changes here stay in this tab. Your recipe, meal plan, grocery list and preferences aren’t
      changed.{#if $keepersFlag && account}{' '}Make again saves this recipe to your Keepers on this
        device.{/if}
    </p>
  {/if}
</div>

<style>
  .cook-card {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    padding: 1rem;
    border-radius: 1rem;
    border: 1px solid var(--color-input-border);
    background-color: var(--color-input-bg);
    color: var(--color-text-primary);
  }
  .cook-adapted {
    border-color: rgb(249 115 22 / 0.6);
  }
  .cook-review {
    border-color: rgb(234 179 8 / 0.7);
  }
  .cook-note {
    font-size: 0.875rem;
    padding: 0.5rem 0.75rem;
    border-radius: 0.75rem;
    background-color: var(--color-input-bg);
    color: var(--color-text-secondary);
  }
  .cook-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.125rem 0.5rem;
    border-radius: 9999px;
    font-size: 0.75rem;
    border: 1px solid var(--color-input-border);
    background-color: var(--color-bg-primary);
  }
  .cook-badge {
    margin-left: 0.25rem;
    padding: 0 0.375rem;
    border-radius: 9999px;
    font-size: 0.6875rem;
    border: 1px dashed var(--color-input-border);
    color: var(--color-caption);
  }
  .cook-tab {
    padding: 0.375rem 1rem;
    font-size: 0.875rem;
    font-weight: 500;
    color: var(--color-text-primary);
  }
  .cook-tab.is-active {
    background: var(--color-action);
    color: var(--color-on-action);
  }
  .cook-step-btn {
    width: 2rem;
    height: 2rem;
    border-radius: 9999px;
    border: 1px solid var(--color-input-border);
    color: var(--color-text-primary);
  }
  .cook-step-btn:disabled,
  .cook-nav:disabled {
    opacity: 0.4;
  }
  .cook-nav {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    min-height: 44px;
    padding: 0.625rem 1rem;
    border-radius: 9999px;
    border: 1px solid var(--color-input-border);
    color: var(--color-text-primary);
  }
  .cook-primary {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.25rem;
    min-height: 44px;
    padding: 0.625rem 1.25rem;
    border-radius: 9999px;
    font-weight: 600;
    background: var(--color-action);
    color: var(--color-on-action);
  }
  .ask-cheffy-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    min-height: 44px;
    padding: 0 1rem;
    border-radius: 9999px;
    border: 1.5px solid var(--color-caption);
    background-color: var(--color-bg-primary);
    color: var(--color-text-primary);
    font-size: 0.875rem;
    font-weight: 600;
    line-height: 1.2;
    cursor: pointer;
    transition: background-color 140ms ease;
  }
  .ask-cheffy-btn:hover {
    background-color: var(--color-hover-bg);
  }
  .ask-cheffy-btn:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 2px;
  }
  /* Check 13: left-anchor the cooking column beside docked Cheffy from 1280px
     and stack any swap card under the step so nothing is covered. */
  @media (min-width: 1280px) {
    .cook-shell.cheffy-recipe-docked {
      margin-left: 0;
      margin-right: auto;
      max-width: min(48rem, calc(100% - 424px));
      padding-left: 0;
      padding-right: 0;
    }
    .cook-shell.cheffy-recipe-docked .cook-step-grid {
      grid-template-columns: minmax(0, 1fr);
    }
  }
  .cook-link {
    font-size: 0.875rem;
    text-decoration: underline;
    color: var(--color-text-primary);
    width: fit-content;
  }
  .cook-dot {
    width: 0.5rem;
    height: 0.5rem;
    border-radius: 9999px;
    background-color: var(--color-input-border);
  }
  .cook-dot.is-done {
    background-color: var(--color-caption);
  }
  .cook-dot.is-current {
    background-color: var(--color-action);
  }
</style>
