<script lang="ts">
  import { onMount } from 'svelte';
  import { nip19 } from 'nostr-tools';
  import { ndk, userPublickey } from '$lib/nostr';
  import { billingPageUrl } from '$lib/membership/cardCheckout';
  import type { CheckoutNotice } from '$lib/membership/checkoutNotice';

  /**
   * Shown in place of a checkout or a confirmation. The words are Growth's,
   * so ask there before changing one.
   */
  export let notice: CheckoutNotice;
  /** For 'unconfirmed': ask about the same payment again. */
  export let onRetry: () => void = () => {};
  export let retrying = false;

  const SUPPORT = 'support@zap.cooking';

  let card: HTMLElement;
  // It takes the place of a long page, often scrolled down to its pay button.
  onMount(() => {
    card.focus({ preventScroll: true });
    card.scrollIntoView({ block: 'center' });
  });

  let openingBilling = false;
  let billingError: string | null = null;

  function formatDate(date: string): string {
    return new Date(date).toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'long',
      day: 'numeric'
    });
  }

  function supportLink(subject: string, pubkey: string): string {
    const account = pubkey ? `My account: ${nip19.npubEncode(pubkey)}\n\n` : '';
    return `mailto:${SUPPORT}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(account)}`;
  }

  async function openBilling() {
    openingBilling = true;
    billingError = null;
    try {
      window.location.href = await billingPageUrl($ndk, $userPublickey, window.location.href);
    } catch (err) {
      billingError = err instanceof Error ? err.message : String(err);
      openingBilling = false;
    }
  }
</script>

<!-- Coming back from Stripe with the Back button shows the page as it was left. -->
<svelte:window on:pageshow={() => (openingBilling = false)} />

<div class="checkout-notice" role="status" tabindex="-1" bind:this={card}>
  {#if notice.kind === 'renews'}
    <h1>Your Cook+ already renews</h1>
    <p>
      Your next renewal is on {formatDate(notice.date)}, so you don't need to buy it again. You
      haven't been charged for this checkout.
    </p>
    <button type="button" on:click={openBilling} disabled={openingBilling}>Manage billing</button>
  {:else if notice.kind === 'renewal-failed'}
    <h1>Your Cook+ renewal didn't go through</h1>
    <p>
      Please update your card instead of buying again. You haven't been charged for this checkout.
    </p>
    <button type="button" on:click={openBilling} disabled={openingBilling}>Update card</button>
  {:else if notice.kind === 'founder'}
    <h1>You already have Cook+</h1>
    <p>
      Your Founders Club seat includes everything in Cook+, for life. There's nothing to buy, and
      you haven't been charged.
    </p>
    <a class="button" href="/explore">Explore recipes</a>
  {:else if notice.kind === 'contact'}
    <h1>Please email us before you pay</h1>
    <p>
      We need to check something on this account before you can buy Cook+. You haven't been charged.
    </p>
    <a class="button" href={supportLink('Buying Cook+', $userPublickey)}>Email {SUPPORT}</a>
  {:else if notice.kind === 'held'}
    <h1>We have your payment, but need to check it</h1>
    <p>
      Nothing has been added to your membership yet. Please don't pay again. Email us and we'll sort
      it out with you.
    </p>
    <a class="button" href={supportLink('Membership payment to check', $userPublickey)}>
      Email {SUPPORT}
    </a>
  {:else if notice.kind === 'unmatched'}
    <h1>We couldn't match this payment to your account</h1>
    <p>
      Please don't pay again. If you paid with another account, sign in with that one and open this
      page again. Otherwise, email us and we'll sort it out with you.
    </p>
    <a class="button" href={supportLink('Membership payment to match', $userPublickey)}>
      Email {SUPPORT}
    </a>
  {:else if notice.kind === 'unconfirmed'}
    <h1>We have your payment, but couldn't confirm your membership</h1>
    <p>Please try again here. It won't charge you. Don't start a new payment.</p>
    <button type="button" on:click={onRetry} disabled={retrying}>Try again</button>
    <p class="after">
      Still not working?
      <a href={supportLink('Membership not confirmed after payment', $userPublickey)}
        >Email {SUPPORT}</a
      >.
    </p>
  {/if}
  {#if billingError}
    <p class="after problem" role="alert">{billingError}</p>
  {/if}
</div>

<style>
  .checkout-notice {
    max-width: 480px;
    margin: 0 auto;
    padding: 2rem 1.25rem;
    border: 1px solid var(--color-input-border);
    border-radius: 16px;
    background: var(--color-bg-secondary);
    color: var(--color-text-primary);
    text-align: center;
  }

  .checkout-notice:focus {
    outline: none;
  }

  h1 {
    margin: 0 0 0.75rem;
    font-size: 1.5rem;
    font-weight: 700;
    line-height: 1.25;
    text-wrap: balance;
  }

  p {
    margin: 0 0 1.5rem;
    line-height: 1.5;
  }

  button,
  .button {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    min-height: 48px;
    padding: 0.75rem 1rem;
    border: none;
    border-radius: 12px;
    background: var(--color-action);
    color: var(--color-on-action);
    font-weight: 600;
    text-decoration: none;
    cursor: pointer;
  }

  button:disabled {
    opacity: 0.6;
    cursor: wait;
  }

  .after {
    margin: 1rem 0 0;
    font-size: 0.9375rem;
  }

  .after a {
    text-decoration: underline;
  }

  .problem {
    color: var(--color-danger);
  }
</style>
