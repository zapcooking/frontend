<script lang="ts">
  /**
   * Cooking preferences beta: the existing per-serving macro estimate,
   * presented for the cook's household. Private UI only; reads what the
   * card already has and changes nothing that is scored or published.
   * Renders nothing when the flag is off, no household size is saved, the
   * household is one person, or the score has no macros.
   */
  import type { NourishMacros } from '$lib/nourish/types';
  import { activeKitchenProfile } from '$lib/stores/kitchenProfile';
  import { householdMacrosView, householdYieldCopy } from '$lib/kitchenProfile/nourish';

  export let macros: NourishMacros | undefined = undefined;

  $: view = householdMacrosView(macros, $activeKitchenProfile.householdServings);
  $: yieldCopy = view ? householdYieldCopy(view) : null;
</script>

{#if view}
  <div class="nr-household" data-testid="nourish-household-note">
    <p class="nr-household-label">
      For your household of {view.household}{view.rough ? ' (rough estimate)' : ''}
    </p>
    <p class="nr-household-figures">
      About {view.totals.kcal} kcal · {view.totals.protein_g} g protein · {view.totals.carbs_g} g carbs
      · {view.totals.fat_g} g fat across {view.household} servings
    </p>
    {#if yieldCopy}
      <p class="nr-household-yield">{yieldCopy}</p>
    {/if}
  </div>
{/if}

<style>
  .nr-household {
    display: flex;
    flex-direction: column;
    gap: 0.2rem;
    padding: 0.15rem 0.15rem 0.25rem;
  }
  .nr-household-label {
    margin: 0;
    font-size: 0.6875rem;
    font-weight: 600;
    letter-spacing: 0.02em;
    color: var(--color-text-secondary);
    opacity: 0.7;
  }
  .nr-household-figures,
  .nr-household-yield {
    margin: 0;
    font-size: 0.8125rem;
    line-height: 1.35;
    color: var(--color-text-primary);
  }
  .nr-household-yield {
    color: var(--color-text-secondary);
  }
</style>
