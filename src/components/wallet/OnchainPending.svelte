<script lang="ts">
  /**
   * An on-chain payment nobody knows the outcome of yet. It asks the wallet when
   * it opens, and offers only what is safe by then (see `$lib/wallet/onchainSend`).
   */
  import { createEventDispatcher, onMount } from 'svelte';
  import WarningIcon from 'phosphor-svelte/lib/Warning';
  import { onchainWallet } from '$lib/spark';
  import { PENDING_MESSAGE } from '$lib/wallet/paymentOutcome';
  import {
    onchainSends,
    wayOut,
    type OnchainResult,
    type RetryQuote,
    type Unsettled,
    type WayOut
  } from '$lib/wallet/onchainSend';

  export let record: Unsettled;

  type Wallet = Awaited<ReturnType<typeof onchainWallet>>;
  type Quote = RetryQuote<Awaited<ReturnType<Wallet['prepare']>>['prepareResponse']>;

  /** `result`: what happened to it. 'none' if a new payment can be started without knowing. */
  const dispatch = createEventDispatcher<{
    settled: { record: Unsettled; result: Exclude<OnchainResult, { kind: 'pending' | 'error' }> };
  }>();

  let busy: '' | 'check' | 'quote' | 'send' | 'new' = '';
  let quote: Quote | null = null;
  let asked: WayOut = null;
  let notFound = false;
  let error = '';
  let out: WayOut = null;
  $: if (!busy) out = wayOut(record, Date.now());

  async function run(
    what: typeof busy,
    work: (wallet: Wallet) => Promise<OnchainResult | { kind: 'quote'; quote: Quote }>
  ) {
    if (busy) return;
    busy = what;
    error = '';
    notFound = false;
    try {
      const wallet = await onchainWallet();
      if (wallet.identity !== record.wallet) return;
      const result = await work(wallet);
      if (result.kind === 'quote') quote = result.quote;
      else if (result.kind === 'error') error = result.message;
      else if (result.kind === 'pending') {
        record = result.record;
        notFound = true;
      } else dispatch('settled', { record, result });
    } catch (e) {
      error = e instanceof Error ? e.message : 'Something went wrong. Please try again.';
    } finally {
      busy = '';
    }
  }

  const check = () => run('check', (wallet) => onchainSends.check(wallet));
  const askFee = () => run('quote', (wallet) => onchainSends.quoteAgain(wallet));
  async function sendAgain() {
    const again = quote;
    if (!again || busy) return;
    await run('send', (wallet) => onchainSends.sendAgain(wallet, again));
    quote = null;
  }
  async function startNew() {
    const agreed = asked;
    if (!agreed || busy) return;
    await run('new', (wallet) => onchainSends.startNew(wallet, agreed));
    asked = null;
  }

  onMount(check);

  const sats = (amount: number) => `${amount.toLocaleString()} sats`;
  const plain =
    'flex-1 py-3 px-4 rounded-xl border border-input text-caption hover:text-primary-color transition-colors disabled:opacity-50 disabled:cursor-not-allowed';
  const action =
    'flex-1 py-3 px-4 rounded-xl bg-action hover:bg-action-hover disabled:opacity-50 disabled:cursor-not-allowed text-on-action font-medium transition-colors';
</script>

<section
  class="mb-4 p-4 rounded-lg space-y-3 text-sm text-primary-color"
  style="background-color: rgba(245, 158, 11, 0.12);"
  aria-label="On-chain payment still pending"
>
  <div
    class="flex items-center gap-2 font-medium"
    style="color: var(--color-warning);"
    role="status"
  >
    <WarningIcon size={20} />
    <span>{PENDING_MESSAGE}</span>
  </div>
  <p>
    On-chain payment of {sats(record.recipientSats)} to
    <span class="font-mono break-all">{record.address}</span>
  </p>
  <p class="text-caption">
    You can't start another on-chain payment from this wallet yet. Lightning payments and receiving
    still work.
    {#if !record.key}
      This payment uses your USD balance, so it can't be tried again.
    {/if}
  </p>

  <div aria-live="polite">
    {#if busy === 'check'}
      <p class="text-caption">Checking your wallet…</p>
    {:else if error}
      <p style="color: var(--color-danger);">{error}</p>
    {:else if notFound && !asked}
      <p class="text-caption">Your wallet doesn't show this payment yet.</p>
    {/if}
  </div>

  {#if asked}
    <div class="space-y-3" role="alert">
      <p>
        {#if asked === 'last'}
          After 8 days, we still can't tell what happened. This payment may have gone through, so a
          new one could pay twice.
        {:else}
          Your wallet doesn't show this payment, and your balance doesn't either.
        {/if}
        Before you pay again,
        <a
          class="underline"
          href="https://mempool.space/address/{record.address}"
          target="_blank"
          rel="noopener noreferrer">look up the address</a
        >
        or ask the recipient.
        {#if !record.key}
          Part of your USD balance may now be in sats.
        {/if}
      </p>
      <div class="flex gap-3">
        <button type="button" class={plain} disabled={!!busy} on:click={() => (asked = null)}>
          Keep waiting
        </button>
        <button type="button" class={action} disabled={!!busy} on:click={startNew}>
          {busy === 'new' ? 'Checking…' : 'Start a new payment'}
        </button>
      </div>
    </div>
  {:else if quote}
    <div class="space-y-3">
      <p>
        This repeats the same payment, it doesn't add a second one. {sats(record.recipientSats)} +
        {sats(quote.feeSats)} network fee.
      </p>
      <div class="flex gap-3">
        <button type="button" class={plain} disabled={!!busy} on:click={() => (quote = null)}>
          Not now
        </button>
        <button type="button" class={action} disabled={!!busy} on:click={sendAgain}>
          {busy === 'send' ? 'Sending…' : 'Confirm'}
        </button>
      </div>
    </div>
  {:else}
    <div class="flex gap-3">
      <button type="button" class={plain} disabled={!!busy} on:click={check}>Check again</button>
      {#if record.key}
        <button type="button" class={action} disabled={!!busy} on:click={askFee}>
          {busy === 'quote' ? 'Getting the fee…' : 'Try again'}
        </button>
      {/if}
    </div>
    {#if out}
      <button type="button" class="w-full {plain}" disabled={!!busy} on:click={() => (asked = out)}>
        Start a new payment
      </button>
    {/if}
  {/if}
</section>
