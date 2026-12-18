<script lang="ts">
  /**
   * Automatic cooking memory, near the composer (beta).
   *
   * Before the first automatic save: one short, dismissible note that
   * Cheffy can remember how you cook, linking to Preferences.
   * After a message changes a saved value: one compact notice with the
   * actual value and Undo. Undo only applies while nothing newer changed
   * that preference (see `undoAutoMemory`). Renders nothing while the flag
   * is off or nobody is signed in.
   */
  import { userPublickey } from '$lib/nostr';
  import {
    autoMemoryIntroVisible,
    canUndoAutoMemory,
    dismissAutoMemoryIntro,
    kitchenProfileFlag,
    savedKitchenProfile,
    kitchenProfileMeta,
    undoAutoMemory,
    type AutoMemoryChange
  } from '$lib/stores/kitchenProfile';
  import { autoMemoryPhrase } from '$lib/kitchenProfile/autoMemory';
  import XIcon from 'phosphor-svelte/lib/X';

  /** What the cook's latest message changed, or null. */
  export let change: AutoMemoryChange | null = null;
  /** Tighter layout for the floating messenger. */
  export let compact = false;

  let undoneFor: AutoMemoryChange | null = null;
  let staleFor: AutoMemoryChange | null = null;

  $: pubkey = String($userPublickey || '')
    .trim()
    .toLowerCase();
  // Another account never sees this notice.
  $: shown = $kitchenProfileFlag && change && change.pubkey === pubkey ? change : null;
  $: undone = shown !== null && undoneFor === shown;
  // Re-checked whenever the saved profile changes, so Undo disappears as
  // soon as something newer owns the preference.
  $: undoable = stillUndoable(shown, undone, staleFor, $savedKitchenProfile, $kitchenProfileMeta);

  // The profile and notes are passed only so Svelte re-runs this when they change.
  function stillUndoable(
    c: AutoMemoryChange | null,
    isUndone: boolean,
    stale: AutoMemoryChange | null,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    ..._deps: unknown[]
  ): boolean {
    return c !== null && !isUndone && stale !== c && canUndoAutoMemory(c);
  }
  const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
  $: summary = shown
    ? shown.entries.map((e) => cap(autoMemoryPhrase(e.field, e.after.value))).join(' · ')
    : '';
  $: updated = shown?.entries.some((e) => e.before.value !== undefined) ?? false;

  function undo() {
    if (!shown) return;
    const result = undoAutoMemory(shown);
    if (result === 'undone') undoneFor = shown;
    else staleFor = shown;
  }
</script>

{#if shown}
  <p
    class="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs {compact ? 'px-1' : ''}"
    style="color: var(--color-caption);"
    role="status"
    data-testid="cheffy-memory-notice"
  >
    {#if undone}
      <span>Undone</span>
    {:else}
      <span style="color: var(--color-text-primary);">
        {updated ? 'Updated' : 'Remembered'} · {summary}
      </span>
      {#if undoable}
        <span aria-hidden="true">·</span>
        <button type="button" class="underline font-medium" on:click={undo}>Undo</button>
      {:else if staleFor === shown}
        <span>· Changed since</span>
      {/if}
    {/if}
  </p>
{:else if $autoMemoryIntroVisible}
  <p
    class="flex items-center gap-2 text-xs {compact ? 'px-1' : ''}"
    style="color: var(--color-caption);"
    data-testid="cheffy-memory-intro"
  >
    <span class="flex-1">
      Cheffy can remember how you like to cook.
      <a href="/my-kitchen/preferences" class="underline">Manage memory</a>
    </span>
    <button
      type="button"
      class="p-2 -m-1 rounded-full"
      aria-label="Dismiss memory note"
      on:click={dismissAutoMemoryIntro}
    >
      <XIcon size={12} weight="bold" />
    </button>
  </p>
{/if}
