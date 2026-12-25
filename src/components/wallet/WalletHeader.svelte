<script lang="ts">
  /**
   * The top of the wallet, the same for every kind: what's in it, which one it is,
   * and what can be done with it. It stays put while the activity scrolls, and gets
   * smaller then. Everything else about the wallet is behind the gear.
   */
  import { createEventDispatcher } from 'svelte';
  import { displayCurrency } from '$lib/currencyStore';
  import DenominatedBalance from '../DenominatedBalance.svelte';
  import WalletKindIcon from './WalletKindIcon.svelte';
  import LightningIcon from 'phosphor-svelte/lib/Lightning';
  import EyeIcon from 'phosphor-svelte/lib/Eye';
  import EyeSlashIcon from 'phosphor-svelte/lib/EyeSlash';
  import ArrowClockwiseIcon from 'phosphor-svelte/lib/ArrowClockwise';
  import GearIcon from 'phosphor-svelte/lib/Gear';
  import XIcon from 'phosphor-svelte/lib/X';
  import CopyIcon from 'phosphor-svelte/lib/Copy';
  import ArrowDownLeftIcon from 'phosphor-svelte/lib/ArrowDownLeft';
  import ArrowUpRightIcon from 'phosphor-svelte/lib/ArrowUpRight';

  export let kind: 'spark' | 'nwc' | 'webln' | 'bitcoin-connect';
  /** The kind in words, then this wallet's own name, if it has one. */
  export let label: string;
  export let name = '';
  export let address: string | null = null;

  export let sats: number | null = null;
  /** The wallet didn't say what's in it, so there is nothing to wait for. */
  export let unavailable = false;
  /** A balance held in dollars, already formatted. Shown instead of the sats. */
  export let stable: string | null = null;
  export let note = '';
  export let visible = true;
  export let loading = false;

  export let compact = false;
  export let inSettings = false;
  /** Something is under way that leaving its screen would lose track of. */
  export let settingsLocked = false;
  export let needsAttention = false;
  /** Send and Receive are offered. */
  export let actions = false;

  const dispatch = createEventDispatcher<{
    toggleVisible: void;
    refresh: void;
    settings: void;
    close: void;
    send: void;
    receive: void;
    copyAddress: void;
    /** Pressed while small: back to the top. */
    expand: void;
  }>();

  function pressBalance() {
    if (compact) dispatch('expand');
    else if (!stable) displayCurrency.cycleSatsFiat();
  }
</script>

<header class="wallet-header" class:compact>
  <div class="row top" class:long={!!stable || (sats ?? 0) >= 100_000}>
    <button
      type="button"
      class="balance"
      on:click={pressBalance}
      title={compact ? 'Back to the top' : stable ? undefined : 'Switch between sats and your currency'}
    >
      <LightningIcon size={compact ? 20 : 28} weight="fill" class="text-amber-500 flex-shrink-0" />
      {#if stable}
        <span class="amount" class:balance-refreshing={loading}>{visible ? stable : '$•••'}</span>
      {:else if sats === null && unavailable}
        <span class="unknown">Balance not available</span>
      {:else if sats === null}
        <span class="waiting" aria-label="Loading balance"></span>
      {:else}
        <span class="amount" class:balance-refreshing={loading}>
          <DenominatedBalance {sats} {visible} compact={false} />
        </span>
        {#if $displayCurrency === 'SATS'}<span class="unit">sats</span>{/if}
      {/if}
    </button>

    <div class="tools">
      <button
        type="button"
        class="tool"
        on:click={() => dispatch('toggleVisible')}
        title={visible ? 'Hide balance' : 'Show balance'}
        aria-label={visible ? 'Hide balance' : 'Show balance'}
      >
        {#if visible}<EyeIcon size={19} />{:else}<EyeSlashIcon size={19} />{/if}
      </button>
      <button
        type="button"
        class="tool"
        on:click={() => dispatch('refresh')}
        disabled={loading}
        title="Refresh wallet"
        aria-label="Refresh wallet"
      >
        <span class="flex" class:animate-spin={loading}><ArrowClockwiseIcon size={19} /></span>
      </button>
      <button
        type="button"
        class="tool"
        class:on={inSettings}
        on:click={() => dispatch('settings')}
        disabled={settingsLocked}
        aria-pressed={inSettings}
        title={inSettings ? 'Back to activity' : 'Wallet settings'}
        aria-label={needsAttention && !inSettings ? 'Wallet settings, something to finish' : 'Wallet settings'}
      >
        <GearIcon size={19} weight={inSettings ? 'fill' : 'regular'} />
        {#if needsAttention && !inSettings}<span class="dot"></span>{/if}
      </button>
      <button type="button" class="tool" on:click={() => dispatch('close')} title="Close" aria-label="Close">
        <XIcon size={19} />
      </button>
    </div>
  </div>

  {#if note && !compact}<div class="note">{note}</div>{/if}

  <div class="row who">
    <span class="wallet-name" title={name ? `${label} · ${name}` : label}>
      <WalletKindIcon {kind} size={16} />
      <span class="label">{label}</span>
      {#if name}<span class="own-name">· {name}</span>{/if}
    </span>
    {#if address}
      <button
        type="button"
        class="address"
        on:click={() => dispatch('copyAddress')}
        title={`Copy ${address}`}
        aria-label={`Copy lightning address ${address}`}
      >
        <span class="address-text">{address}</span>
        <CopyIcon size={14} class="flex-shrink-0" />
      </button>
    {/if}
  </div>

  {#if actions && !compact}
    <div class="actions">
      <button type="button" class="action receive" on:click={() => dispatch('receive')}>
        <ArrowDownLeftIcon size={18} weight="bold" />
        Receive
      </button>
      <button type="button" class="action bg-action hover:bg-action-hover text-on-action" on:click={() => dispatch('send')}>
        <ArrowUpRightIcon size={18} weight="bold" />
        Send
      </button>
    </div>
  {/if}
</header>

<style>
  .wallet-header {
    flex-shrink: 0;
    position: relative;
    z-index: 10;
    /* Out over the panel's own side padding, to the edges of the window. */
    margin-inline: -1rem;
    padding: 1.125rem 2.25rem 1rem;
    color: var(--color-text-primary);
    background:
      radial-gradient(
        95% 130% at 0% 0%,
        color-mix(in srgb, var(--color-primary) 13%, transparent) 0%,
        color-mix(in srgb, var(--color-primary) 3%, transparent) 55%,
        transparent 100%
      ),
      var(--wallet-bg, var(--color-bg-secondary));
    border-bottom: 1px solid var(--color-input-border);
  }
  .wallet-header.compact {
    padding: 0.625rem 2.25rem;
  }
  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    min-width: 0;
  }
  /* A balance too long to sit beside the buttons goes below them. */
  .top {
    flex-wrap: wrap-reverse;
  }
  .tools {
    margin-left: auto;
  }
  .balance {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    min-width: 0;
    min-height: 2.75rem;
    margin-left: -0.25rem;
    cursor: pointer;
  }
  .compact .balance {
    min-height: 2rem;
  }
  .amount {
    font-size: 2.125rem;
    line-height: 1.1;
    font-weight: 700;
    letter-spacing: -0.02em;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .compact .amount {
    font-size: 1.5rem;
  }
  @media (max-width: 480px) {
    .long .amount {
      font-size: 1.5rem;
    }
    .long .unit {
      margin-bottom: 0.25rem;
    }
  }
  .unit {
    align-self: flex-end;
    margin-bottom: 0.5rem;
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--color-caption);
  }
  .compact .unit {
    margin-bottom: 0.25rem;
  }
  .unknown {
    font-size: 1.125rem;
    color: var(--color-caption);
  }
  .waiting {
    width: 8rem;
    height: 2rem;
    border-radius: 0.5rem;
    background: var(--color-input-bg);
    animation: wait 1.6s ease-in-out infinite;
  }
  @keyframes wait {
    50% {
      opacity: 0.5;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .waiting {
      animation: none;
    }
  }
  .tools {
    display: flex;
    flex-shrink: 0;
    margin-right: -0.5rem;
  }
  .tool {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 2.25rem;
    height: 2.25rem;
    border-radius: 0.625rem;
    color: var(--color-caption);
    cursor: pointer;
    transition:
      background-color 0.15s ease,
      color 0.15s ease;
  }
  .tool:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .tool:hover:not(:disabled) {
    color: var(--color-text-primary);
    background-color: color-mix(in srgb, var(--color-text-primary) 9%, transparent);
  }
  .tool.on {
    color: var(--color-primary);
    background-color: color-mix(in srgb, var(--color-primary) 14%, transparent);
  }
  .dot {
    position: absolute;
    top: 0.3rem;
    right: 0.3rem;
    width: 0.5rem;
    height: 0.5rem;
    border-radius: 50%;
    background: var(--color-primary);
    box-shadow: 0 0 0 2px var(--wallet-bg, var(--color-bg-secondary));
  }
  .note {
    margin: -0.125rem 0 0.25rem;
    font-size: 0.8125rem;
    color: var(--color-caption);
  }
  .who {
    margin-top: 0.25rem;
    font-size: 0.8125rem;
  }
  .wallet-name {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    min-width: 0;
    flex: 0 1 auto;
    color: var(--color-caption);
    white-space: nowrap;
  }
  .label {
    font-weight: 600;
    color: var(--color-text-primary);
  }
  .own-name,
  .address-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .address {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    min-width: 0;
    flex: 0 1 auto;
    padding: 0.25rem 0.5rem;
    margin-right: -0.5rem;
    border-radius: 999px;
    color: var(--color-caption);
    cursor: pointer;
  }
  .address:hover {
    color: var(--color-text-primary);
    background-color: color-mix(in srgb, var(--color-text-primary) 9%, transparent);
  }
  .actions {
    display: flex;
    gap: 0.625rem;
    margin-top: 0.875rem;
  }
  .action {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    min-height: 2.75rem;
    border-radius: 0.75rem;
    font-size: 0.9375rem;
    font-weight: 600;
    cursor: pointer;
    transition: background-color 0.15s ease;
  }
  .receive {
    color: var(--color-success);
    background-color: color-mix(in srgb, var(--color-success) 9%, transparent);
    border: 1px solid color-mix(in srgb, var(--color-success) 45%, transparent);
  }
  .receive:hover {
    background-color: color-mix(in srgb, var(--color-success) 16%, transparent);
  }
  button:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 1px;
  }
</style>
