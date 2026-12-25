<script lang="ts">
  /** One payment in the wallet's activity: who and why, when, and how much. */
  import { createEventDispatcher } from 'svelte';
  import { nip19 } from 'nostr-tools';
  import type { Transaction } from '$lib/wallet/walletManager';
  import { mutedAuthors } from '$lib/mutedAuthors';
  import { profileFor } from '$lib/profileStore';
  import { activityMessage, activityTime, formatActivityAmount } from '$lib/wallet/activity';
  import CustomAvatar from '../CustomAvatar.svelte';
  import CustomName from '../CustomName.svelte';
  import ArrowDownLeftIcon from 'phosphor-svelte/lib/ArrowDownLeft';
  import ArrowUpRightIcon from 'phosphor-svelte/lib/ArrowUpRight';
  import ArrowsLeftRightIcon from 'phosphor-svelte/lib/ArrowsLeftRight';
  import CheckIcon from 'phosphor-svelte/lib/Check';
  import CopyIcon from 'phosphor-svelte/lib/Copy';
  import LinkIcon from 'phosphor-svelte/lib/Link';

  export let tx: Transaction;
  /** `sent`: it went through, but isn't in the wallet's own history yet. */
  export let state: 'pending' | 'sent' | 'done' = 'done';
  export let amountsVisible = true;
  export let expanded = false;
  export let copiedId: string | null = null;

  const dispatch = createEventDispatcher<{ toggle: void; copy: string }>();

  $: incoming = tx.type === 'incoming';
  // Sats that became dollars, or the other way around, in the same wallet.
  $: swap = !!tx.conversionFrom && incoming;
  $: onchain = !!tx.txid || !!tx.isOnchain;
  $: person = tx.pubkey ? profileFor(tx.pubkey) : null;
  $: handle = person && $person?.status === 'found' ? $person.profile.nip05 : undefined;
  // Their zap still counts, but what they wrote isn't shown.
  $: message = tx.pubkey && $mutedAuthors.has(tx.pubkey) ? '' : activityMessage(tx);
  $: title = swap ? `Converted from ${tx.conversionFrom}` : incoming ? 'Received' : 'Sent';
  $: tone = state === 'pending' ? 'waiting' : swap ? 'swap' : incoming ? 'in' : 'out';
  $: amount = `${swap ? '' : incoming ? '+' : '-'}${
    amountsVisible ? formatActivityAmount(tx) : `••• ${tx.asset?.ticker || 'sats'}`
  }`;
</script>

<div class="item" class:expanded class:animate-pulse={state === 'pending'} data-testid="wallet-tx">
  <div class="main">
    {#if tx.pubkey}
      <a class="face" href="/user/{nip19.npubEncode(tx.pubkey)}" aria-label="View profile">
        <CustomAvatar pubkey={tx.pubkey} size={40} interactive={false} />
        <span class="badge {tone}">
          {#if incoming}<ArrowDownLeftIcon size={10} weight="bold" />{:else}<ArrowUpRightIcon size={10} weight="bold" />{/if}
        </span>
      </a>
    {:else}
      <span class="face sign {tone}">
        {#if swap}<ArrowsLeftRightIcon size={20} />{:else if incoming}<ArrowDownLeftIcon size={20} />{:else}<ArrowUpRightIcon size={20} />{/if}
      </span>
    {/if}

    <div class="what">
      <div class="who">
        {#if tx.pubkey}
          <a class="person" href="/user/{nip19.npubEncode(tx.pubkey)}"><CustomName pubkey={tx.pubkey} interactive={false} /></a>
          {#if handle}<span class="handle" title={handle}>{handle}</span>{/if}
        {:else}
          <span class="person">{title}</span>
        {/if}
      </div>
      {#if message}
        <div class="message" class:open={expanded}>{message}</div>
      {:else if tx.pubkey}
        <div class="small">{incoming ? 'Zapped you' : 'You zapped'}</div>
      {/if}
      {#if state === 'pending'}
        <div class="small waiting-text">{incoming ? 'Receiving payment...' : 'Sending payment...'}</div>
      {:else if state === 'sent'}
        <div class="small">Payment sent</div>
      {:else if tx.status === 'failed'}
        <div class="small failed">Failed · {activityTime(tx.timestamp)}</div>
      {:else}
        <div class="small">{activityTime(tx.timestamp)}</div>
      {/if}
    </div>

    <div class="how-much">
      <span class="amount {tone}">{amount}</span>
      {#if tx.fees && amountsVisible}<span class="small">Fee: {tx.fees.toLocaleString()} sats</span>{/if}
    </div>

    {#if state === 'done'}
      <!-- Over the whole card, below the links to the person -->
      <button
        type="button"
        class="opener"
        on:click={() => dispatch('toggle')}
        aria-expanded={expanded}
        aria-label="Payment details"
      ></button>
    {/if}
  </div>

  {#if expanded}
    <dl class="details">
      <div><dt>Status</dt><dd class:failed={tx.status === 'failed'}>{tx.status === 'failed' ? 'Failed' : 'Completed'}</dd></div>
      <div><dt>Type</dt><dd>{onchain ? 'On-chain' : tx.asset?.ticker || 'Lightning'}</dd></div>
      {#if tx.fees && amountsVisible}
        <div><dt>{onchain ? 'Network fee' : 'Fee'}</dt><dd>{tx.fees.toLocaleString()} sats</dd></div>
      {/if}
      <div><dt>Date</dt><dd>{new Date(tx.timestamp * 1000).toLocaleString()}</dd></div>
      {#if tx.txid || !onchain}
        {@const id = tx.txid ?? tx.id}
        {@const what = tx.txid ? 'transaction ID' : 'payment hash'}
        <div class="long">
          <dt>{tx.txid ? 'Transaction ID' : 'Payment hash'}</dt>
          <dd>
            <code>{id}</code>
            <button type="button" class="copy" on:click={() => dispatch('copy', id)} title="Copy {what}" aria-label="Copy {what}">
              {#if copiedId === id}<CheckIcon size={15} />{:else}<CopyIcon size={15} />{/if}
            </button>
          </dd>
        </div>
      {/if}
    </dl>
  {/if}
  {#if tx.txid && (expanded || state !== 'done')}
    <a class="explorer" href="https://mempool.space/tx/{tx.txid}" target="_blank" rel="noopener noreferrer">
      <LinkIcon size={15} />
      View on mempool.space
    </a>
  {/if}
</div>

<style>
  .item {
    padding: 0.75rem;
    border: 1px solid var(--color-input-border);
    border-radius: 0.875rem;
    background-color: color-mix(in srgb, var(--color-text-primary) 3%, transparent);
    transition: background-color 0.15s ease;
  }
  .item:hover,
  .item.expanded {
    background-color: color-mix(in srgb, var(--color-text-primary) 6%, transparent);
  }
  .main {
    position: relative;
    display: flex;
    align-items: flex-start;
    gap: 0.75rem;
  }
  .opener {
    position: absolute;
    inset: -0.75rem;
    border-radius: 0.875rem;
    cursor: pointer;
  }
  .opener:focus-visible,
  .copy:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 1px;
  }
  .face {
    position: relative;
    z-index: 1;
    flex-shrink: 0;
    width: 40px;
    height: 40px;
  }
  .sign {
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    z-index: 0;
  }
  .badge {
    position: absolute;
    right: -3px;
    bottom: -3px;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 18px;
    height: 18px;
    border-radius: 50%;
    border: 2px solid var(--wallet-bg, var(--color-bg-secondary));
  }
  .in {
    --tone: var(--color-success);
  }
  .out,
  .waiting {
    --tone: var(--color-primary);
  }
  .swap {
    --tone: var(--color-text-primary);
  }
  .sign,
  .badge {
    color: var(--tone);
    background-color: color-mix(in srgb, var(--tone) 18%, var(--wallet-bg, var(--color-bg-secondary)));
  }
  .what {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 0.1875rem;
  }
  .who {
    display: flex;
    align-items: baseline;
    gap: 0.375rem;
    min-width: 0;
  }
  .person {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.9375rem;
    font-weight: 600;
    color: var(--color-text-primary);
  }
  a.person {
    position: relative;
    z-index: 1;
    flex-shrink: 0;
  }
  a.person:hover {
    text-decoration: underline;
  }
  .handle {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.75rem;
    color: var(--color-caption);
  }
  .message {
    padding-left: 0.5rem;
    border-left: 2px solid color-mix(in srgb, var(--color-primary) 55%, transparent);
    font-size: 0.875rem;
    line-height: 1.35;
    color: var(--color-text-primary);
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    overflow: hidden;
  }
  .message.open {
    display: block;
    white-space: pre-line;
  }
  .small {
    font-size: 0.75rem;
    color: var(--color-caption);
  }
  .waiting-text {
    color: var(--color-primary);
  }
  .failed {
    color: var(--color-danger);
  }
  .how-much {
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 0.1875rem;
    text-align: right;
  }
  .amount {
    font-size: 0.9375rem;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    color: var(--tone);
  }
  .details {
    position: relative;
    margin: 0.75rem 0 0;
    padding-top: 0.5rem;
    border-top: 1px solid var(--color-input-border);
    font-size: 0.8125rem;
  }
  .details > div {
    display: flex;
    justify-content: space-between;
    gap: 1rem;
    padding: 0.25rem 0;
  }
  .details > .long {
    flex-direction: column;
    gap: 0.25rem;
  }
  dt {
    color: var(--color-caption);
  }
  dd {
    margin: 0;
    color: var(--color-text-primary);
  }
  .long dd {
    display: flex;
    align-items: flex-start;
    gap: 0.5rem;
  }
  code {
    flex: 1;
    font-size: 0.75rem;
    overflow-wrap: anywhere;
  }
  .copy {
    padding: 0.25rem;
    margin: -0.25rem;
    color: var(--color-caption);
    cursor: pointer;
  }
  .copy:hover {
    color: var(--color-text-primary);
  }
  .explorer {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    margin-top: 0.5rem;
    font-size: 0.8125rem;
    font-weight: 500;
    color: var(--color-primary);
  }
</style>
