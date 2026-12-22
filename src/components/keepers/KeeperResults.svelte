<script lang="ts">
  /**
   * Cheffy's answer to Find a dinner, or to a typed question about past
   * favorites (Keepers). Worked out on the device: no AI call, no trial
   * message. Keepers and community recipes are always under separate headings.
   */
  import { createEventDispatcher, onMount } from 'svelte';
  import { get } from 'svelte/store';
  import { ndk, userPublickey } from '$lib/nostr';
  import { openSousChefCooking } from '$lib/souschef/cook/open';
  import { contextFromSuggestion } from '$lib/souschef/cook/context';
  import { refreshKeepers } from '$lib/stores/keepers';
  import { describeKeeperRequest, type KeeperRequest } from '$lib/keepers/request';
  import {
    findKeepers,
    findOtherRecipes,
    keeperDeps,
    type FoundRecipe,
    type KeeperLookup,
    type RecipeEvent
  } from '$lib/keepers/find';
  import { minutesText } from '$lib/keepers/time';
  import { tasteTestFlag } from '$lib/tasteTest/state';
  import RecipeActions from '../tasteTest/RecipeActions.svelte';

  export let request: KeeperRequest;
  export let disabled = false;

  const dispatch = createEventDispatcher<{
    chat: void;
    settled: string;
    groceries: RecipeEvent;
  }>();

  let saved = 0;
  let lookup: KeeperLookup | null = null;
  let others: FoundRecipe[] | null = null;

  onMount(() => {
    const keepers = refreshKeepers();
    saved = keepers.length;
    const deps = keeperDeps(get(ndk), get(userPublickey));
    const mine = findKeepers(keepers, request, deps).then((r) => (lookup = r));
    const community = findOtherRecipes(keepers, request, deps)
      .catch((err) => {
        console.warn('[Keepers] Community recipes failed', err);
        return [] as FoundRecipe[];
      })
      .then((r) => (others = r));
    void Promise.all([mine, community]).then(() => dispatch('settled', headline(lookup, saved)));
  });

  function headline(r: KeeperLookup | null, total: number): string {
    if (!total) return 'You haven’t saved any Keepers yet.';
    if (r?.matches.length)
      return r.matches.length === 1 ? 'A Keeper that fits' : 'Keepers that fit';
    if (r && r.notLoaded === total) return 'Couldn’t load your Keepers right now.';
    return 'None of your Keepers fit this request.';
  }

  function timeText(minutes: number | null): string {
    return minutes === null ? 'Its total time isn’t stated.' : `It takes ${minutesText(minutes)}.`;
  }

  function cook(recipe: FoundRecipe) {
    const ctx = contextFromSuggestion({
      a: recipe.a,
      recipeServings: recipe.servings,
      servings: request.servings
    });
    if (ctx) openSousChefCooking(ctx);
  }
</script>

<div class="flex flex-col gap-3 text-sm" data-testid="keeper-results">
  <p class="text-xs text-caption" data-testid="keeper-limits">
    Looking for: {describeKeeperRequest(request).join(' · ')}
  </p>

  <section class="flex flex-col gap-2" aria-label="Your Keepers" data-testid="keeper-matches">
    {#if !lookup}
      <p role="status">Checking your Keepers…</p>
    {:else}
      <h3 class="text-base font-semibold">{headline(lookup, saved)}</h3>
      <ul class="flex flex-col gap-2">
        {#each lookup.matches as match (match.a)}
          <li class="result" data-testid="keeper-match">
            <span class="font-semibold break-words">{match.title}</span>
            <span>You marked this as a Keeper. {timeText(match.minutes)}</span>
            {#if match.changed}
              <span data-testid="keeper-changed"
                >Changed since you saved it. Check it before you cook.</span
              >
            {/if}
            <button
              type="button"
              class="cook-btn"
              {disabled}
              aria-label={`Cook ${match.title} with Sous Chef`}
              on:click={() => cook(match)}>Cook with Sous Chef</button
            >
            {#if $tasteTestFlag}
              <RecipeActions
                a={match.a}
                title={match.title}
                {disabled}
                on:groceries={() => match.event && dispatch('groceries', match.event)}
              />
            {/if}
          </li>
        {/each}
      </ul>
      {#if lookup.unclearTime > 0}
        <p class="text-xs text-caption" data-testid="keeper-unclear-time">
          {lookup.unclearTime === 1
            ? '1 Keeper left out because its total time isn’t clear.'
            : `${lookup.unclearTime} Keepers left out because their total times aren’t clear.`}
        </p>
      {/if}
      {#if lookup.notLoaded > 0 && lookup.notLoaded < saved}
        <p class="text-xs text-caption" data-testid="keeper-not-loaded">
          {lookup.notLoaded}
          {lookup.notLoaded === 1 ? 'Keeper' : 'Keepers'} couldn’t be loaded right now.
        </p>
      {/if}
    {/if}
  </section>

  <section class="flex flex-col gap-2" aria-label="Other recipes" data-testid="keeper-others">
    <h3 class="text-base font-semibold">Other recipes</h3>
    {#if !others}
      <p role="status">Looking through community recipes…</p>
    {:else if others.length === 0}
      <p>No other recipes found for this request.</p>
    {:else}
      <ul class="flex flex-col gap-2">
        {#each others as recipe (recipe.a)}
          <li class="result" data-testid="keeper-other">
            <span class="font-semibold break-words">{recipe.title}</span>
            <span>{timeText(recipe.minutes)}</span>
            <button
              type="button"
              class="cook-btn"
              {disabled}
              aria-label={`Cook ${recipe.title} with Sous Chef`}
              on:click={() => cook(recipe)}>Cook with Sous Chef</button
            >
            {#if $tasteTestFlag}
              <RecipeActions
                a={recipe.a}
                title={recipe.title}
                {disabled}
                on:groceries={() => recipe.event && dispatch('groceries', recipe.event)}
              />
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </section>

  <p class="text-xs text-caption" data-testid="keeper-unchecked">
    I checked time and meal only, not ingredients, allergies or diet.
  </p>
  <div>
    <button type="button" class="cook-btn" {disabled} on:click={() => dispatch('chat')}>
      Ask Cheffy in chat instead
    </button>
  </div>
</div>

<style>
  .result {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    padding: 0.75rem;
    border-radius: 0.75rem;
    border: 1px solid var(--color-input-border);
    background-color: var(--color-input-bg);
    color: var(--color-text-primary);
  }
  .cook-btn {
    width: fit-content;
    min-height: 2.75rem;
    padding: 0.375rem 1rem;
    border-radius: 9999px;
    font-weight: 500;
    border: 1px solid var(--color-input-border);
    color: var(--color-text-primary);
  }
  .cook-btn:disabled {
    opacity: 0.5;
  }
</style>
