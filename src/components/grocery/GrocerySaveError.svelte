<script lang="ts">
  /** A newer version of the list couldn't be unlocked, so an edit to the older one isn't saved. */
  import { groceryStore } from '$lib/stores/groceryStore';
  import { NEWER_LOCKED } from '$lib/grocery/lockedCopy';

  export let listId: string;
</script>

{#if $groceryStore.error === NEWER_LOCKED}
  <div
    role="alert"
    class="flex flex-wrap items-center justify-between gap-3 px-4 py-3 rounded-xl bg-red-500/10 border border-red-500/30"
  >
    <p class="text-sm flex-1 min-w-[12rem]" style="color: var(--color-text-primary)">
      {NEWER_LOCKED}
    </p>
    <button
      type="button"
      on:click={() => groceryStore.retryUnsaved(listId)}
      disabled={$groceryStore.loading}
      class="min-h-[44px] px-4 rounded-full text-sm font-medium transition-all disabled:opacity-50"
      style="color: var(--color-text-primary); border: 1px solid var(--color-input-border);"
    >
      {$groceryStore.loading ? 'Loading…' : 'Try again'}
    </button>
  </div>
{/if}
