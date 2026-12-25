<script lang="ts">
  /**
   * "Swaps I always make" (My Kitchen → Preferences): add one by hand, or
   * change one picked with Edit in "What Cheffy remembers", which lists them.
   * Saved on this device for the signed-in account.
   */
  import { tick } from 'svelte';
  import { userPublickey } from '$lib/nostr';
  import { savedKitchenProfile, saveUsualSwap } from '$lib/stores/kitchenProfile';
  import { sameSwap, type UsualSwap } from '$lib/kitchenProfile/swaps';

  let from = '';
  let to = '';
  let editing: UsualSwap | null = null;
  let error: string | null = null;
  let status: string | null = null;
  let fromInput: HTMLInputElement;

  function reset() {
    from = '';
    to = '';
    editing = null;
    error = null;
    status = null;
  }

  // Another account never sees what this one was typing.
  let account = $userPublickey;
  $: if (account !== $userPublickey) {
    account = $userPublickey;
    reset();
  }

  // The swap being edited was forgotten (here or in another tab): stop editing it.
  $: stopIfGone($savedKitchenProfile.swaps ?? []);
  function stopIfGone(swaps: UsualSwap[]) {
    const e = editing;
    if (e && !swaps.some((s) => sameSwap(s, e))) reset();
  }

  export async function edit(swap: UsualSwap) {
    reset();
    editing = swap;
    from = swap.from;
    to = swap.to;
    await tick();
    fromInput?.focus();
  }

  function save() {
    status = null;
    error = saveUsualSwap({ from, to }, editing);
    if (error) return;
    reset();
    status = 'Saved on this device.';
    fromInput?.focus();
  }
</script>

<section class="flex flex-col gap-3" aria-labelledby="usual-swaps-title" data-testid="usual-swaps">
  <div>
    <h2
      id="usual-swaps-title"
      class="text-base font-semibold"
      style="color: var(--color-text-primary);"
    >
      Swaps I always make
    </h2>
    <p class="text-xs text-caption">
      Sous Chef shows a reminder beside a matching ingredient. Cheffy gets your swaps with recipe
      requests when “Use my cooking preferences” is on. These don't protect you from allergies, so
      always check the ingredients.
    </p>
  </div>
  <form class="flex flex-col gap-3" on:submit|preventDefault={save}>
    <div class="flex flex-wrap gap-3">
      <label class="flex flex-col gap-1">
        <span class="text-sm font-medium" style="color: var(--color-text-primary)">Instead of</span>
        <input
          class="input w-56 max-w-full"
          type="text"
          autocomplete="off"
          placeholder="e.g. milk"
          name="swapFrom"
          aria-describedby={error ? 'usual-swaps-error' : undefined}
          bind:value={from}
          bind:this={fromInput}
        />
      </label>
      <label class="flex flex-col gap-1">
        <span class="text-sm font-medium" style="color: var(--color-text-primary)">I use</span>
        <input
          class="input w-56 max-w-full"
          type="text"
          autocomplete="off"
          placeholder="e.g. oat milk"
          name="swapTo"
          aria-describedby={error ? 'usual-swaps-error' : undefined}
          bind:value={to}
        />
      </label>
    </div>
    {#if error}
      <p id="usual-swaps-error" class="text-sm text-red-500" role="alert">{error}</p>
    {/if}
    {#if status}
      <p class="text-sm text-caption" role="status">{status}</p>
    {/if}
    <div class="flex flex-wrap items-center gap-3">
      <button
        type="submit"
        class="inline-flex items-center px-4 py-2 rounded-full text-sm font-medium text-on-action bg-action hover:bg-action-hover transition-colors"
      >
        {editing ? 'Save swap' : 'Add swap'}
      </button>
      {#if editing}
        <button
          type="button"
          class="text-sm font-medium text-caption hover:underline"
          on:click={reset}>Cancel</button
        >
      {/if}
    </div>
  </form>
</section>
