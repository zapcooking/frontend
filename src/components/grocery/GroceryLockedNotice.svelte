<script lang="ts">
  /**
   * Shown where a locked grocery list stops something from being done for a
   * week. The button that does it also tries again; once that has failed with
   * the signer connected, the cook can continue without the locked list.
   */
  import { createEventDispatcher, onMount } from 'svelte';
  import { groceryStore, type WithoutLocked } from '$lib/stores/groceryStore';
  import {
    DINNER_ONLY,
    NO_SIGNER,
    SECOND_LIST,
    continueLabel,
    lockedForWeekText
  } from '$lib/grocery/lockedCopy';

  export let weekId: string;
  export let action: WithoutLocked;
  export let disabled = false;

  const dispatch = createEventDispatcher<{ continue: void }>();

  $: text =
    $groceryStore.lockedWhy === 'signer'
      ? NO_SIGNER
      : lockedForWeekText($groceryStore.locked.length, weekId);

  onMount(() => groceryStore.noticedLocked());

  function proceed() {
    groceryStore.continueWithoutLocked(action, weekId);
    dispatch('continue');
  }
</script>

<div
  role="alert"
  class="flex flex-col gap-3 px-4 py-3 rounded-xl text-sm bg-red-500/10 border border-red-500/30"
  style="color: var(--color-text-primary)"
  data-testid="grocery-locked"
>
  <p>
    {action === 'dinner'
      ? `${text} Nothing was changed.`
      : `Your groceries weren't changed. ${text}`}
  </p>
  {#if $groceryStore.canSkipLocked}
    <p>{action === 'dinner' ? DINNER_ONLY : SECOND_LIST}</p>
    <button
      type="button"
      {disabled}
      on:click={proceed}
      class="self-start min-h-[44px] px-4 rounded-full font-medium transition-all disabled:opacity-50"
      style="border: 1px solid var(--color-input-border);"
    >
      {continueLabel($groceryStore.locked.length)}
    </button>
  {/if}
</div>
