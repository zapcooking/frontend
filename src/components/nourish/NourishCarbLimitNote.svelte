<script lang="ts">
  /**
   * How this recipe's estimated carbs compare with the cook's saved limit.
   * Private UI only: worked out here, never sent, saved or published, and
   * never styled as good or bad. Renders nothing when a flag is off or no
   * limit is saved; then nothing is computed either.
   */
  import type { NourishMacros } from '$lib/nourish/types';
  import { computeContentHash } from '$lib/nourish/nourishRelay';
  import { nourishCarbGoal } from '$lib/stores/kitchenProfile';
  import { carbLimitLine } from '$lib/kitchenProfile/nourish';

  export let macros: NourishMacros | undefined = undefined;
  export let promptVersion: string;
  /** The recipe text as it is now. */
  export let recipeContent: string;
  /** Hash of the recipe text the score was made for. */
  export let scoreHash: string | undefined = undefined;

  // Kept with the text it belongs to, so a hash is never used for other text.
  let hashed: { content: string; hash: string | null } | null = null;

  $: if ($nourishCarbGoal) hashRecipe(recipeContent);
  async function hashRecipe(content: string) {
    if (hashed?.content === content) return;
    const hash = await computeContentHash(content).catch(() => null);
    if (content === recipeContent) hashed = { content, hash };
  }

  $: line =
    hashed?.content === recipeContent
      ? carbLimitLine($nourishCarbGoal, {
          macros,
          promptVersion,
          recipeHash: hashed.hash,
          scoreHash
        })
      : null;
</script>

{#if line}
  <p class="nr-carb-limit" data-testid="nourish-carb-limit" data-fit={line.fit}>{line.text}</p>
{/if}

<style>
  .nr-carb-limit {
    margin: 0;
    padding: 0.15rem;
    font-size: 0.8125rem;
    line-height: 1.35;
    color: var(--color-text-primary);
  }
</style>
