<script lang="ts">
  /**
   * Cheffy's reply to "keto-friendly dinners this week" (beta).
   *
   * Handled on the device: no AI call, no trial message used. Shows what
   * the draft will use (this message's values win; saved preferences fill
   * the rest) and opens the existing Meal Planner with a prefilled draft.
   * The cook can still send the message to Cheffy as a normal chat.
   */
  import { createEventDispatcher } from 'svelte';
  import { goto } from '$app/navigation';
  import { activeKitchenProfile } from '$lib/stores/kitchenProfile';
  import { handOffKetoDraft } from '$lib/stores/ketoDraftHandoff';
  import { weekDisplayRange } from '$lib/mealplan/week';
  import {
    describeDraftValue,
    resolveKetoDraftSettings,
    type KetoDinnerAsk
  } from '$lib/mealplan/ketoDraft/request';
  import { dayName } from '$lib/mealplan/ketoDraft/draft';
  import { DEFAULT_CARB_FILTER_LABEL } from '$lib/mealplan/ketoDraft/evidence';

  export let ask: KetoDinnerAsk;
  /** Disable the buttons (e.g. while Cheffy is busy). */
  export let disabled = false;

  const dispatch = createEventDispatcher<{ chat: void; opened: void }>();

  $: settings = resolveKetoDraftSettings(ask, $activeKitchenProfile);
  $: lines = [
    describeDraftValue('servings', settings.servings, $activeKitchenProfile.householdServings),
    describeDraftValue('maxMinutes', settings.maxMinutes, $activeKitchenProfile.weeknightMaxMinutes),
    describeDraftValue(
      'carbLimit',
      settings.carbLimit,
      $activeKitchenProfile.dietaryGoal?.maxCarbsPerServing
    )
  ].filter((l): l is string => Boolean(l));
  $: dayRange =
    settings.days.length === 0
      ? ''
      : settings.days.length === 1
        ? dayName(settings.days[0])
        : `${dayName(settings.days[0])}–${dayName(settings.days[settings.days.length - 1])}`;

  function open() {
    handOffKetoDraft(ask);
    dispatch('opened');
    goto('/my-kitchen/planner');
  }
</script>

<div class="flex flex-col gap-2 text-sm" data-testid="keto-draft-handoff">
  <p>
    I can draft keto-friendly dinners for <strong>{dayRange}</strong>, {weekDisplayRange(
      settings.weekId
    )}, in your Meal Planner, using your saved recipes and community recipes.
  </p>
  {#if settings.rolledToNextWeek}
    <p class="text-xs text-caption">This week’s weeknights are over, so the draft is for next week.</p>
  {/if}
  {#if lines.length}
    <ul class="list-disc pl-5 text-xs" data-testid="keto-draft-handoff-values">
      {#each lines as line}<li>{line}</li>{/each}
    </ul>
  {/if}
  {#if !settings.carbLimit}
    <p class="text-xs text-caption" data-testid="keto-draft-default-filter">
      Carb filter: {DEFAULT_CARB_FILTER_LABEL}. Recipes tagged keto by their author without a usable
      estimate are shown as unverified options you can pick. You can set a strict limit in the draft.
    </p>
  {/if}
  {#if settings.netCarbsMentioned}
    <p class="text-xs text-caption" data-testid="keto-draft-net-carbs">
      Net carbs aren’t supported yet. Nourish estimates total carbs only, so your net-carb number
      isn’t used. You can set a total-carb limit in the draft.
    </p>
  {/if}
  <p class="text-xs text-caption">
    Matched on this device. Nothing about this is sent to our AI provider. You review the draft
    before anything is added to your plan or grocery list.
  </p>
  <div class="flex flex-wrap gap-2">
    <button
      type="button"
      class="px-3 py-1.5 rounded-full text-sm font-medium text-on-action bg-gradient-to-r from-action to-action disabled:opacity-50"
      {disabled}
      on:click={open}
    >
      Open draft in Meal Planner
    </button>
    <button
      type="button"
      class="px-3 py-1.5 rounded-full text-sm font-medium border disabled:opacity-50"
      style="border-color: var(--color-input-border); color: var(--color-text-primary);"
      {disabled}
      on:click={() => dispatch('chat')}
    >
      Ask Cheffy in chat instead
    </button>
  </div>
</div>
