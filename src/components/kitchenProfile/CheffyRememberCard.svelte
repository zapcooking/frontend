<script lang="ts">
  /**
   * "Remember this" for Cheffy (beta).
   *
   * Reads only the cook's own last message (never Cheffy's reply), shows
   * the exact value it would save, and saves only on a tap, through the
   * same store function the My Kitchen editor uses. One-time requests
   * ("for 6 tonight") are never offered: they win for this chat only.
   * A save is recorded as learned from Cheffy (source and day, no text).
   */
  import { userPublickey } from '$lib/nostr';
  import {
    kitchenProfileFlag,
    savedKitchenProfile,
    saveKitchenProfileField
  } from '$lib/stores/kitchenProfile';
  import {
    KITCHEN_PROFILE_LABELS,
    formatKitchenProfileValue
  } from '$lib/kitchenProfile/profile';
  import {
    detectRememberSuggestions,
    mentionsNetCarbs,
    pendingRememberSuggestions,
    type RememberSuggestion
  } from '$lib/kitchenProfile/cheffy';

  /** The cook's most recent message. */
  export let message = '';
  /**
   * Fields automatic memory already handled for this message (saved, or
   * saved and undone). Not offered again here: Undo means "don't save".
   */
  export let skipFields: readonly string[] = [];

  let dismissedFor: string | null = null;
  let savedLabel: string | null = null;
  let savedFor: string | null = null;
  let failed = false;

  $: if (message !== savedFor) {
    savedLabel = null;
    failed = false;
  }
  $: offers =
    $kitchenProfileFlag && $userPublickey && message && message !== dismissedFor
      ? pendingRememberSuggestions($savedKitchenProfile, detectRememberSuggestions(message)).filter(
          (s) => !skipFields.includes(s.field)
        )
      : [];

  function save(s: RememberSuggestion) {
    failed = !saveKitchenProfileField(s.field, s.value, 'cheffy');
    if (!failed) {
      savedFor = message;
      savedLabel = `${KITCHEN_PROFILE_LABELS[s.field]}: ${formatKitchenProfileValue(s.field, s.value)}`;
    }
  }
</script>

{#if offers.length > 0 || savedLabel}
  <div
    class="flex flex-col gap-2 rounded-xl px-3 py-2 text-sm"
    style="border: 1px solid var(--color-input-border); background-color: var(--color-input-bg); color: var(--color-text-primary);"
    data-testid="cheffy-remember-card"
    role="region"
    aria-label="Remember a cooking preference"
  >
    {#each offers as offer (offer.field)}
      <div class="flex flex-wrap items-center gap-2">
        <span class="flex-1 min-w-[12rem]">
          {#if offer.current === undefined}
            Remember this for future chats and plans? <strong>{KITCHEN_PROFILE_LABELS[offer.field]}:</strong>
            {formatKitchenProfileValue(offer.field, offer.value)}
          {:else}
            Replace your saved <strong>{KITCHEN_PROFILE_LABELS[offer.field]}</strong>
            ({formatKitchenProfileValue(offer.field, offer.current)}) with
            <strong>{formatKitchenProfileValue(offer.field, offer.value)}</strong>?
          {/if}
        </span>
        <button
          type="button"
          class="px-3 py-1 rounded-full text-xs font-medium text-on-action bg-gradient-to-r from-action to-action"
          on:click={() => save(offer)}
        >
          {offer.current === undefined ? 'Save' : 'Replace'}
        </button>
      </div>
    {/each}
    {#if offers.some((o) => o.field === 'dietaryGoal')}
      <p class="text-xs" style="color: var(--color-caption);" data-testid="cheffy-remember-goal-note">
        Saved for dinner drafts. Sharing with chat is optional.{mentionsNetCarbs(message)
          ? ' Net carbs aren’t supported (Nourish estimates total carbs only), so no carb limit is included.'
          : ''}
      </p>
    {/if}
    {#if offers.length > 0}
      <div class="flex items-center gap-3 text-xs" style="color: var(--color-caption);">
        <span>Saved on this device only.</span>
        <button type="button" class="underline" on:click={() => (dismissedFor = message)}>
          Not now
        </button>
      </div>
    {/if}
    {#if savedLabel}
      <p class="text-xs" role="status" style="color: var(--color-caption);">
        Cheffy will remember: {savedLabel}.
        <a href="/my-kitchen/preferences" class="underline">See what Cheffy remembers</a>
      </p>
    {/if}
    {#if failed}
      <p class="text-xs text-red-500" role="alert">Couldn't save on this device.</p>
    {/if}
  </div>
{/if}
