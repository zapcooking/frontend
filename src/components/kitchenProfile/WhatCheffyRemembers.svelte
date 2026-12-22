<script lang="ts">
  /**
   * "What Cheffy remembers" (My Kitchen → Preferences, beta).
   *
   * Every confirmed preference with its scope and how it was learned, the
   * one suggestion (if any), what's kept to make suggestions, and controls
   * to forget one preference or everything. The editor below stays the
   * place to change values.
   */
  import { createEventDispatcher, tick } from 'svelte';
  import { userPublickey } from '$lib/nostr';
  import {
    autoMemorySetting,
    cheffyAutoMemoryAvailable,
    setAutoMemory,
    clearKitchenProfileFieldValue,
    forgetKitchenMemory,
    forgetUsualSwap,
    hasStoredSwaps,
    kitchenProfileMeta,
    kitchenSignals,
    nourishCarbGoal,
    savedKitchenProfile
  } from '$lib/stores/kitchenProfile';
  import {
    KITCHEN_PROFILE_FIELDS,
    KITCHEN_PROFILE_LABELS,
    formatKitchenProfileValue,
    type KitchenProfileField
  } from '$lib/kitchenProfile/profile';
  import { formatSwap, type UsualSwap } from '$lib/kitchenProfile/swaps';
  import { keepers, keepersFlag, removeAllKeepers } from '$lib/stores/keepers';
  import { CARB_LINE_SCOPE, KITCHEN_PROFILE_SCOPES, learnedFrom } from '$lib/kitchenProfile/memory';
  import WeeknightLimitSuggestion from './WeeknightLimitSuggestion.svelte';

  const dispatch = createEventDispatcher<{ editswap: UsualSwap }>();

  let status: string | null = null;
  let confirming = false;
  let forgetButton: HTMLButtonElement;
  let cancelButton: HTMLButtonElement;

  $: remembered = KITCHEN_PROFILE_FIELDS.filter((f) => $savedKitchenProfile[f] !== undefined);
  $: picks = $kitchenSignals.picks.length;
  $: keeperCount = $keepersFlag ? $keepers.length : 0;
  $: hasAnything =
    remembered.length > 0 ||
    $hasStoredSwaps ||
    picks > 0 ||
    Boolean($kitchenSignals.dismissedWeeknightLimit) ||
    keeperCount > 0;

  function forget(field: KitchenProfileField) {
    status = clearKitchenProfileFieldValue(field)
      ? `Cheffy forgot ${KITCHEN_PROFILE_LABELS[field]}.`
      : "Couldn't update this device.";
  }

  function forgetSwap(swap: UsualSwap) {
    status = forgetUsualSwap(swap)
      ? `Cheffy forgot ${formatSwap(swap)}.`
      : "Couldn't update this device.";
  }

  // The question is about the Keepers of the account that asked it.
  $: if (keeperCount === 0) confirming = false;
  $: closeConfirm($userPublickey);
  function closeConfirm(_account: string) {
    confirming = false;
  }

  async function askOrForget() {
    if (keeperCount === 0) return forgetAll();
    status = null;
    confirming = true;
    await tick();
    cancelButton?.focus();
  }

  async function cancelForget() {
    confirming = false;
    await tick();
    forgetButton?.focus();
  }

  function forgetAll() {
    confirming = false;
    const withKeepers = keeperCount > 0;
    // Keepers go too, even ones saved before the feature was switched off.
    const keepersGone = removeAllKeepers();
    status =
      forgetKitchenMemory() && keepersGone
        ? `Cheffy forgot everything it remembered on this device${withKeepers ? ', including your Keepers' : ''}.`
        : "Couldn't update this device.";
  }
</script>

<section
  class="flex flex-col gap-3"
  data-testid="what-cheffy-remembers"
  aria-labelledby="wcr-title"
>
  <div>
    <h2 id="wcr-title" class="text-base font-semibold" style="color: var(--color-text-primary);">
      What Cheffy remembers
    </h2>
    <p class="text-xs text-caption">
      {#if $cheffyAutoMemoryAvailable}
        Kept on this device for this account. One-time requests (“for 6 tonight”) are never
        remembered.
      {:else}
        Only what you confirmed. Kept on this device for this account. Cheffy never saves anything
        on its own, and one-time requests (“for 6 tonight”) are never remembered.
      {/if}
    </p>
  </div>

  {#if $cheffyAutoMemoryAvailable}
    <div class="flex flex-col gap-1" data-testid="auto-memory-setting">
      <label class="inline-flex items-start gap-2 cursor-pointer">
        <input
          type="checkbox"
          class="mt-0.5"
          checked={$autoMemorySetting}
          on:change={(e) => setAutoMemory(e.currentTarget.checked)}
        />
        <span class="text-sm" style="color: var(--color-text-primary);">
          Automatically remember cooking preferences
        </span>
      </label>
      <p class="text-xs text-caption pl-6">
        {$autoMemorySetting
          ? 'Household size and weeknight dinner times you mention, with Undo.'
          : 'Off. Cheffy asks before saving anything.'}
      </p>
    </div>
  {/if}

  <WeeknightLimitSuggestion />

  {#if remembered.length === 0}
    <p class="text-sm text-caption">Nothing yet. Tell Cheffy, or set preferences below.</p>
  {:else}
    <ul class="flex flex-col gap-2">
      {#each remembered as field (field)}
        <li
          class="flex flex-col gap-1 px-3 py-2 rounded-xl"
          style="border: 1px solid var(--color-input-border); background-color: var(--color-input-bg);"
          data-testid="memory-{field}"
        >
          {#if field === 'swaps'}
            <span class="text-sm font-medium" style="color: var(--color-text-primary)"
              >{KITCHEN_PROFILE_LABELS.swaps}:</span
            >
            <ul class="flex flex-col gap-1">
              {#each $savedKitchenProfile.swaps ?? [] as swap (swap.from)}
                <li class="flex items-start justify-between gap-3" data-testid="memory-swap">
                  <span class="text-sm min-w-0 break-words" style="color: var(--color-text-primary)"
                    >{formatSwap(swap)}</span
                  >
                  <span
                    class="flex flex-shrink-0 items-center gap-3 text-sm font-medium text-caption"
                  >
                    <button
                      type="button"
                      class="hover:underline"
                      aria-label={`Edit ${formatSwap(swap)}`}
                      on:click={() => dispatch('editswap', swap)}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      class="hover:underline"
                      aria-label={`Forget ${formatSwap(swap)}`}
                      on:click={() => forgetSwap(swap)}
                    >
                      Forget
                    </button>
                  </span>
                </li>
              {/each}
            </ul>
          {:else}
            <div class="flex items-center justify-between gap-3">
              <span class="text-sm" style="color: var(--color-text-primary)">
                <span class="font-medium">{KITCHEN_PROFILE_LABELS[field]}:</span>
                {formatKitchenProfileValue(field, $savedKitchenProfile[field])}
              </span>
              <span class="flex items-center gap-3 text-sm font-medium text-caption">
                <a href="#kitchen-profile-form" class="hover:underline">Edit</a>
                <button
                  type="button"
                  class="hover:underline"
                  aria-label={`Forget ${KITCHEN_PROFILE_LABELS[field]}`}
                  on:click={() => forget(field)}
                >
                  Forget
                </button>
              </span>
            </div>
          {/if}
          <p class="text-xs text-caption" data-testid="memory-{field}-scope">
            <span class="font-medium">Used for:</span>
            {KITCHEN_PROFILE_SCOPES[field]}
            {field === 'dietaryGoal' && $nourishCarbGoal ? CARB_LINE_SCOPE : ''}
          </p>
          <p class="text-xs text-caption" data-testid="memory-{field}-learned">
            <span class="font-medium">How Cheffy learned it:</span>
            {learnedFrom($kitchenProfileMeta[field])}
          </p>
        </li>
      {/each}
    </ul>
  {/if}

  {#if picks > 0}
    <p class="text-xs text-caption" data-testid="memory-signal-note">
      To suggest a weeknight time limit, this device also keeps the cook time of {picks}
      weeknight {picks === 1 ? 'dinner' : 'dinners'} you picked for your meal plans (no recipe names),
      for up to 45 days.
    </p>
  {/if}

  {#if hasAnything}
    <div>
      {#if confirming}
        <div role="group" aria-labelledby="forget-question" data-testid="forget-confirm">
          <p id="forget-question" class="text-sm" style="color: var(--color-text-primary)">
            Forget everything, including your {keeperCount}
            {keeperCount === 1 ? 'Keeper' : 'Keepers'}? This can’t be undone.
          </p>
          <div class="flex flex-wrap gap-4">
            <button
              type="button"
              class="min-h-11 text-sm font-medium text-caption hover:underline"
              on:click={forgetAll}>Yes, forget everything</button
            >
            <button
              type="button"
              class="min-h-11 text-sm font-medium text-caption hover:underline"
              aria-describedby="forget-question"
              bind:this={cancelButton}
              on:click={cancelForget}>Cancel</button
            >
          </div>
        </div>
      {:else}
        <button
          type="button"
          class="text-sm font-medium text-caption hover:underline"
          bind:this={forgetButton}
          on:click={askOrForget}
        >
          Forget everything
        </button>
        {#if $keepersFlag}
          <p class="text-xs text-caption" data-testid="forget-includes-keepers">
            This also removes your Keepers.
          </p>
        {/if}
      {/if}
    </div>
  {/if}
  {#if status}
    <p class="text-sm text-caption" role="status">{status}</p>
  {/if}
</section>
