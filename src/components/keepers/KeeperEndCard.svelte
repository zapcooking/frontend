<script lang="ts">
  /**
   * End of Sous Chef's Cook view: "Would you make this again?" (Keepers).
   *
   * Only a tap on Make again saves, and only for the account this card was
   * opened for: the page re-creates it when the account changes. Skip and
   * Done write nothing.
   */
  import { onMount, tick } from 'svelte';
  import { goto } from '$app/navigation';
  import { computeContentHash } from '$lib/nourish/nourishRelay';
  import { sameKeeper, type KeeperSave } from '$lib/keepers/keepers';
  import { keepers, saveKeeper, undoKeeperSave } from '$lib/stores/keepers';

  /** The account on screen, hex. */
  export let pubkey: string;
  /** Recipe address, `30023:<pubkey>:<d>`. */
  export let a: string;
  /** The recipe text being cooked. */
  export let content: string;
  /** Where Done and Skip go. */
  export let doneHref: string;

  let hash: string | null = null;
  let save: KeeperSave | null = null;
  let failed = false;
  // Each tap swaps the buttons in place, so the second tap of a double tap (or
  // a held Enter key) would land on the opposite action, such as Undo.
  const DOUBLE_TAP_MS = 600;
  let swappedAt = -Infinity;
  const tooSoon = () => performance.now() - swappedAt < DOUBLE_TAP_MS;

  let makeAgainButton: HTMLButtonElement;
  let undoButton: HTMLButtonElement;

  onMount(async () => {
    try {
      hash = await computeContentHash(content);
    } catch {
      hash = '';
    }
  });

  $: entry = $keepers.find((k) => k.a === a);
  // Changed or removed since (another tab, My Kitchen): Undo no longer applies.
  $: if (save && !sameKeeper(entry, save.saved)) save = null;
  // An entry for other recipe text isn't "already a Keeper": Make again updates it.
  $: already = !save && Boolean(entry && entry.hash === hash);

  async function makeAgain() {
    if (tooSoon()) return;
    failed = false;
    const result = saveKeeper(pubkey, { a, hash: hash ?? '' });
    if (result.status === 'failed') {
      failed = true;
      return;
    }
    if (result.status === 'saved') save = result.save;
    swappedAt = performance.now();
    await tick();
    undoButton?.focus();
  }

  async function undo() {
    if (!save || tooSoon()) return;
    failed = !undoKeeperSave(save);
    if (failed) return;
    save = null;
    swappedAt = performance.now();
    await tick();
    makeAgainButton?.focus();
  }
</script>

{#if hash !== null}
  <section class="keeper-card" aria-labelledby="keeper-title" data-testid="keeper-card">
    {#if save || already}
      <h2 id="keeper-title" class="font-semibold" role="status" data-testid="keeper-status">
        {save ? 'Saved as a Keeper on this device.' : 'Already a Keeper on this device.'}
      </h2>
      <div class="flex flex-wrap gap-3">
        {#if save}
          <button
            type="button"
            class="keeper-btn"
            bind:this={undoButton}
            on:click={undo}
            data-testid="keeper-undo">Undo</button
          >
        {/if}
        <a
          class="keeper-btn keeper-primary"
          href={doneHref}
          on:click={(e) => tooSoon() && e.preventDefault()}
          data-testid="cook-done">Done</a
        >
      </div>
    {:else}
      <h2 id="keeper-title" class="font-semibold">Would you make this again?</h2>
      <div class="flex flex-wrap gap-3">
        <button
          type="button"
          class="keeper-btn keeper-primary"
          bind:this={makeAgainButton}
          on:click={makeAgain}
          aria-describedby="keeper-note"
          data-testid="keeper-make-again">Make again</button
        >
        <button
          type="button"
          class="keeper-btn"
          on:click={() => {
            if (!tooSoon()) goto(doneHref);
          }}
          data-testid="keeper-skip">Skip</button
        >
      </div>
      <p id="keeper-note" class="text-xs text-caption">
        Make again saves a private link to the original recipe on this device, without any changes
        you made. It isn’t posted.
      </p>
    {/if}
    {#if failed}
      <p class="text-sm" role="alert" data-testid="keeper-failed">
        Couldn’t save on this device. Nothing was changed.
      </p>
    {/if}
  </section>
{/if}

<style>
  .keeper-card {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    padding: 1rem;
    border-radius: 1rem;
    border: 1px solid var(--color-input-border);
    background-color: var(--color-input-bg);
    color: var(--color-text-primary);
  }
  .keeper-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 2.75rem;
    padding: 0.625rem 1.25rem;
    border-radius: 9999px;
    font-weight: 600;
    border: 1px solid var(--color-input-border);
    color: var(--color-text-primary);
  }
  .keeper-primary {
    border-color: transparent;
    background: var(--color-action);
    color: var(--color-on-action);
  }
</style>
