<script lang="ts">
  /** Shown when another tab signed in to a different account ($lib/otherTabAccount). */
  import { otherTabAccount } from '$lib/otherTabAccount';
  import { saveOpenDrafts } from '$lib/draftOwner';
  import CustomName from './CustomName.svelte';

  function reload() {
    saveOpenDrafts();
    window.location.reload();
  }
</script>

{#if $otherTabAccount}
  <div class="notice" role="alert">
    <p>
      You're now signed in as
      <strong><CustomName pubkey={$otherTabAccount} interactive={false} /></strong>
      in another tab. Reload to continue here. If you're typing a message, copy it first, because it won't
      be kept. Unfinished posts, recipes and articles stay with the account that wrote them. You can't
      change your planner, groceries or pantry here until you reload.
    </p>
    <button type="button" on:click={reload}>Reload</button>
  </div>
{/if}

<style>
  .notice {
    position: fixed;
    top: calc(env(safe-area-inset-top, 0px) + 1rem);
    left: 50%;
    transform: translateX(-50%);
    /* Above dialogs, level with toasts. */
    z-index: 10001;
    display: flex;
    align-items: center;
    gap: 1rem;
    width: calc(100vw - 2rem);
    max-width: 36rem;
    padding: 0.875rem 1rem;
    border: 1px solid var(--color-input-border);
    border-radius: 0.75rem;
    background: var(--color-bg-secondary);
    color: var(--color-text-primary);
    box-shadow: 0 4px 20px rgba(0, 0, 0, 0.35);
    font-size: 0.875rem;
    line-height: 1.4;
  }
  p {
    flex: 1;
    min-width: 0;
    margin: 0;
    overflow-wrap: anywhere;
  }
  button {
    flex: none;
    min-height: 2.75rem;
    padding: 0 1rem;
    border-radius: 9999px;
    background: var(--color-action);
    color: var(--color-on-action);
    font-weight: 600;
    cursor: pointer;
  }
</style>
