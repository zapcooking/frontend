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
  import CheckCircleIcon from 'phosphor-svelte/lib/CheckCircle';
  import WarningIcon from 'phosphor-svelte/lib/Warning';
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
  import { cookingSyncFlag, cookingSyncOn, cookingSyncProblem } from '$lib/cookingSync/flag';
  import { cookingSync, everSynced, forgetEverywhere } from '$lib/stores/cookingSync';
  import WeeknightLimitSuggestion from './WeeknightLimitSuggestion.svelte';
  import './preferences.css';

  const dispatch = createEventDispatcher<{ editswap: UsualSwap }>();

  const FAILED = "Couldn't update this device.";
  let status: string | null = null;
  let confirming = false;
  let forgotEverywhere = false;
  let heading: HTMLElement;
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
  /** Forgetting may reach the cook's other devices, even with nothing on this one. */
  $: synced = $cookingSyncFlag && $cookingSync.mode !== 'never';
  $: syncing = $cookingSync.mode === 'on';

  function forget(field: KitchenProfileField) {
    status = clearKitchenProfileFieldValue(field)
      ? `Cheffy forgot ${KITCHEN_PROFILE_LABELS[field]}.`
      : FAILED;
  }

  function forgetSwap(swap: UsualSwap) {
    status = forgetUsualSwap(swap) ? `Cheffy forgot ${formatSwap(swap)}.` : FAILED;
  }

  // The question is about the Keepers of the account that asked it.
  $: if (keeperCount === 0 && !synced) confirming = false;
  $: closeConfirm($userPublickey);
  function closeConfirm(_account: string) {
    confirming = false;
    status = null;
    forgotEverywhere = false;
  }

  async function askOrForget() {
    // Always asked when other devices could be cleared too (cooking sync, section 9C).
    if (keeperCount === 0 && !everSynced()) return forgetAll();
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

  /** The pressed button is gone, so the heading gets the focus. */
  async function focusHeading() {
    await tick();
    // The list is still there after a failure, and the message is below it.
    heading?.focus({ preventScroll: status === FAILED });
  }

  /** On a device that has ever synced. */
  function forgetOn(where: 'device' | 'all') {
    confirming = false;
    forgotEverywhere = false;
    if (!forgetEverywhere(where)) status = FAILED;
    else if (where === 'device') {
      status = 'Cheffy forgot everything on this device. Your synced copy stays.';
    } else {
      forgotEverywhere = true;
      status =
        'Cheffy forgot everything on this device. Every other device that has synced will clear when it next opens, unless you turned sync off there with “On this device”.';
    }
    void focusHeading();
  }

  function forgetAll() {
    confirming = false;
    const withKeepers = keeperCount > 0;
    // Keepers go too, even ones saved before the feature was switched off.
    const keepersGone = removeAllKeepers();
    status =
      forgetKitchenMemory() && keepersGone
        ? `Cheffy forgot everything it remembered on this device${withKeepers ? ', including your Keepers' : ''}.`
        : FAILED;
    void focusHeading();
  }
</script>

<section
  class="flex flex-col gap-3"
  data-testid="what-cheffy-remembers"
  aria-labelledby="wcr-title"
>
  <div>
    <h2
      id="wcr-title"
      class="text-base font-semibold scroll-mt-24"
      style="color: var(--color-text-primary);"
      tabindex="-1"
      bind:this={heading}
    >
      What Cheffy remembers
    </h2>
    {#if $cookingSyncProblem}
      <p class="text-sm" data-testid="memory-sync-problem">
        <a class="pref-link" href="#cooking-sync">Sync needs your attention.</a>
      </p>
    {/if}
    <p class="text-xs text-caption">
      {#if $cookingSyncOn}
        Kept for this account and synced with your other devices. Your dietary goal and swaps stay
        on this device. One-time requests (“for 6 tonight”) are never remembered.
      {:else if $cheffyAutoMemoryAvailable}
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
            <div class="flex flex-wrap items-center justify-between gap-x-3">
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

  {#if status}
    <div
      class="pref-note"
      class:done={status !== FAILED}
      class:warns={status === FAILED}
      data-testid="forget-result"
    >
      <svelte:component
        this={status === FAILED ? WarningIcon : CheckCircleIcon}
        size="1.25rem"
        aria-hidden="true"
      />
      <p role="status">
        {status}
        {#if forgotEverywhere && synced && !$cookingSync.busy && !$cookingSync.idsWaiting}
          We’ve asked relays to delete the old copy. Some may keep an encrypted copy.
        {/if}
      </p>
    </div>
  {/if}
  {#if hasAnything || synced}
    <div>
      {#if confirming && synced}
        <div
          role="group"
          aria-labelledby="forget-question"
          class="pref-danger"
          data-testid="forget-confirm-synced"
        >
          <p id="forget-question">
            {#if syncing}
              <strong>Forget everything?</strong> This clears this device now, and every other device
              that has synced when it next opens, Keepers included.
            {:else}
              <strong>Forget everything where?</strong> “On all my devices” also clears every other device
              that has synced when it next opens, Keepers included.
            {/if}
            <strong>This can’t be undone.</strong> Only a device where you turned sync off with “On this
            device” keeps what it has.
          </p>
          <div class="flex flex-wrap gap-3">
            {#if syncing}
              <button type="button" class="pref-button deletes" on:click={() => forgetOn('all')}
                >Yes, forget everything</button
              >
            {:else}
              <button
                type="button"
                class="pref-button deletes-too wide"
                on:click={() => forgetOn('device')}>On this device</button
              >
              <button
                type="button"
                class="pref-button deletes-too wide"
                on:click={() => forgetOn('all')}>On all my devices</button
              >
            {/if}
            <button
              type="button"
              class="pref-button cancel"
              class:wide={!syncing}
              aria-describedby="forget-question"
              bind:this={cancelButton}
              on:click={cancelForget}>Cancel</button
            >
          </div>
        </div>
      {:else if confirming}
        <div
          role="group"
          aria-labelledby="forget-question"
          class="pref-danger"
          data-testid="forget-confirm"
        >
          <p id="forget-question">
            Forget everything, including your {keeperCount}
            {keeperCount === 1 ? 'Keeper' : 'Keepers'}? <strong>This can’t be undone.</strong>
          </p>
          <div class="flex flex-wrap gap-3">
            <button type="button" class="pref-button deletes" on:click={forgetAll}
              >Yes, forget everything</button
            >
            <button
              type="button"
              class="pref-button cancel"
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
</section>

<style>
  /* Focused by the page, not by the keyboard. */
  h2:focus {
    outline: none;
  }
</style>
