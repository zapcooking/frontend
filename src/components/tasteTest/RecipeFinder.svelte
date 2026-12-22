<script lang="ts">
  /**
   * Answers "Find a recipe" with up to three of our cooks' recipes. Worked out on the
   * device: no AI call and no message used.
   */
  import { createEventDispatcher, onMount } from 'svelte';
  import { get } from 'svelte/store';
  import { ndk, userPublickey } from '$lib/nostr';
  import { activeKitchenProfile } from '$lib/stores/kitchenProfile';
  import { keeperDeps, type RecipeEvent } from '$lib/keepers/find';
  import { describeKeeperRequest } from '$lib/keepers/request';
  import { minutesText } from '$lib/keepers/time';
  import { findRecipesFor, type RecipeSearch } from '$lib/tasteTest/find';
  import { FIND, foodsText, foundText, noFoodsText } from '$lib/tasteTest/copy';
  import RecipeActions from './RecipeActions.svelte';

  /** What the cook wrote, newest first. */
  export let messages: string[];
  /** Everything else they wrote here: an allergy in it counts too. */
  export let alsoSaid: string[] = [];
  export let disabled = false;

  const dispatch = createEventDispatcher<{ settled: string; groceries: RecipeEvent }>();

  let search: RecipeSearch | null = null;

  /** The cook named foods, and no recipe shown has any. */
  const missing = ({ foods, recipes }: RecipeSearch): string =>
    foods.length && !recipes.some((r) => r.foods.length) ? noFoodsText(foods) : '';

  async function run() {
    search = null;
    const deps = keeperDeps(get(ndk), get(userPublickey));
    search = await findRecipesFor(messages, get(activeKitchenProfile), deps, undefined, alsoSaid);
    const noneOfTheFoods = missing(search);
    dispatch(
      'settled',
      search.status === 'found'
        ? [noneOfTheFoods, foundText(search.recipes.map((r) => r.title))].filter(Boolean).join(' ')
        : search.status === 'none'
          ? FIND.none
          : FIND.failed
    );
  }
  onMount(run);
</script>

<div class="flex flex-col gap-3 text-sm" data-testid="recipe-finder">
  {#if !search}
    <p>{FIND.looking}</p>
  {:else if search.status === 'failed'}
    <p data-testid="finder-failed">{FIND.failed}</p>
    <div><button type="button" class="again" {disabled} on:click={run}>{FIND.again}</button></div>
  {:else}
    <p class="text-xs text-caption" data-testid="finder-limits">
      Looking for: {describeKeeperRequest(search.request).join(' · ')}
    </p>
    {#if search.status === 'none'}
      <p data-testid="finder-none">
        {FIND.noneStart}
        <a
          href="/recipes"
          target="_blank"
          rel="noopener"
          class="underline"
          aria-label={`${FIND.noneLink} (opens in a new tab)`}>{FIND.noneLink}</a
        >.
      </p>
    {:else}
      {#if missing(search)}
        <p data-testid="finder-no-foods">{missing(search)}</p>
      {/if}
      <!-- The chat indents lists; these are cards. -->
      <ul class="flex flex-col gap-2" style="margin: 0; padding: 0">
        {#each search.recipes as recipe (recipe.a)}
          <li class="result" data-testid="finder-recipe">
            <span class="font-semibold break-words">{recipe.title}</span>
            {#if recipe.foods.length}
              <span data-testid="finder-foods">{foodsText(recipe.foods)}</span>
            {/if}
            <span>
              {recipe.minutes === null
                ? 'Its total time isn’t stated.'
                : `It takes ${minutesText(recipe.minutes)}.`}
            </span>
            <RecipeActions
              a={recipe.a}
              title={recipe.title}
              {disabled}
              on:groceries={() => dispatch('groceries', recipe.event)}
            />
          </li>
        {/each}
      </ul>
    {/if}
    <p class="text-xs text-caption" data-testid="finder-unchecked">{FIND.unchecked}</p>
  {/if}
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
  .again {
    min-height: 2.75rem;
    padding: 0.375rem 1rem;
    border-radius: 9999px;
    font-weight: 500;
    border: 1px solid var(--color-input-border);
    color: var(--color-text-primary);
  }
  .again:disabled {
    opacity: 0.5;
  }
</style>
