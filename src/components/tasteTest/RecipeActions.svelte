<script lang="ts">
  /** See recipe and Add to groceries, for one of our cooks' recipes. */
  import { createEventDispatcher } from 'svelte';
  import { nip19 } from 'nostr-tools';
  import { parseCoordinate } from '$lib/coordinate';

  /** Recipe address, `30023:<pubkey>:<d>`. */
  export let a: string;
  export let title: string;
  export let disabled = false;

  const dispatch = createEventDispatcher<{ groceries: void }>();

  function linkTo(address: string): string | null {
    const c = parseCoordinate(address);
    try {
      return c && `/recipe/${nip19.naddrEncode(c)}`;
    } catch {
      return null;
    }
  }
  $: href = linkTo(a);
</script>

<div class="flex flex-wrap gap-2">
  {#if href}
    <!-- In a new tab: leaving this page would clear the conversation. -->
    <a
      {href}
      target="_blank"
      rel="noopener"
      class="action"
      aria-label={`See recipe: ${title} (opens in a new tab)`}>See recipe</a
    >
  {/if}
  <button
    type="button"
    class="action"
    {disabled}
    aria-label={`Add to groceries: ${title}`}
    on:click={() => dispatch('groceries')}>Add to groceries</button
  >
</div>

<style>
  .action {
    display: inline-flex;
    align-items: center;
    min-height: 2.75rem;
    padding: 0.375rem 1rem;
    border-radius: 9999px;
    font-weight: 500;
    border: 1px solid var(--color-input-border);
    color: var(--color-text-primary);
  }
  .action:disabled {
    opacity: 0.5;
  }
</style>
