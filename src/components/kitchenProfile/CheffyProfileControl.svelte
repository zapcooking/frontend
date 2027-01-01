<script lang="ts">
  /**
   * "Use my cooking preferences" for Cheffy chat (beta).
   *
   * Shows, for the message being typed, exactly which saved fields would
   * be sent and which the message overrides. Rendered only while the
   * flag is on and someone is signed in.
   */
  import { parseKetoDinnerRequest } from '$lib/mealplan/ketoDraft/request';
  import { userPublickey } from '$lib/nostr';
  import {
    activeKitchenProfile,
    cheffySharesDietaryGoal,
    cheffyUsesProfile,
    kitchenProfileFlag,
    setCheffySharesDietaryGoal,
    setCheffyUsesProfile
  } from '$lib/stores/kitchenProfile';
  import {
    KITCHEN_PROFILE_LABELS,
    formatKitchenProfileValue,
    isKitchenProfileEmpty,
    type KitchenProfileField
  } from '$lib/kitchenProfile/profile';
  import type { UsualSwap } from '$lib/kitchenProfile/swaps';
  import { cheffyProfileApplicability, type CheffyProfileMode } from '$lib/kitchenProfile/cheffy';

  import CaretDownIcon from 'phosphor-svelte/lib/CaretDown';

  /** The draft message, live. */
  export let prompt = '';
  export let mode: CheffyProfileMode = 'chat';
  /** Tighter layout for the floating messenger. */
  export let compact = false;
  /**
   * The page also offers Surprise me, which sends in hungry mode and ignores
   * the draft, so it gets its own line describing exactly what it sends.
   */
  export let surpriseMe = false;
  /** The cook's earlier messages in this chat (one-time requests there keep winning). */
  export let earlierMessages: string[] = [];
  /** The page will answer this draft itself, on the device (Keepers). */
  export let answeredOnDevice = false;
  /**
   * True when an attached recipe carries servings on screen: those servings
   * win, so saved householdServings are neither sent nor listed (Check 15).
   */
  export let hasRecipeServings = false;
  /**
   * Collapses to one "Shared with this message:" line while a recipe is
   * attached, with the full list and switches one tap away (Checks 14 & 15).
   */
  export let collapsible = false;
  /** Below 480 px visible height, the collapsed toggle row may be 24 px tall. */
  export let shortViewport = false;

  let expanded = false;
  $: if (!collapsible) expanded = false;

  $: visible = $kitchenProfileFlag && Boolean($userPublickey);
  $: localDraft = answeredOnDevice || (mode === 'chat' && Boolean(parseKetoDinnerRequest(prompt)));
  $: empty = isKitchenProfileEmpty($activeKitchenProfile);
  $: applicability = cheffyProfileApplicability($activeKitchenProfile, {
    prompt,
    mode,
    earlierMessages,
    shareDietaryGoal: $cheffySharesDietaryGoal,
    hasRecipeServings
  });
  $: surprise = surpriseMe
    ? cheffyProfileApplicability($activeKitchenProfile, {
        prompt: '',
        mode: 'hungry',
        earlierMessages,
        shareDietaryGoal: $cheffySharesDietaryGoal,
        hasRecipeServings
      })
    : null;
  $: nowOverridden = applicability.overridden.filter((f) => !applicability.chatOnly.includes(f));

  /** Only the swaps being sent, not every saved one. */
  function describe(field: KitchenProfileField, swaps: UsualSwap[]): string {
    const value = field === 'swaps' ? swaps : $activeKitchenProfile[field];
    return `${KITCHEN_PROFILE_LABELS[field]}: ${formatKitchenProfileValue(field, value)}`;
  }

  $: sharedSummary = applicability.applies.map((f) => describe(f, applicability.swaps)).join(' · ');
  $: collapsedLabel = !$cheffyUsesProfile
    ? 'Shared with this message: off'
    : localDraft
      ? 'Shared with this message: matched on this device'
      : sharedSummary
        ? `Shared with this message: ${sharedSummary}`
        : 'Shared with this message: none';
</script>

{#if visible}
  <div
    class="prefs-root flex flex-col gap-1 text-xs {compact ? 'px-1' : ''}"
    class:is-collapsible={collapsible}
    style="color: var(--color-caption);"
    data-testid="cheffy-profile-control"
  >
    {#if empty}
      <p class="prefs-empty" class:is-short={collapsible && shortViewport} class:is-tall={collapsible && !shortViewport}>
        <a href="/my-kitchen/preferences" class="underline">Add cooking preferences</a>
      </p>
    {:else if collapsible}
      <button
        type="button"
        class="prefs-toggle"
        class:is-short={shortViewport}
        aria-expanded={expanded}
        on:click={() => (expanded = !expanded)}
        data-testid="cheffy-profile-toggle"
      >
        <span class="prefs-toggle-text" data-testid="cheffy-profile-applies">{collapsedLabel}</span>
        <span class="prefs-caret" class:is-open={expanded} aria-hidden="true">
          <CaretDownIcon size={14} weight="bold" />
        </span>
      </button>
      {#if expanded}
        <div class="prefs-drawer flex flex-col gap-1.5" data-testid="cheffy-profile-drawer">
          <label class="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={$cheffyUsesProfile}
              on:change={(e) => setCheffyUsesProfile(e.currentTarget.checked)}
            />
            <span style="color: var(--color-text-primary);">Use my cooking preferences</span>
          </label>
          {#if $cheffyUsesProfile && $activeKitchenProfile.dietaryGoal}
            <!-- The goal is closer to health data: its own opt-in, off by default. -->
            <label
              class="inline-flex items-center gap-2 cursor-pointer pl-5"
              data-testid="cheffy-goal-toggle"
            >
              <input
                type="checkbox"
                checked={$cheffySharesDietaryGoal}
                on:change={(e) => setCheffySharesDietaryGoal(e.currentTarget.checked)}
              />
              <span style="color: var(--color-text-primary);">Also share my dietary goal</span>
            </label>
          {/if}
          {#if $cheffyUsesProfile}
            {#if localDraft}
              <p>Matched on this device.</p>
            {:else if applicability.applies.length > 0}
              <p data-testid="cheffy-profile-applies-full">
                Shared with this message: {sharedSummary}
              </p>
            {/if}
            {#if !localDraft && applicability.withheld.length > 0}
              <p data-testid="cheffy-profile-withheld">Dietary goal isn’t shared.</p>
            {/if}
            {#if !localDraft && nowOverridden.length > 0}
              <p data-testid="cheffy-profile-overridden">
                Using your request for: {nowOverridden.map((f) => KITCHEN_PROFILE_LABELS[f]).join(', ')}
              </p>
            {/if}
            {#if !localDraft && applicability.chatOnly.length > 0}
              <p data-testid="cheffy-profile-chat-only">
                Using this chat’s {applicability.chatOnly
                  .map((f) => KITCHEN_PROFILE_LABELS[f])
                  .join(', ')}.
              </p>
            {/if}
          {/if}
        </div>
      {/if}
    {:else}
      <label class="inline-flex items-center gap-2 cursor-pointer">
        <input
          type="checkbox"
          checked={$cheffyUsesProfile}
          on:change={(e) => setCheffyUsesProfile(e.currentTarget.checked)}
        />
        <span style="color: var(--color-text-primary);">Use my cooking preferences</span>
      </label>
      {#if $cheffyUsesProfile && $activeKitchenProfile.dietaryGoal}
        <!-- The goal is closer to health data: its own opt-in, off by default. -->
        <label
          class="inline-flex items-center gap-2 cursor-pointer pl-5"
          data-testid="cheffy-goal-toggle"
        >
          <input
            type="checkbox"
            checked={$cheffySharesDietaryGoal}
            on:change={(e) => setCheffySharesDietaryGoal(e.currentTarget.checked)}
          />
          <span style="color: var(--color-text-primary);">Also share my dietary goal</span>
        </label>
      {/if}
      {#if $cheffyUsesProfile}
        {#if localDraft}
          <p>Matched on this device.</p>
        {:else if applicability.applies.length > 0}
          <p data-testid="cheffy-profile-applies">
            Shared with this message: {sharedSummary}
          </p>
        {/if}
        {#if !localDraft && applicability.withheld.length > 0}
          <p data-testid="cheffy-profile-withheld">Dietary goal isn’t shared.</p>
        {/if}
        {#if !localDraft && nowOverridden.length > 0}
          <p data-testid="cheffy-profile-overridden">
            Using your request for: {nowOverridden.map((f) => KITCHEN_PROFILE_LABELS[f]).join(', ')}
          </p>
        {/if}
        {#if !localDraft && applicability.chatOnly.length > 0}
          <p data-testid="cheffy-profile-chat-only">
            Using this chat’s {applicability.chatOnly
              .map((f) => KITCHEN_PROFILE_LABELS[f])
              .join(', ')}.
          </p>
        {/if}
        {#if surprise && surprise.applies.length > 0}
          <p data-testid="cheffy-profile-surprise">
            Shared with Surprise me: {surprise.applies
              .map((f) => describe(f, surprise?.swaps ?? []))
              .join(' · ')}
          </p>
        {/if}
      {/if}
    {/if}
  </div>
{/if}

<style>
  .prefs-root.is-collapsible {
    margin-bottom: 4px;
  }
  .prefs-empty.is-short {
    min-height: 24px;
    display: flex;
    align-items: center;
  }
  .prefs-empty.is-tall {
    min-height: 44px;
    display: flex;
    align-items: center;
  }
  .prefs-toggle {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    width: 100%;
    min-height: 44px;
    padding: 0 4px;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: var(--color-caption);
    font-size: 0.75rem;
    line-height: 1.25;
    text-align: left;
    cursor: pointer;
  }
  .prefs-toggle.is-short {
    min-height: 24px;
    height: 24px;
    padding: 0 2px;
  }
  .prefs-toggle:hover {
    background-color: var(--color-hover-bg);
    color: var(--color-text-primary);
  }
  .prefs-toggle:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 1px;
  }
  .prefs-toggle-text {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .prefs-caret {
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    transition: transform 140ms ease;
  }
  .prefs-caret.is-open {
    transform: rotate(180deg);
  }
  .prefs-drawer {
    padding: 6px 8px;
    border-radius: 10px;
    background-color: var(--color-bg-secondary);
    border: 1px solid var(--color-input-border);
  }
</style>
