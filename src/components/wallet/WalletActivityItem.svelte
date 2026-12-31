<script lang="ts">
  /** One payment in the wallet's activity: who and why, when, and how much. */
  import { createEventDispatcher } from 'svelte';
  import { nip19 } from 'nostr-tools';
  import type { Transaction } from '$lib/wallet/walletManager';
  import { mutedAuthors } from '$lib/mutedAuthors';
  import {
    activityMessage,
    activityStatus,
    activityTime,
    conversionNote,
    formatActivityAmount,
    formatAsset,
    swapTitle
  } from '$lib/wallet/activity';
  import CustomAvatar from '../CustomAvatar.svelte';
  import CustomName from '../CustomName.svelte';
  import WalletMessage from './WalletMessage.svelte';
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
  // Sats that became dollars, or the other way around, with nobody else in it.
  $: swap = tx.conversion?.own ? tx.conversion : null;
  $: note = conversionNote(tx, amountsVisible);
  $: standing = activityStatus(tx);
  $: onchain = !!tx.txid || !!tx.isOnchain;
  // It comes from an invoice's description, which can say anything.
  $: pubkey = /^[0-9a-f]{64}$/.test(tx.pubkey ?? '') ? tx.pubkey : undefined;
  // Their zap still counts, but what they wrote isn't shown.
  $: message = pubkey && $mutedAuthors.has(pubkey) ? '' : activityMessage({ ...tx, pubkey });
  // Named in the payment isn't enough: anyone can write that.
  $: from = tx.signed && tx.signed.said.trim() === message ? tx.signed.by : null;
  $: title = tx.zap?.anonymous ? 'Anonymous' : swap ? swapTitle(swap) : incoming ? 'Received' : 'Sent';
  $: tone = state === 'pending' ? 'waiting' : swap ? 'swap' : incoming ? 'in' : 'out';
  $: amount = `${swap ? '' : incoming ? '+' : '-'}${
    amountsVisible ? formatActivityAmount(tx) : `••• ${tx.asset?.ticker || 'sats'}`
  }`;
</script>

<div class="item" class:expanded class:animate-pulse={state === 'pending' && !tx.unsettled} data-testid="wallet-tx">
  <div class="main">
    {#if pubkey}
      <a class="face" href="/user/{nip19.npubEncode(pubkey)}" aria-label="View profile">
        <CustomAvatar {pubkey} size={40} interactive={false} />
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
        {#if pubkey}
          <a class="person" href="/user/{nip19.npubEncode(pubkey)}"><CustomName {pubkey} interactive={false} /></a>
        {:else}
          <span class="person">{title}</span>
        {/if}
        <span class="amount {tone}">{amount}</span>
      </div>
      {#if message}
        <WalletMessage {message} open={expanded} {from} />
      {:else if pubkey || tx.zap}
        <div class="small">{incoming ? 'Zapped you' : 'You zapped'}</div>
      {/if}
      {#if note}<div class="small">{note}</div>{/if}
      {#if state === 'pending'}
        <div class="small waiting-text">
          {#if tx.unsettled}
            Still pending
          {:else}
            {standing?.waiting ? standing.text : incoming ? 'Receiving payment...' : 'Sending payment...'}
          {/if}
        </div>
      {:else if state === 'sent'}
        <div class="small">Payment sent</div>
      {:else if standing}
        <div class="small" class:failed={standing.bad} class:waiting-text={standing.waiting}>
          {standing.text.replace(/\.+$/, '')} · {activityTime(tx.timestamp)}
        </div>
      {:else}
        <div class="small">
          {activityTime(tx.timestamp)}{#if tx.fees && amountsVisible}{' · '}Fee: {tx.fees.toLocaleString()} sats{/if}
        </div>
      {/if}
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
      <div>
        <dt>Status</dt>
        <dd class:failed={standing?.bad}>{standing ? standing.text.replace(/\.+$/, '') : 'Completed'}</dd>
      </div>
      <div>
        <dt>Type</dt>
        <dd>
          {tx.zap
            ? 'Zap'
            : swap
              ? 'Swap'
              : onchain
                ? 'On-chain'
                : tx.via === 'spark'
                  ? 'Spark'
                  : tx.via === 'lightning'
                    ? 'Lightning'
                    : tx.asset?.ticker || 'Lightning'}
        </dd>
      </div>
      {#if amountsVisible && tx.conversion?.fees.length}
        <div><dt>Conversion fee</dt><dd>{tx.conversion.fees.map(formatAsset).join(' + ')}</dd></div>
      {/if}
      {#if tx.fees && amountsVisible}
        <div><dt>{onchain ? 'Network fee' : 'Fee'}</dt><dd>{tx.fees.toLocaleString()} sats</dd></div>
      {/if}
      <div><dt>Date</dt><dd>{new Date(tx.timestamp * 1000).toLocaleString()}</dd></div>
      {#if !tx.zap && (tx.txid || !onchain)}
        {@const id = tx.txid ?? tx.paymentHash ?? tx.id}
        {@const what = tx.txid ? 'transaction ID' : tx.via && !tx.paymentHash ? 'payment ID' : 'payment hash'}
        <div class="long">
          <dt>{what[0].toUpperCase() + what.slice(1)}</dt>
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
  {#if tx.zap?.post && expanded}
    <a class="explorer" href={tx.zap.post}>
      <LinkIcon size={15} />
      View post
    </a>
  {/if}
  {#if tx.txid && (expanded || state !== 'done')}
    <a class="explorer" href="https://mempool.space/tx/{tx.txid}" target="_blank" rel="noopener noreferrer">
      <LinkIcon size={15} />
      View on mempool.space
    </a>
  {/if}
</div>

<style>
  /* A row of a list. Its color reaches past the text on both sides, and so does what can be pressed. */
  .item {
    position: relative;
    margin-inline: -0.75rem;
    padding: 0.875rem 0.75rem;
    border-radius: 0.75rem;
    transition: background-color 0.15s ease;
  }
  .item:not(:last-child)::after {
    content: '';
    position: absolute;
    inset: auto 0.75rem 0 4rem;
    border-bottom: 1px solid var(--color-input-border);
  }
  .item:hover,
  .item.expanded {
    background-color: color-mix(in srgb, var(--color-text-primary) 5%, transparent);
  }
  .main {
    position: relative;
    display: flex;
    align-items: flex-start;
    gap: 0.75rem;
  }
  .opener {
    position: absolute;
    inset: -0.875rem -0.75rem;
    border-radius: 0.75rem;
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
    justify-content: space-between;
    gap: 0.75rem;
    min-width: 0;
  }
  .person {
    min-width: 0;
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
  }
  a.person:hover {
    text-decoration: underline;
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
  .amount {
    flex-shrink: 0;
    font-size: 0.9375rem;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    color: var(--tone);
  }
  .details {
    position: relative;
    margin: 0.5rem 0 0 3.25rem;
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
    margin: 0.5rem 0 0 3.25rem;
    font-size: 0.8125rem;
    font-weight: 500;
    color: var(--color-primary);
  }
</style>
