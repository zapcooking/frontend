<script lang="ts">
  /** A delete that was stopped, and why. */
  import { canTryAgain, deleteStoppedText, type DeleteStopped } from '$lib/grocery/deleteStopped';

  export let stopped: DeleteStopped;
  export let retrying = false;
  export let retry: () => unknown;
</script>

<div
  role="alert"
  class="flex flex-wrap items-center justify-between gap-3 px-4 py-3 rounded-xl bg-red-500/10 border border-red-500/30"
>
  <p class="text-sm flex-1 min-w-[12rem]" style="color: var(--color-text-primary)">
    {deleteStoppedText(stopped)}
  </p>
  {#if canTryAgain(stopped)}
    <button
      type="button"
      on:click={retry}
      disabled={retrying}
      class="min-h-[44px] px-4 rounded-full text-sm font-medium transition-all disabled:opacity-50"
      style="color: var(--color-text-primary); border: 1px solid var(--color-input-border);"
    >
      {retrying ? 'Deleting…' : 'Try again'}
    </button>
  {/if}
</div>
