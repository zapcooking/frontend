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

  $: visible = $kitchenProfileFlag && Boolean($userPublickey);
  $: localDraft = answeredOnDevice || (mode === 'chat' && Boolean(parseKetoDinnerRequest(prompt)));
  $: empty = isKitchenProfileEmpty($activeKitchenProfile);
  $: applicability = cheffyProfileApplicability($activeKitchenProfile, {
    prompt,
    mode,
    earlierMessages,
    shareDietaryGoal: $cheffySharesDietaryGoal
  });
  $: surprise = surpriseMe
    ? cheffyProfileApplicability($activeKitchenProfile, {
        prompt: '',
        mode: 'hungry',
        earlierMessages,
        shareDietaryGoal: $cheffySharesDietaryGoal
      })
    : null;
  $: nowOverridden = applicability.overridden.filter((f) => !applicability.chatOnly.includes(f));

  /** Only the swaps being sent, not every saved one. */
  function describe(field: KitchenProfileField, swaps: UsualSwap[]): string {
    const value = field === 'swaps' ? swaps : $activeKitchenProfile[field];
    return `${KITCHEN_PROFILE_LABELS[field]}: ${formatKitchenProfileValue(field, value)}`;
  }
</script>

{#if visible}
  <div
    class="flex flex-col gap-1 text-xs {compact ? 'px-1' : ''}"
    style="color: var(--color-caption);"
    data-testid="cheffy-profile-control"
  >
    {#if empty}
      <p>
        <a href="/my-kitchen/preferences" class="underline">Add cooking preferences</a>
      </p>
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
            Shared with this message:
            {applicability.applies.map((f) => describe(f, applicability.swaps)).join(' · ')}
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
