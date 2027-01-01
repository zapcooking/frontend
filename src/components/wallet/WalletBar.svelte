<script lang="ts">
  /** The top of a screen inside the wallet: what it is, one step back, and close. */
  import { createEventDispatcher } from 'svelte';
  import ArrowLeftIcon from 'phosphor-svelte/lib/ArrowLeft';
  import XIcon from 'phosphor-svelte/lib/X';

  export let title: string;
  /** Where the arrow leads. No arrow without it. */
  export let back = '';
  export let locked = false;

  const dispatch = createEventDispatcher<{ back: void; close: void }>();
</script>

<header class="wallet-bar">
  {#if back}
    <button
      type="button"
      disabled={locked}
      on:click={() => dispatch('back')}
      aria-label={`Back to ${back}`}
      title={`Back to ${back}`}
    >
      <ArrowLeftIcon size={21} />
    </button>
  {/if}
  <h2>{title}</h2>
  <button type="button" on:click={() => dispatch('close')} aria-label="Close" title="Close">
    <XIcon size={21} />
  </button>
</header>

<style>
  .wallet-bar {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    flex-shrink: 0;
    min-height: 4rem;
    /* Close sits exactly where it does on the wallet's own header (WalletHeader). */
    padding: 0.875rem 0.625rem 0.375rem 0.25rem;
  }
  h2 {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    padding-left: 0.5rem;
    font-size: 1.1875rem;
    font-weight: 700;
    color: var(--color-text-primary);
  }
  h2:first-child {
    padding-left: 1.25rem;
  }
  @media (max-width: 480px) {
    .wallet-bar {
      padding-right: 0.125rem;
    }
  }
  @media (max-width: 400px) {
    .wallet-bar {
      padding-inline: 0;
      margin-inline: -0.25rem -0.625rem;
    }
    h2:first-child {
      padding-left: 0.75rem;
    }
  }
  button {
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    width: 2.75rem;
    height: 2.75rem;
    border-radius: 0.75rem;
    color: var(--color-caption);
    cursor: pointer;
  }
  button:hover:not(:disabled) {
    color: var(--color-text-primary);
    background-color: color-mix(in srgb, var(--color-text-primary) 9%, transparent);
  }
  button:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  button:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 1px;
  }
</style>
