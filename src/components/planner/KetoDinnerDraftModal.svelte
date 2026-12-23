<script lang="ts">
  /**
   * Keto-friendly dinner draft (cooking preferences beta), opened from Cheffy.
   *
   * Everything up to approval runs on this device: discovery of saved and
   * community recipes, Nourish evidence (read from this device's cache and
   * the published analyses, never computed), ranking and drafting. No AI
   * provider is called. The cook then approves the meal-plan update and the
   * grocery additions separately; neither happens on its own.
   */
  import { createEventDispatcher } from 'svelte';
  import { get } from 'svelte/store';
  import { nip19 } from 'nostr-tools';
  import { ndk, userPublickey } from '$lib/nostr';
  import { parseCoordinate } from '$lib/coordinate';
  import { plannerStore } from '$lib/stores/plannerStore';
  import { groceryStore, LockedListError } from '$lib/stores/groceryStore';
  import { askAgain, type AskAgain } from '$lib/askAgain';
  import GroceryLockedNotice from '../grocery/GroceryLockedNotice.svelte';
  import { pantryStore, pantryItems, pantryInitialized } from '$lib/stores/pantryStore';
  import { activeKitchenProfile } from '$lib/stores/kitchenProfile';
  import { loadRecipeLinesByATag } from '$lib/grocery/weekGenerate';
  import { buildGrocerySnapshot, type GrocerySnapshot } from '$lib/grocery/requirements';
  import { groceryListTitle } from '$lib/mealplan/groceryGeneration';
  import { weekDisplayRange } from '$lib/mealplan/week';
  import type { MealPlan, MealPlanDayKey } from '$lib/mealplan/schema';
  import {
    describeDraftValue,
    resolveKetoDraftSettings,
    type DraftValue,
    type KetoDinnerAsk,
    type KetoDraftSettings
  } from '$lib/mealplan/ketoDraft/request';
  import {
    buildKetoDraft,
    dayName,
    gapMessage,
    carbLimitBar,
    mealFromAdaptation,
    mealFromMatch,
    mealFromUnverified,
    nextUnusedMatch,
    type DraftMeal,
    type KetoDraft
  } from '$lib/mealplan/ketoDraft/draft';
  import { DEFAULT_CARB_FILTER_LABEL, carbBarWords, evidenceLines } from '$lib/mealplan/ketoDraft/evidence';
  import { ADAPTATION_CARB_NOTE, adaptationSummary } from '$lib/mealplan/ketoDraft/adaptations';
  import {
    draftGroceryRows,
    hasUnscaledAmount,
    notesWithAdaptation,
    placeableMeals,
    scalingMessage,
    type MealScaling
  } from '$lib/mealplan/ketoDraft/approval';
  import {
    defaultKetoDiscoveryDeps,
    discoverKetoCandidates
  } from '$lib/mealplan/ketoDraft/discover';
  import {
    CARB_LIMIT_MAX,
    CARB_LIMIT_MIN,
    HOUSEHOLD_SERVINGS_MAX,
    HOUSEHOLD_SERVINGS_MIN,
    WEEKNIGHT_MINUTES_MAX,
    WEEKNIGHT_MINUTES_MIN,
    sanitizeCarbLimit,
    sanitizeHouseholdServings,
    sanitizeWeeknightMinutes
  } from '$lib/kitchenProfile/profile';
  import Modal from '../Modal.svelte';
  import Button from '../Button.svelte';
  import CheffyAvatar from '../CheffyAvatar.svelte';

  export let open = false;
  export let ask: KetoDinnerAsk | null = null;

  const dispatch = createEventDispatcher<{ close: void }>();

  type Step = 'form' | 'working' | 'review';
  type Field = 'servings' | 'maxMinutes' | 'carbLimit';

  let step: Step = 'form';
  /** As resolved when the modal opened (the form's starting point). */
  let base: KetoDraftSettings | null = null;
  /** What the current draft was built with. */
  let settings: KetoDraftSettings | null = null;
  // Form values (strings or numbers from number inputs) and who set them.
  let form: Record<Field, string | number | null> = { servings: '', maxMinutes: '', carbLimit: '' };
  let edited: Record<Field, boolean> = { servings: false, maxMinutes: false, carbLimit: false };
  /** The carb limit's operator: "under" (<) or "at most" (≤). */
  let carbAtMost = false;
  let days: MealPlanDayKey[] = [];
  let error: string | null = null;
  let draft: KetoDraft | null = null;
  let meals: DraftMeal[] = [];
  let removedDays: MealPlanDayKey[] = [];
  let adaptationChoice: Partial<Record<MealPlanDayKey, string>> = {};
  let unverifiedChoice: Partial<Record<MealPlanDayKey, string>> = {};
  let planStatus: string | null = null;
  let planApplied = false;
  let grocery: GrocerySnapshot | null = null;
  let groceryFor = '';
  let groceryStatus: string | null = null;
  let groceryApplied = false;
  let groceryLoading = false;
  /** Stopped because a list that couldn't be unlocked may be this week's. */
  let groceryLocked = false;
  let groceryScaling: MealScaling[] = [];
  let groceryUnscaled: Set<string> = new Set();

  let wasOpen = false;
  $: {
    if (open && !wasOpen) reset();
    wasOpen = open;
  }

  function reset() {
    step = 'form';
    error = null;
    draft = null;
    meals = [];
    removedDays = [];
    adaptationChoice = {};
    unverifiedChoice = {};
    planStatus = null;
    planApplied = false;
    clearGrocery();
    base = ask ? resolveKetoDraftSettings(ask, get(activeKitchenProfile)) : null;
    settings = base;
    edited = { servings: false, maxMinutes: false, carbLimit: false };
    form = {
      servings: base?.servings ? String(base.servings.value) : '',
      maxMinutes: base?.maxMinutes ? String(base.maxMinutes.value) : '',
      carbLimit: base?.carbLimit ? String(base.carbLimit.value) : ''
    };
    carbAtMost = base?.carbLimit?.atMost === true;
    days = base ? [...base.days] : [];
  }

  function clearGrocery() {
    grocery = null;
    groceryScaling = [];
    groceryUnscaled = new Set();
    groceryFor = '';
    groceryStatus = null;
    groceryLocked = false;
    groceryApplied = false;
  }

  function close() {
    open = false;
    dispatch('close');
  }

  function onInput(field: Field, e: Event) {
    const raw = (e.currentTarget as HTMLInputElement).value;
    edited = { ...edited, [field]: true };
    form = { ...form, [field]: raw === '' ? null : Number(raw) };
  }

  function text(v: string | number | null): string {
    return v == null ? '' : String(v).trim();
  }

  /** A form value as a draft value: the cook's edit applies to this draft only. */
  function valueOf(field: Field, sanitize: (n: number) => number | undefined): DraftValue | null | 'invalid' {
    const t = text(form[field]);
    if (!t) return null;
    const n = sanitize(Number(t));
    if (n === undefined || !/^\d+$/.test(t)) return 'invalid';
    const original = base?.[field];
    if (!edited[field] && original && original.value === n) return original;
    return { value: n, from: 'request' };
  }

  function toggleDay(day: MealPlanDayKey) {
    days = days.includes(day) ? days.filter((d) => d !== day) : [...days, day];
  }

  function currentPlan(weekId: string): MealPlan | null {
    const week = get(plannerStore).weeks[weekId];
    return week && week.status === 'ok' ? week.plan : null;
  }

  function weekReadOnly(weekId: string): boolean {
    const week = get(plannerStore).weeks[weekId];
    return !week || week.status !== 'ok' || week.readOnly;
  }

  async function findDinners() {
    if (!base) return;
    error = null;
    const servings = valueOf('servings', sanitizeHouseholdServings);
    const maxMinutes = valueOf('maxMinutes', sanitizeWeeknightMinutes);
    const carbLimit = valueOf('carbLimit', sanitizeCarbLimit);
    if (servings === 'invalid') {
      error = `Servings must be a whole number from ${HOUSEHOLD_SERVINGS_MIN} to ${HOUSEHOLD_SERVINGS_MAX}.`;
      return;
    }
    if (maxMinutes === 'invalid') {
      error = `Max time must be a whole number of minutes from ${WEEKNIGHT_MINUTES_MIN} to ${WEEKNIGHT_MINUTES_MAX}.`;
      return;
    }
    if (carbLimit === 'invalid') {
      error = `The carb limit must be a whole number of grams from ${CARB_LIMIT_MIN} to ${CARB_LIMIT_MAX}.`;
      return;
    }
    if (days.length === 0) {
      error = 'Pick at least one weekday.';
      return;
    }
    const carbValue =
      carbLimit === null
        ? null
        : carbLimit.from === 'saved' && base.carbLimit?.atMost === carbAtMost
          ? { ...carbLimit, atMost: carbAtMost }
          : { value: carbLimit.value, from: 'request' as const, atMost: carbAtMost };
    settings = {
      ...base,
      servings,
      maxMinutes,
      carbLimit: carbValue,
      days: base.days.filter((d) => days.includes(d))
    };
    step = 'working';
    try {
      const n = get(ndk);
      const pk = get(userPublickey);
      if (!n || !pk) throw new Error('Sign in to draft dinners.');
      await plannerStore.goToWeek(settings.weekId);
      const loadedWeek = get(plannerStore).weeks[settings.weekId];
      if (!loadedWeek || loadedWeek.status === 'load-failed') {
        throw new Error('That week couldn’t be loaded. Check your connection and try again.');
      }
      if (weekReadOnly(settings.weekId)) {
        throw new Error('That week can’t be edited here, so no draft was made.');
      }
      const plan = currentPlan(settings.weekId);
      if (buildKetoDraft({ settings, candidates: [], plan }).openSlots === 0) {
        throw new Error('These dinners are already planned. Try a different week or choose an open day.');
      }
      const profile = get(activeKitchenProfile);
      if (profile.pantryFirst && !get(pantryInitialized)) await pantryStore.load();
      const candidates = await discoverKetoCandidates({
        deps: defaultKetoDiscoveryDeps(n, pk),
        // Saved "pantry first" ranks on this device only; nothing is sent.
        pantry: profile.pantryFirst ? get(pantryItems) : undefined
      });
      draft = buildKetoDraft({ settings, candidates, plan: currentPlan(settings.weekId) });
      meals = draft.meals;
      removedDays = [];
      step = 'review';
    } catch (err) {
      error = err instanceof Error ? err.message : 'Couldn’t make a draft.';
      step = 'form';
    }
  }

  // ── Review edits ──────────────────────────────────────────────
  function tryAnother(meal: DraftMeal) {
    if (!draft) return;
    const alt = nextUnusedMatch(draft, meals, meal);
    if (!alt) return;
    meals = meals.map((m) => (m.day === meal.day ? mealFromMatch(meal.day, alt) : m));
    clearGrocery();
  }

  function remove(meal: DraftMeal) {
    meals = meals.filter((m) => m.day !== meal.day);
    removedDays = [...removedDays, meal.day];
    clearGrocery();
  }

  function addAdaptation(day: MealPlanDayKey) {
    const a = adaptationChoice[day];
    const idea = draft?.adaptations.find((x) => x.a === a);
    if (!idea) return;
    meals = [...meals.filter((m) => m.day !== day), mealFromAdaptation(day, idea)].sort(
      (x, y) => order(x.day) - order(y.day)
    );
    removedDays = removedDays.filter((d) => d !== day);
    clearGrocery();
  }

  function addUnverified(day: MealPlanDayKey) {
    const a = unverifiedChoice[day];
    const c = draft?.tagged.find((x) => x.a === a);
    if (!c) return;
    meals = [...meals.filter((m) => m.day !== day), mealFromUnverified(day, c)].sort(
      (x, y) => order(x.day) - order(y.day)
    );
    removedDays = removedDays.filter((d) => d !== day);
    clearGrocery();
  }

  const ORDER: MealPlanDayKey[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
  function order(d: MealPlanDayKey) {
    return ORDER.indexOf(d);
  }

  $: usedAs = new Set(meals.map((m) => m.a));
  $: carbBar = settings ? carbLimitBar(settings) : null;
  $: availableTagged = draft ? draft.tagged.filter((x) => !usedAs.has(x.a)) : [];
  $: gapCtx = {
    carbLimit: carbBar,
    matchCount: draft?.matches.length ?? 0,
    openSlots: draft?.openSlots ?? 0,
    adaptationCount: draft?.adaptations.length ?? 0,
    unverifiedOptionCount: draft?.tagged.length ?? 0
  };
  $: visibleGaps = draft
    ? draft.gaps.filter((g) => !meals.some((m) => m.day === g.day))
    : [];
  $: openDays = [
    ...visibleGaps.filter((g) => g.reason === 'no-match').map((g) => g.day),
    ...removedDays.filter((d) => !meals.some((m) => m.day === d))
  ];

  function recipeHref(a: string): string | null {
    const c = parseCoordinate(a);
    if (!c) return null;
    try {
      return `/recipe/${nip19.naddrEncode(c)}`;
    } catch {
      return null;
    }
  }

  // ── Approval 1: meal plan ─────────────────────────────────────
  function approvePlan() {
    if (!settings || meals.length === 0) return;
    const weekId = settings.weekId;
    const plan = currentPlan(weekId);
    const placeable = placeableMeals(meals, plan);
    if (placeable.length === 0) {
      planStatus = 'Those dinners already have meals now, so nothing was changed.';
      return;
    }
    const ok = plannerStore.applyGeneratedPlan(
      weekId,
      placeable.map((m) => ({ day: m.day, slot: m.slot, a: m.a, title: m.title })),
      'fill-empty'
    );
    if (!ok) {
      planStatus = 'Couldn’t add those dinners. This week may be read-only.';
      return;
    }
    // The meal-plan schema has no slot field for an adaptation: note it on the day.
    for (const m of placeable) {
      const notes = notesWithAdaptation(currentPlan(weekId)?.days?.[m.day]?.notes, m);
      if (notes !== null) plannerStore.setDayNotes(weekId, m.day, notes);
    }
    planApplied = true;
    const skipped = meals.length - placeable.length;
    planStatus = `Added ${placeable.length} ${placeable.length === 1 ? 'dinner' : 'dinners'} to your planner.${
      skipped ? ` ${skipped} slot${skipped === 1 ? ' was' : 's were'} filled meanwhile and kept.` : ''
    }`;
    // Groceries computed before this used draft ids; recompute so they follow the plan.
    if (grocery && !groceryApplied) clearGrocery();
  }

  // ── Approval 2: groceries ─────────────────────────────────────
  /** `again`: the cook tapped Try again about a locked list. */
  async function previewGroceries(again?: AskAgain) {
    if (!settings || meals.length === 0) return;
    groceryLoading = true;
    groceryStatus = null;
    groceryLocked = false;
    try {
      // Without every list, this week's could be missed and made twice.
      await groceryStore.readyForWeek(settings.weekId, again);
      if (!get(pantryInitialized)) await pantryStore.load();
      const lines = await loadRecipeLinesByATag([...new Set(meals.map((m) => m.a))]);
      const built = draftGroceryRows(meals, lines, currentPlan(settings.weekId), settings.servings?.value ?? null);
      const rows = built.rows;
      groceryScaling = built.scaling;
      groceryUnscaled = built.unscaled;
      const existing = groceryStore.findListForWeek(settings.weekId);
      grocery = buildGrocerySnapshot(rows, get(pantryItems), {
        pantryOverrides: existing?.pantryOverrides,
        sourceWeekId: settings.weekId
      });
      groceryFor = meals.map((m) => `${m.day}:${m.a}:${m.kind}`).join('|');
      const missing = meals.filter((m) => !lines.has(m.a)).length;
      if (missing) {
        groceryStatus = `${missing} ${missing === 1 ? 'recipe' : 'recipes'} couldn’t be loaded, so ${missing === 1 ? 'its' : 'their'} ingredients aren’t included.`;
      }
    } catch (err) {
      console.warn('[KetoDraft] grocery preview failed', err);
      if (err instanceof LockedListError || get(groceryStore).lockedWhy === 'signer') {
        groceryLocked = true;
      } else {
        groceryStatus = 'Couldn’t work out the groceries. Try again.';
      }
    } finally {
      groceryLoading = false;
    }
  }

  async function approveGroceries() {
    if (!settings || !grocery) return;
    const weekId = settings.weekId;
    let list = groceryStore.findListForWeek(weekId);
    if (!list) {
      // A list may have turned out to be locked since the preview.
      if (groceryStore.mayBeLocked(weekId)) {
        clearGrocery();
        groceryLocked = true;
        return;
      }
      // Creates the week's list only; an existing list is never rebuilt here.
      list = await groceryStore.applyOrCreateWeekList(weekId, {
        toBuy: [],
        inPantry: [],
        stats: { totalIngredients: 0, pantryCoveredCount: 0, addedCount: 0 },
        recipeLinks: [],
        sourceWeekId: weekId
      });
    }
    groceryStore.mergeRequirements(list.id, grocery.toBuy, grocery.inPantry);
    await groceryStore.saveNow();
    groceryApplied = true;
    groceryStatus = `Added ${grocery.toBuy.length} ${grocery.toBuy.length === 1 ? 'item' : 'items'} to “${list.title}”.`;
  }

  const FIELDS: Field[] = ['servings', 'maxMinutes', 'carbLimit'];
  function savedValue(field: Field): number | undefined {
    const p = $activeKitchenProfile;
    return field === 'servings'
      ? p.householdServings
      : field === 'maxMinutes'
        ? p.weeknightMaxMinutes
        : p.dietaryGoal?.maxCarbsPerServing;
  }
  $: sourceLines = base
    ? FIELDS.filter((f) => !edited[f])
        .map((f) => describeDraftValue(f, base ? base[f] : null, savedValue(f)))
        .filter((l): l is string => Boolean(l))
    : [];

  $: groceryStale = Boolean(grocery) && groceryFor !== meals.map((m) => `${m.day}:${m.a}:${m.kind}`).join('|');
</script>

<Modal bind:open cleanup={close} wide fullScreenMobile maxWidth="42rem">
  <h1 slot="title">
    <span class="flex items-center gap-2">
      <CheffyAvatar size={28} expression={step === 'working' ? 'thinking' : 'happy'} animate={step === 'working'} />
      Keto-friendly dinners
    </span>
  </h1>

  {#if !base || !settings}
    <p class="text-sm text-caption">Ask Cheffy for keto-friendly dinners this week to start a draft.</p>
  {:else if step === 'working'}
    <div class="flex flex-col items-center justify-center py-12 gap-3">
      <CheffyAvatar size={72} expression="cooking" animate />
      <p class="text-sm font-medium" style="color: var(--color-text-primary);">
        Checking your saved recipes and community recipes…
      </p>
      <p class="text-xs text-caption">Matching on this device.</p>
    </div>
  {:else if step === 'form'}
    <form class="flex flex-col gap-4" on:submit|preventDefault={findDinners} data-testid="keto-draft-form">
      <p class="text-sm" style="color: var(--color-text-primary);">
        Weekday dinners for {weekDisplayRange(base.weekId)}. Existing meals stay as they are.
      </p>
      {#if base.rolledToNextWeek}
        <p class="text-xs text-caption">This week’s weeknights are over, so this draft is for next week.</p>
      {/if}
      {#if base.netCarbsMentioned}
        <p class="text-xs text-caption" data-testid="keto-form-net-carbs">
          Net carbs aren’t supported yet: Nourish estimates total carbs only, so your net-carb number
          isn’t used. You can set a total-carb limit below.
        </p>
      {/if}
      {#if error}<p class="text-sm text-[var(--color-danger)]" role="alert">{error}</p>{/if}

      <fieldset class="flex flex-col gap-2">
        <legend class="text-sm font-semibold mb-1" style="color: var(--color-text-primary);">Dinners</legend>
        <div class="flex flex-wrap gap-2">
          {#each base.days as day}
            <button
              type="button"
              class="px-3 py-1.5 rounded-full text-sm font-medium border {days.includes(day)
                ? 'bg-gradient-to-r from-action to-action text-on-action border-transparent'
                : ''}"
              style={days.includes(day) ? '' : 'border-color: var(--color-input-border); color: var(--color-text-primary);'}
              aria-pressed={days.includes(day)}
              on:click={() => toggleDay(day)}
            >
              {dayName(day).slice(0, 3)}
            </button>
          {/each}
        </div>
        {#if base.pastDays.length}
          <p class="text-xs text-caption">
            {base.pastDays.map(dayName).join(', ')}
            {base.pastDays.length === 1 ? 'has' : 'have'} already passed.
          </p>
        {/if}
      </fieldset>

      <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <label class="flex flex-col gap-1 text-sm">
          <span class="font-medium" style="color: var(--color-text-primary);">Servings</span>
          <input type="number" min={HOUSEHOLD_SERVINGS_MIN} max={HOUSEHOLD_SERVINGS_MAX} class="input w-full"
            value={form.servings ?? ''} on:input={(e) => onInput('servings', e)} placeholder="Optional" data-testid="keto-servings" />
        </label>
        <label class="flex flex-col gap-1 text-sm">
          <span class="font-medium" style="color: var(--color-text-primary);">Max time (minutes)</span>
          <input type="number" min={WEEKNIGHT_MINUTES_MIN} max={WEEKNIGHT_MINUTES_MAX} class="input w-full"
            value={form.maxMinutes ?? ''} on:input={(e) => onInput('maxMinutes', e)} placeholder="Optional" data-testid="keto-max-minutes" />
        </label>
        <label class="flex flex-col gap-1 text-sm">
          <span class="font-medium" style="color: var(--color-text-primary);">Strict carb limit (g total carbs per serving)</span>
          <span class="flex gap-2">
            <select class="input text-sm" bind:value={carbAtMost} aria-label="Carb limit comparison" data-testid="keto-carb-op">
              <option value={false}>Under</option>
              <option value={true}>At most</option>
            </select>
            <input type="number" min={CARB_LIMIT_MIN} max={CARB_LIMIT_MAX} class="input w-full"
              value={form.carbLimit ?? ''} on:input={(e) => onInput('carbLimit', e)} placeholder="Optional" data-testid="keto-carb-limit" />
          </span>
        </label>
      </div>

      <ul class="text-xs text-caption flex flex-col gap-0.5" data-testid="keto-form-sources">
        {#each sourceLines as line}<li>{line}</li>{/each}
        <li>Changes here apply to this draft only. Your saved preferences don’t change.</li>
        <li data-testid="keto-form-default-filter">
          Without a limit, the filter is: {DEFAULT_CARB_FILTER_LABEL}.
        </li>
        <li>
          Only recipes with a usable Nourish estimate count as matches and fill open dinners. “Under” means
          less than the number; “At most” includes it. Recipes tagged keto by their author without a usable
          estimate are shown as unverified options you can pick yourself.
        </li>
      </ul>

      <div class="flex justify-end gap-2">
        <Button on:click={close}>Cancel</Button>
        <button
          type="submit"
          class="px-4 py-2 rounded-full text-sm font-medium text-on-action bg-gradient-to-r from-action to-action disabled:opacity-50"
          disabled={days.length === 0}
        >
          Find dinners
        </button>
      </div>
    </form>
  {:else if draft}
    <div class="flex flex-col gap-4" data-testid="keto-draft-review">
      <p class="text-sm" style="color: var(--color-text-primary);">
        {#if draft.openSlots === 0}
          These dinners are already planned. Try a different week or choose an open day.
        {:else}
          {meals.length} {meals.length === 1 ? 'dinner' : 'dinners'} drafted for {weekDisplayRange(settings.weekId)}{settings.servings
            ? `, cooking for ${settings.servings.value}`
            : ''}. Nothing is added until you approve it.
        {/if}
      </p>
      <p class="text-xs text-caption" data-testid="keto-carb-filter">
        {#if carbBar && settings.carbLimit}
          Carb filter: {carbBarWords(carbBar).replace(/^./, (c) => c.toUpperCase())} estimated total carbs per serving ({settings
            .carbLimit.from === 'saved'
            ? 'from your dietary goal'
            : 'this week only'}).
        {:else}
          Carb filter: {DEFAULT_CARB_FILTER_LABEL}.
        {/if}
      </p>

      {#each meals as meal (meal.day)}
        <div class="flex flex-col gap-1 rounded-xl px-3 py-2" style="border: 1px solid var(--color-input-border);" data-testid="keto-meal-{meal.day}">
          <div class="flex items-start justify-between gap-2">
            <div>
              <p class="text-xs font-semibold text-caption">{dayName(meal.day)} dinner</p>
              <p class="text-sm font-medium" style="color: var(--color-text-primary);">
                {#if recipeHref(meal.a)}
                  <a href={recipeHref(meal.a)} target="_blank" rel="noopener" class="hover:underline">{meal.title}</a>
                {:else}{meal.title}{/if}
              </p>
              <p class="text-xs text-caption">
                {meal.origin === 'saved' ? 'Your saved recipe' : 'Community recipe'}{meal.minutes !== null
                  ? ` · about ${meal.minutes} min`
                  : ' · time not listed'}{meal.servings ? ` · recipe serves ${meal.servings}` : ' · yield not listed'}
              </p>
            </div>
            <span
              class="text-xs font-semibold px-2 py-0.5 rounded-full"
              style="border: 1px solid var(--color-input-border);"
              data-testid="keto-meal-{meal.day}-kind"
            >
              {meal.kind === 'adaptation' ? 'Adaptation' : meal.kind === 'unverified' ? 'Unverified' : 'Match'}
            </span>
          </div>
          <ul class="text-xs text-caption flex flex-col gap-0.5" data-testid="keto-meal-{meal.day}-evidence">
            {#if meal.kind === 'adaptation' && meal.adaptation}
              <li>{adaptationSummary(meal.adaptation)}</li>
              <li>{ADAPTATION_CARB_NOTE}</li>
            {:else if meal.evidence}
              {#each evidenceLines(meal.evidence, carbBar) as line}<li>{line}</li>{/each}
              {#if meal.kind === 'unverified'}<li>You picked this. It isn’t a match.</li>{/if}
            {/if}
          </ul>
          {#if !planApplied}
            <div class="flex gap-3 text-xs font-medium text-caption">
              {#if meal.kind === 'match' && nextUnusedMatch(draft, meals, meal)}
                <button type="button" class="hover:underline" on:click={() => tryAnother(meal)}>Try another match</button>
              {/if}
              <button type="button" class="hover:underline" on:click={() => remove(meal)}>Remove</button>
            </div>
          {/if}
        </div>
      {/each}

      {#if visibleGaps.length || removedDays.length}
        <div class="flex flex-col gap-2" data-testid="keto-gaps">
          {#each visibleGaps as gap (gap.day)}
            <p class="text-sm text-caption" data-testid="keto-gap-{gap.day}">{gapMessage(gap, gapCtx)}</p>
          {/each}
          {#each removedDays.filter((d) => !meals.some((m) => m.day === d)) as day (day)}
            <p class="text-sm text-caption" data-testid="keto-gap-{day}">{dayName(day)} is open: you removed its draft.</p>
          {/each}
          {#if !planApplied && openDays.length && draft.adaptations.some((x) => !usedAs.has(x.a))}
            {#each openDays as day (day)}
              <div class="flex flex-wrap items-center gap-2 text-sm">
                <label for="adapt-{day}" class="text-caption">{dayName(day)}: use an adaptation</label>
                <select id="adapt-{day}" class="input text-sm" bind:value={adaptationChoice[day]}>
                  <option value={undefined}>Choose…</option>
                  {#each draft.adaptations.filter((x) => !usedAs.has(x.a)).slice(0, 12) as idea (idea.a)}
                    <option value={idea.a}>{idea.title} ({adaptationSummary(idea.adaptation).replace(/^Adaptation: /, '').replace(/\.$/, '')})</option>
                  {/each}
                </select>
                <button type="button" class="text-sm font-medium underline" on:click={() => addAdaptation(day)}>Add</button>
              </div>
            {/each}
            <p class="text-xs text-caption">{ADAPTATION_CARB_NOTE}</p>
          {/if}
          {#if !planApplied && openDays.length && availableTagged.length}
            {#each openDays as day (day)}
              <div class="flex flex-wrap items-center gap-2 text-sm">
                <label for="unverified-{day}" class="text-caption">{dayName(day)}: use an unverified option</label>
                <select id="unverified-{day}" class="input text-sm" bind:value={unverifiedChoice[day]}>
                  <option value={undefined}>Choose…</option>
                  {#each availableTagged.slice(0, 12) as c (c.a)}
                    <option value={c.a}>{c.title}</option>
                  {/each}
                </select>
                <button type="button" class="text-sm font-medium underline" on:click={() => addUnverified(day)}>Add</button>
              </div>
            {/each}
          {/if}
        </div>
      {/if}

      {#if draft.tagged.length}
        <section class="flex flex-col gap-1" data-testid="keto-unverified-options">
          <p class="text-sm font-semibold" style="color: var(--color-text-primary);">
            Unverified options ({draft.tagged.length})
          </p>
          <p class="text-xs text-caption">
            Tagged keto by their author, but without a usable Nourish estimate. They’re never filled in for you
            and never count as matches; pick one for an open dinner if you like.
          </p>
          <ul class="text-xs text-caption flex flex-col gap-2">
            {#each draft.tagged.slice(0, 15) as c (c.a)}
              <li data-testid="keto-unverified-option">
                <span class="font-medium" style="color: var(--color-text-primary);">{c.title}</span>
                ({c.origin === 'saved' ? 'saved' : 'community'}){usedAs.has(c.a) ? ' · in this draft' : ''}:
                {evidenceLines(c.evidence, carbBar).join(' ')}
              </li>
            {/each}
          </ul>
        </section>
      {/if}

      {#if draft.overTime > 0}
        <p class="text-xs text-caption">
          {draft.overTime} {draft.overTime === 1 ? 'recipe was' : 'recipes were'} left out for taking longer than
          {settings.maxMinutes?.value} minutes.
        </p>
      {/if}

      {#if draft.unverified.length || draft.over.length}
        <details class="text-xs text-caption" data-testid="keto-not-matched">
          <summary class="cursor-pointer">
            Not matched: {draft.unverified.length} without keto evidence, {draft.over.length} over the carb filter
          </summary>
          <ul class="flex flex-col gap-2 mt-2">
            {#each [...draft.unverified, ...draft.over].slice(0, 15) as c (c.a)}
              <li>
                <span class="font-medium" style="color: var(--color-text-primary);">{c.title}</span>
                ({c.origin === 'saved' ? 'saved' : 'community'}): {evidenceLines(c.evidence, carbBar).join(' ')}
              </li>
            {/each}
          </ul>
        </details>
      {/if}

      <section class="flex flex-col gap-2 rounded-xl px-3 py-3" style="border: 1px solid var(--color-input-border);" data-testid="keto-approve-plan">
        <p class="text-sm font-semibold" style="color: var(--color-text-primary);">1. Meal plan</p>
        <p class="text-xs text-caption">Adds the dinners above to open slots only. Meals already planned are kept.</p>
        {#if planStatus}<p class="text-sm" role="status" style="color: var(--color-text-primary);">{planStatus}</p>{/if}
        {#if !planApplied}
          <div>
            <button
              type="button"
              class="px-4 py-2 rounded-full text-sm font-medium text-on-action bg-gradient-to-r from-action to-action disabled:opacity-50"
              disabled={meals.length === 0}
              on:click={approvePlan}
            >
              Add {meals.length} {meals.length === 1 ? 'dinner' : 'dinners'} to the planner
            </button>
          </div>
        {/if}
      </section>

      <section class="flex flex-col gap-2 rounded-xl px-3 py-3" style="border: 1px solid var(--color-input-border);" data-testid="keto-approve-grocery">
        <p class="text-sm font-semibold" style="color: var(--color-text-primary);">2. Groceries</p>
        <p class="text-xs text-caption">
          Separate from the meal plan. Ingredients for these dinners only, added to
          “{groceryListTitle(settings.weekId)}”. Pantry items stay off, as with Add Week to Grocery List.
        </p>
        {#if groceryLocked}
          <GroceryLockedNotice
            weekId={settings.weekId}
            action="new-list"
            disabled={groceryLoading}
            on:continue={() => previewGroceries()}
          />
        {/if}
        {#if groceryStatus}<p class="text-sm" role="status" style="color: var(--color-text-primary);">{groceryStatus}</p>{/if}
        {#if !grocery || groceryStale}
          <div>
            <button type="button" class="px-4 py-2 rounded-full text-sm font-medium border disabled:opacity-50"
              style="border-color: var(--color-input-border); color: var(--color-text-primary);"
              disabled={meals.length === 0 || groceryLoading} on:click={() => previewGroceries(groceryLocked ? askAgain() : undefined)}>
              {groceryLoading ? 'Working it out…' : groceryLocked ? 'Try again' : 'Review grocery additions'}
            </button>
          </div>
        {:else}
          <ul class="text-xs flex flex-col gap-0.5" data-testid="keto-grocery-scaling">
            {#each groceryScaling as sc (sc.day)}
              <li
                class={sc.status === 'scaled' || sc.status === 'same' ? 'text-caption' : ''}
                style={sc.status === 'scaled' || sc.status === 'same' ? '' : 'color: var(--color-text-primary);'}
                data-testid="keto-grocery-scaling-{sc.day}"
              >
                {scalingMessage(sc)}
              </li>
            {/each}
          </ul>
          {#if grocery.toBuy.some((item) => hasUnscaledAmount(item, groceryUnscaled))}
            <p class="text-xs font-medium" style="color: var(--color-text-primary);" data-testid="keto-grocery-unscaled-note">
              Amounts marked “unscaled” are as written in the recipe, not adjusted to {settings.servings
                ? `${settings.servings.value} servings`
                : 'a serving count'}. Check them before you shop.
            </p>
          {/if}
          <ul class="text-sm flex flex-col gap-0.5" data-testid="keto-grocery-items">
            {#each grocery.toBuy as item (item.normalizedName)}
              <li style="color: var(--color-text-primary);">
                {item.quantity ? `${item.quantity} ` : ''}{item.name}{#if item.quantity && hasUnscaledAmount(item, groceryUnscaled)}{' '}<span
                    class="text-xs font-semibold text-caption"
                    data-testid="keto-grocery-unscaled">· unscaled</span
                  >{/if}
              </li>
            {/each}
          </ul>
          {#if grocery.inPantry.length}
            <p class="text-xs text-caption">
              {grocery.inPantry.length} {grocery.inPantry.length === 1 ? 'item is' : 'items are'} in your pantry, so
              {grocery.inPantry.length === 1 ? 'it stays' : 'they stay'} off the list.
            </p>
          {/if}
          {#if !groceryApplied}
            <div>
              <button
                type="button"
                class="px-4 py-2 rounded-full text-sm font-medium text-on-action bg-gradient-to-r from-action to-action disabled:opacity-50"
                disabled={grocery.toBuy.length === 0}
                on:click={approveGroceries}
              >
                Add {grocery.toBuy.length} {grocery.toBuy.length === 1 ? 'item' : 'items'} to the grocery list
              </button>
            </div>
          {/if}
        {/if}
      </section>

      <div class="flex justify-between gap-2">
        {#if !planApplied && !groceryApplied}
          <button type="button" class="text-xs text-caption hover:underline" on:click={() => (step = 'form')}>← Edit settings</button>
        {:else}<span></span>{/if}
        <Button on:click={close}>Done</Button>
      </div>
    </div>
  {/if}
</Modal>
