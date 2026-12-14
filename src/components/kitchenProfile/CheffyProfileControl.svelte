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
    cheffyUsesProfile,
    kitchenProfileFlag,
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

  $: visible = $kitchenProfileFlag && Boolean($userPublickey);
  $: empty = isKitchenProfileEmpty($activeKitchenProfile);
  $: applicability = cheffyProfileApplicability($activeKitchenProfile, { prompt, mode });
  $: surpriseApplies = surpriseMe
    ? cheffyProfileApplicability($activeKitchenProfile, { prompt: '', mode: 'hungry' }).applies
    : [];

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
        {#if applicability.overridden.length > 0}
          <p data-testid="cheffy-profile-overridden">
            Your message takes precedence over: {applicability.overridden
              .map((f) => KITCHEN_PROFILE_LABELS[f])
              .join(', ')}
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
