<script lang="ts">
  /**
   * The top of the wallet, the same for every kind: which one pays, what's in it, and
   * what can be done with it. It stays put while the activity scrolls, and gets smaller
   * then. Pressing the name picks another wallet.
   */
  import { createEventDispatcher } from 'svelte';
  import { displayCurrency } from '$lib/currencyStore';
  import DenominatedBalance from '../DenominatedBalance.svelte';
  import Spinner from '../Spinner.svelte';
  import WalletKindIcon from './WalletKindIcon.svelte';
  import CaretDownIcon from 'phosphor-svelte/lib/CaretDown';
  import EyeIcon from 'phosphor-svelte/lib/Eye';
  import EyeSlashIcon from 'phosphor-svelte/lib/EyeSlash';
  import RefreshIcon from '../icons/RefreshIcon.svelte';
  import GearIcon from 'phosphor-svelte/lib/Gear';
  import XIcon from 'phosphor-svelte/lib/X';
  import ArrowDownLeftIcon from 'phosphor-svelte/lib/ArrowDownLeft';
  import ArrowUpRightIcon from 'phosphor-svelte/lib/ArrowUpRight';

  export let kind: 'spark' | 'nwc' | 'webln' | 'bitcoin-connect';
  export let name: string;

  export let sats: number | null = null;
  /** The wallet didn't say what's in it, so there is nothing to wait for. */
  export let unavailable = false;
  /** It would say, if asked: pressing the balance does. */
  export let askable = false;
  /** A balance held in dollars, already formatted. Shown instead of the sats. */
  export let stable: string | null = null;
  export let note = '';
  export let visible = true;
  export let loading = false;

  export let compact = false;
  /** A payment is under way: leaving its screen would lose track of it. */
  export let locked = false;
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
    switch: void;
    ask: void;
    /** Pressed while small: back to the top. */
    expand: void;
  }>();

  function pressBalance() {
    if (compact) dispatch('expand');
    else if (sats === null && askable) dispatch('ask');
    else if (!stable) displayCurrency.cycleSatsFiat();
  }
</script>

<header class="wallet-header" class:compact>
  <div class="row top">
    {#if compact}
      <button type="button" class="balance" on:click={pressBalance} title="Back to the top">
        <WalletKindIcon {kind} size={20} />
        {#if stable}
          <span class="amount" class:balance-refreshing={loading}>{visible ? stable : '$•••'}</span>
        {:else if sats === null}
          <span class="wallet-name">{name}</span>
        {:else}
          <span class="amount" class:balance-refreshing={loading}>
            <DenominatedBalance {sats} {visible} compact={false} />
          </span>
          {#if $displayCurrency === 'SATS'}<span class="unit">sats</span>{/if}
        {/if}
      </button>
    {:else}
      <button
        type="button"
        class="switch"
        on:click={() => dispatch('switch')}
        disabled={locked}
        aria-label={`${name}, change wallet`}
        title="Change wallet"
      >
        <WalletKindIcon {kind} size={20} />
        <span class="wallet-name">{name}</span>
        <CaretDownIcon size={14} weight="bold" class="flex-shrink-0" />
      </button>
    {/if}

    <div class="tools">
      <button
        type="button"
        class="tool"
        on:click={() => dispatch('settings')}
        disabled={locked}
        title="Wallet settings"
        aria-label={needsAttention ? 'Wallet settings, something to finish' : 'Wallet settings'}
      >
        <GearIcon size={21} />
        {#if needsAttention}<span class="dot"></span>{/if}
      </button>
      <button type="button" class="tool" on:click={() => dispatch('close')} title="Close" aria-label="Close">
        <XIcon size={21} />
      </button>
    </div>
  </div>

  {#if !compact}
    <div class="row sum" class:long={!!stable || (sats ?? 0) >= 1_000_000}>
      <button
        type="button"
        class="balance"
        on:click={pressBalance}
        title={stable ? undefined : sats === null && askable ? 'Show balance' : 'Switch between sats and your currency'}
      >
        {#if stable}
          <span class="amount" class:balance-refreshing={loading}>{visible ? stable : '$•••'}</span>
        {:else if sats === null && loading}
          <Spinner size="1.75rem" label="Loading balance" />
        {:else if sats === null && askable}
          <span class="unknown ask">Show balance</span>
        {:else if sats === null && unavailable}
          <span class="unknown">Balance not available</span>
        {:else if sats === null}
          <Spinner size="1.75rem" label="Loading balance" />
        {:else}
          <span class="amount" class:balance-refreshing={loading}>
            <DenominatedBalance {sats} {visible} compact={false} />
          </span>
          {#if $displayCurrency === 'SATS'}<span class="unit">sats</span>{/if}
        {/if}
      </button>
      {#if sats !== null || stable}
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
            <span class="flex" class:animate-spin={loading}><RefreshIcon size={19} /></span>
          </button>
        </div>
      {:else if !askable}
        <div class="tools">
          <button
            type="button"
            class="tool"
            on:click={() => dispatch('refresh')}
            disabled={loading}
            title="Refresh wallet"
            aria-label="Refresh wallet"
          >
            <span class="flex" class:animate-spin={loading}><RefreshIcon size={19} /></span>
          </button>
        </div>
      {/if}
    </div>
    {#if note}<div class="note">{note}</div>{/if}
  {/if}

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
    /* The top stays the same when it gets smaller, so Close and Settings stay put. */
    padding: 0.875rem 2.25rem 1rem;
    color: var(--color-text-primary);
    background: var(--wallet-bg, var(--color-bg-secondary));
    border-bottom: 1px solid var(--color-input-border);
  }
  /* A glow from the corner, only where the wallet is a floating window (see WalletModal). */
  @media (min-width: 1024px) {
    .wallet-header {
      background:
        radial-gradient(
          95% 130% at 0% 0%,
          color-mix(in srgb, var(--color-primary) 13%, transparent) 0%,
          color-mix(in srgb, var(--color-primary) 3%, transparent) 55%,
          transparent 100%
        ),
        var(--wallet-bg, var(--color-bg-secondary));
    }
  }
  .wallet-header.compact {
    padding-bottom: 0.875rem;
  }
  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    min-width: 0;
  }
  .sum {
    margin-top: 0.5rem;
  }
  .switch {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
    min-height: 2.75rem;
    padding: 0 0.875rem 0 0.75rem;
    border: 1px solid var(--color-input-border);
    border-radius: 999px;
    background-color: color-mix(in srgb, var(--color-text-primary) 4%, transparent);
    cursor: pointer;
  }
  .switch:hover:not(:disabled) {
    background-color: color-mix(in srgb, var(--color-text-primary) 10%, transparent);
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
    .wallet-header,
    .wallet-header.compact {
      padding-inline: 2rem 1.75rem;
    }
  }
  @media (max-width: 400px) {
    .wallet-header,
    .wallet-header.compact {
      padding-inline: 1.5rem 1rem;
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
  .ask {
    font-weight: 600;
    color: var(--color-text-primary);
    text-decoration: underline;
    text-underline-offset: 0.25rem;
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
    width: 2.5rem;
    height: 2.75rem;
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
  .wallet-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.9375rem;
    font-weight: 600;
    color: var(--color-text-primary);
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
