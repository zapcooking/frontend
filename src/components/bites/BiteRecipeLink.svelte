<script lang="ts">
  /**
   * View recipe, once the clip's recipe has been found. Nothing at all until
   * then, or if it can't be: the next time the clip is `active` it looks again.
   */
  import { onDestroy } from 'svelte';
  import ForkKnifeIcon from 'phosphor-svelte/lib/ForkKnife';
  import { ndk } from '$lib/nostr';
  import { RECIPE_RETRY_MS } from '$lib/streams/recipeCard';
  import { findRecipeHref, linkedRecipe } from '$lib/bites/links';

  export let tags: string[][];
  export let active = true;

  let href: string | null = null;
  let looking = '';
  let gone = false;
  onDestroy(() => (gone = true));

  $: address = linkedRecipe(tags);
  $: if (looking !== address && looking !== '') {
    href = null;
    looking = '';
  }
  $: if (active && address && !href && !looking) void look(address);
  $: if (!active) looking = '';

  async function look(wanted: string) {
    looking = wanted;
    // Relays are often still connecting when a shared link opens.
    for (const ms of RECIPE_RETRY_MS) {
      if (ms) await new Promise((go) => setTimeout(go, ms));
      if (gone || looking !== wanted) return;
      const found = await findRecipeHref($ndk, wanted).catch(() => null);
      if (gone || wanted !== address) return;
      if (found) {
        href = found;
        return;
      }
    }
  }
</script>

{#if href}
  <a {href} class="view-recipe" data-testid="view-recipe">
    <ForkKnifeIcon size={18} weight="bold" /> View recipe
  </a>
{/if}

<style>
  .view-recipe {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    min-height: 2.75rem;
    padding: 0.5rem 1.125rem;
    border-radius: 9999px;
    font-size: 0.9375rem;
    font-weight: 600;
    color: var(--color-on-action);
    background: var(--color-action);
  }
</style>
