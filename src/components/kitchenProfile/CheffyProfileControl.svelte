<script lang="ts">
  /**
   * "Use my cooking preferences" for Cheffy chat (beta).
   *
   * Shows, for the message being typed, exactly which saved fields would
   * be sent and which the message overrides. Rendered only while the
   * flag is on and someone is signed in.
   */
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
  import {
    cheffyProfileApplicability,
    type CheffyProfileMode
  } from '$lib/kitchenProfile/cheffy';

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

  $: visible = $kitchenProfileFlag && Boolean($userPublickey);
  $: empty = isKitchenProfileEmpty($activeKitchenProfile);
  $: applicability = cheffyProfileApplicability($activeKitchenProfile, {
    prompt,
    mode,
    earlierMessages,
    shareDietaryGoal: $cheffySharesDietaryGoal
  });
  $: surpriseApplies = surpriseMe
    ? cheffyProfileApplicability($activeKitchenProfile, {
        prompt: '',
        mode: 'hungry',
        earlierMessages,
        shareDietaryGoal: $cheffySharesDietaryGoal
      }).applies
    : [];
  $: nowOverridden = applicability.overridden.filter((f) => !applicability.chatOnly.includes(f));

  function describe(field: KitchenProfileField): string {
    return `${KITCHEN_PROFILE_LABELS[field]}: ${formatKitchenProfileValue(field, $activeKitchenProfile[field])}`;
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
        <a href="/my-kitchen/preferences" class="underline">Add cooking preferences</a> so Cheffy can
        size and time recipes for you.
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
        <label class="inline-flex items-center gap-2 cursor-pointer pl-5" data-testid="cheffy-goal-toggle">
          <input
            type="checkbox"
            checked={$cheffySharesDietaryGoal}
            on:change={(e) => setCheffySharesDietaryGoal(e.currentTarget.checked)}
          />
          <span style="color: var(--color-text-primary);">Also share my dietary goal</span>
        </label>
      {/if}
      {#if $cheffyUsesProfile}
        {#if applicability.applies.length > 0}
          <p data-testid="cheffy-profile-applies">
            Sent to our AI provider (OpenAI) with this message:
            {applicability.applies.map(describe).join(' · ')}
          </p>
        {:else if prompt.trim() || mode === 'hungry'}
          <p>None of your preferences apply to this message, so none are sent.</p>
        {:else}
          <p>Preferences that fit your next message are sent with it to our AI provider (OpenAI).</p>
        {/if}
        {#if applicability.withheld.length > 0}
          <p data-testid="cheffy-profile-withheld">
            Not sent: your dietary goal ({formatKitchenProfileValue('dietaryGoal', $activeKitchenProfile.dietaryGoal)}).
            Turn on “Also share my dietary goal” to send it with recipe requests.
          </p>
        {/if}
        {#if nowOverridden.length > 0}
          <p data-testid="cheffy-profile-overridden">
            Your message takes precedence over: {nowOverridden
              .map((f) => KITCHEN_PROFILE_LABELS[f])
              .join(', ')}
          </p>
        {/if}
        {#if applicability.chatOnly.length > 0}
          <p data-testid="cheffy-profile-chat-only">
            For this chat only, what you asked earlier wins over your saved {applicability.chatOnly
              .map((f) => KITCHEN_PROFILE_LABELS[f])
              .join(', ')}. Your saved preferences don't change; Start over to use them again.
          </p>
        {/if}
        {#if surpriseMe}
          <p data-testid="cheffy-profile-surprise">
            {#if surpriseApplies.length > 0}
              Surprise me ignores your draft and sends: {surpriseApplies.map(describe).join(' · ')}
            {:else}
              Surprise me sends none of your preferences.
            {/if}
          </p>
        {/if}
      {/if}
    {/if}
  </div>
{/if}
