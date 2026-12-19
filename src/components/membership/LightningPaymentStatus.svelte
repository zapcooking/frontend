<script lang="ts">
  import type { LightningCheckout } from '$lib/membership/lightningCheckout';

  /**
   * Under the checkout button: how a payment from the member's own wallet is
   * going, and the payment window as the other way to pay the same invoice.
   */
  export let checkout: LightningCheckout;
</script>

<div class="payment-status" role="status">
  {#if $checkout.notice}
    <p>{$checkout.notice}</p>
  {/if}
  {#if $checkout.error}
    <p class="problem">{$checkout.error}</p>
  {/if}
</div>
{#if $checkout.offerWindow}
  <button type="button" class="open-window" on:click={() => checkout.openWindow()}>
    Open payment window
  </button>
{/if}

<style>
  .payment-status p {
    margin: 0 0 1rem;
    text-align: center;
    color: var(--color-text-primary);
  }

  .payment-status .problem {
    padding: 0.75rem 1rem;
    border: 1px solid var(--color-danger);
    border-radius: 12px;
  }

  .open-window {
    display: block;
    width: 100%;
    min-height: 44px;
    margin-bottom: 1rem;
    padding: 0.75rem 1rem;
    border: 1px solid var(--color-input-border);
    border-radius: 12px;
    background: transparent;
    color: var(--color-text-primary);
    font-weight: 600;
    cursor: pointer;
  }

  .open-window:hover {
    background: var(--color-input-bg);
  }
</style>
