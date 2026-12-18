<script lang="ts">
  /**
   * "Save a weeknight dinner time limit?" (organic memory prototype).
   *
   * Shown only while `weeknightSuggestion` has one: flag on, signed in, no
   * limit saved, not dismissed, enough quick weeknight dinner picks. Says
   * why, saves only on Save, and Not for me stops it.
   */
  import { userPublickey } from '$lib/nostr';
  import {
    acceptWeeknightSuggestion,
    dismissWeeknightSuggestion,
    savedKitchenProfile,
    weeknightSuggestion
  } from '$lib/stores/kitchenProfile';
  import { weeknightSuggestionReason } from '$lib/kitchenProfile/signals';

  /** The limit this card just saved, and for which account. */
  let saved: { pubkey: string; minutes: number } | null = null;
  let failed = false;

  // The confirmation only describes what's still true: same account, and
  // that limit still saved. Forgetting it, Forget everything or switching
  // accounts drops it for good.
  $: if (
    saved &&
    (saved.pubkey !== $userPublickey || $savedKitchenProfile.weeknightMaxMinutes !== saved.minutes)
  ) {
    saved = null;
  }

  function accept() {
    const minutes = $weeknightSuggestion?.minutes;
    const pubkey = $userPublickey;
    failed = !acceptWeeknightSuggestion();
    if (!failed && minutes !== undefined && pubkey) saved = { pubkey, minutes };
  }
</script>

{#if $weeknightSuggestion}
  <div
    class="flex flex-col gap-2 rounded-xl px-3 py-2 text-sm"
    style="border: 1px solid var(--color-input-border); background-color: var(--color-input-bg); color: var(--color-text-primary);"
    data-testid="weeknight-limit-suggestion"
    role="region"
    aria-label="Suggested cooking preference"
  >
    <p>
      Keep weeknight dinners under <strong>{$weeknightSuggestion.minutes} minutes</strong>?
    </p>
    <p class="text-xs" style="color: var(--color-caption);" data-testid="weeknight-limit-reason">
      Why: {weeknightSuggestionReason($weeknightSuggestion)} Only recipes you picked yourself count,
      not ones Cheffy suggested. Kept on this device.
    </p>
    <div class="flex items-center gap-3">
      <button
        type="button"
        class="px-3 py-1 rounded-full text-xs font-medium text-on-action bg-gradient-to-r from-action to-action"
        on:click={accept}
      >
        Save
      </button>
      <button
        type="button"
        class="text-xs underline"
        style="color: var(--color-caption);"
        on:click={() => dismissWeeknightSuggestion()}
      >
        Not for me
      </button>
    </div>
    {#if failed}
      <p class="text-xs text-red-500" role="alert">Couldn't save on this device.</p>
    {/if}
  </div>
{:else if saved}
  <p
    class="text-xs"
    role="status"
    style="color: var(--color-caption);"
    data-testid="weeknight-limit-saved"
  >
    Saved: weeknight dinners under {saved.minutes} minutes.
    <a href="/my-kitchen/preferences" class="underline">See what Cheffy remembers</a>
  </p>
{/if}
