<script lang="ts">
  /**
   * The top of the wallet, the same for every kind: what's in it, which one it is, and
   * what can be done with it. It stays put while the activity scrolls, and gets smaller
   * then: only the balance and its buttons are left. Pressing the name picks another wallet.
   */
  import { createEventDispatcher, onDestroy, tick } from 'svelte';
  import { displayCurrency, SUPPORTED_CURRENCIES, type CurrencyCode } from '$lib/currencyStore';
  import DenominatedBalance from '../DenominatedBalance.svelte';
  import Spinner from '../Spinner.svelte';
  import WalletKindIcon from './WalletKindIcon.svelte';
  import CaretDownIcon from 'phosphor-svelte/lib/CaretDown';
  import EyeIcon from 'phosphor-svelte/lib/Eye';
  import EyeSlashIcon from 'phosphor-svelte/lib/EyeSlash';
  import RefreshIcon from '../icons/RefreshIcon.svelte';
  import GearIcon from 'phosphor-svelte/lib/Gear';
  import XIcon from 'phosphor-svelte/lib/X';
  import CopyIcon from 'phosphor-svelte/lib/Copy';
  import CheckIcon from 'phosphor-svelte/lib/Check';
  import ArrowDownLeftIcon from 'phosphor-svelte/lib/ArrowDownLeft';
  import ArrowUpRightIcon from 'phosphor-svelte/lib/ArrowUpRight';

  export let kind: 'spark' | 'nwc' | 'webln' | 'bitcoin-connect';
  export let name: string;
  /** This wallet's own Lightning address, where it has one. */
  export let address: string | null = null;
  /** The address is the one in their profile, which may belong to another wallet. */
  export let fromProfile = false;

  export let sats: number | null = null;
  /** The wallet didn't say what's in it, so there is nothing to wait for. */
  export let unavailable = false;
  /** It would say, if asked: pressing the balance does. */
  export let askable = false;
  /** A balance held in dollars, already formatted, and its currency. Shown instead of the sats. */
  export let stable: string | null = null;
  export let stableUnit = '';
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
    copyAddress: string;
    /** Pressed while small: back to the top. */
    expand: void;
  }>();

  function pressBalance() {
    if (compact) dispatch('expand');
    else if (sats === null && askable) dispatch('ask');
    else if (!stable) displayCurrency.cycleSatsFiat();
  }

  const codeOf = (value: string) => value as CurrencyCode;
  const sayAmount = (n: number) => `${n.toLocaleString()} sats`;
  /** Under the balance: its unit, or the sats behind an amount in their currency. */
  $: under = stable
    ? [stableUnit, note].filter(Boolean).join(' · ')
    : sats === null
      ? ''
      : $displayCurrency === 'SATS'
        ? 'sats'
        : visible
          ? sayAmount(sats)
          : '••• sats';
  /** Dollars held as such are always shown in dollars. */
  $: pickCurrency = sats !== null && !stable;

  let copied = false;
  let uncopy: ReturnType<typeof setTimeout>;
  /** The address was copied: the button says so for a moment. */
  export function showCopied() {
    copied = true;
    clearTimeout(uncopy);
    uncopy = setTimeout(() => (copied = false), 2000);
  }
  onDestroy(() => clearTimeout(uncopy));

  /** Keeps the balance on one line beside the buttons: a long one gets smaller type. */
  function fit(node: HTMLElement, _size: boolean) {
    const measure = () => {
      node.style.removeProperty('--fit');
      const room = node.clientWidth;
      let scale = 1;
      // The gaps don't shrink with the type, so once is not always enough.
      for (let i = 0; i < 5 && room && node.scrollWidth > room; i++) {
        scale *= room / node.scrollWidth;
        node.style.setProperty('--fit', String(scale));
      }
    };
    const text = new MutationObserver(measure);
    text.observe(node, { childList: true, characterData: true, subtree: true });
    const room = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    if (node.parentElement) room?.observe(node.parentElement);
    void document.fonts?.ready.then(measure);
    measure();
    return {
      update: () => void tick().then(measure),
      destroy() {
        text.disconnect();
        room?.disconnect();
      }
    };
  }
</script>

<header class="wallet-header" class:compact>
  <div class="row">
    <button
      type="button"
      class="balance"
      use:fit={compact}
      on:click={pressBalance}
      title={compact
        ? 'Back to the top'
        : stable
          ? undefined
          : sats === null && askable
            ? 'Show balance'
            : 'Switch between sats and your currency'}
    >
      {#if compact}<WalletKindIcon {kind} size={20} />{/if}
      {#if stable}
        <span class="sum">
          <span class="amount" class:balance-refreshing={loading}>{visible ? stable : '$•••'}</span>
          {#if compact}<span class="unit">{stableUnit}</span>{/if}
        </span>
      {:else if sats !== null}
        <span class="sum">
          <span class="amount" class:balance-refreshing={loading}>
            <DenominatedBalance {sats} {visible} compact={false} />
          </span>
          {#if compact && $displayCurrency === 'SATS'}<span class="unit">sats</span>{/if}
        </span>
      {:else if compact}
        <span class="wallet-name">{name}</span>
      {:else if askable && !loading}
        <span class="unknown ask">Show balance</span>
      {:else if unavailable && !loading}
        <span class="unknown">Balance not available</span>
      {:else}
        <Spinner size="1.75rem" label="Loading balance" />
      {/if}
    </button>

    <div class="tools">
      {#if sats !== null || stable}
        <button
          type="button"
          class="tool"
          on:click={() => dispatch('toggleVisible')}
          title={visible ? 'Hide balance' : 'Show balance'}
          aria-label={visible ? 'Hide balance' : 'Show balance'}
        >
          {#if visible}<EyeIcon size={21} />{:else}<EyeSlashIcon size={21} />{/if}
        </button>
      {/if}
      {#if sats !== null || stable || !askable}
        <button
          type="button"
          class="tool"
          on:click={() => dispatch('refresh')}
          disabled={loading}
          title="Refresh wallet"
          aria-label="Refresh wallet"
        >
          <span class="flex" class:animate-spin={loading}><RefreshIcon size={20} /></span>
        </button>
      {/if}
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
    {#if under || pickCurrency}
      <div class="row under">
        <span class="unit">{under}</span>
        {#if pickCurrency}
          <label class="currency">
            <span aria-hidden="true">{$displayCurrency === 'SATS' ? 'Sats' : $displayCurrency}</span>
            <CaretDownIcon size={12} weight="bold" />
            <select
              aria-label="Show balance in"
              value={$displayCurrency}
              on:change={(e) => displayCurrency.setCurrency(codeOf(e.currentTarget.value))}
            >
              {#each SUPPORTED_CURRENCIES as { code, name: currencyName }}
                <option value={code}>{currencyName} ({code})</option>
              {/each}
            </select>
          </label>
        {/if}
      </div>
    {/if}
    {#if note && !stable}<div class="note">{note}</div>{/if}
    <!-- Which wallet this is: its icon, with the name over the address. -->
    <div class="which">
      <button
        type="button"
        class="switch"
        on:click={() => dispatch('switch')}
        disabled={locked}
        aria-label={`${name}, change wallet`}
        title="Change wallet"
      >
        <span class="icon"><WalletKindIcon {kind} size={22} /></span>
        <span class="wallet-name">{name}</span>
        <CaretDownIcon size={12} weight="bold" class="flex-shrink-0" />
      </button>
      {#if address}
        <button
          type="button"
          class="address"
          on:click={() => address && dispatch('copyAddress', address)}
          aria-label={copied ? 'Lightning address copied' : `Copy Lightning address ${address}${fromProfile ? ', from your profile' : ''}`}
          title={fromProfile ? `From your profile: ${address}` : address}
        >
          <span class="address-line">
            <span class="address-text">{address}</span>
            {#if copied}<CheckIcon size={15} class="flex-shrink-0" />{:else}<CopyIcon size={15} class="flex-shrink-0" />{/if}
          </span>
          {#if fromProfile}<span class="address-from">From your profile</span>{/if}
        </button>
      {/if}
    </div>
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
  .under {
    min-height: 2rem;
  }
  .under .unit {
    min-width: 0;
  }
  .currency {
    position: relative;
    display: flex;
    align-items: center;
    gap: 0.375rem;
    flex-shrink: 0;
    height: 2rem;
    padding: 0 0.75rem;
    border: 1px solid var(--color-input-border);
    border-radius: 999px;
    background-color: color-mix(in srgb, var(--color-text-primary) 4%, transparent);
    font-size: 0.8125rem;
    font-weight: 600;
    color: var(--color-text-primary);
  }
  .currency:hover {
    background-color: color-mix(in srgb, var(--color-text-primary) 10%, transparent);
  }
  .currency:focus-within {
    outline: 2px solid var(--color-primary);
    outline-offset: 1px;
  }
  /* The phone's own list, over the whole pill and a little more. At 16px iPhones don't zoom in. */
  .currency select {
    position: absolute;
    inset: -0.125rem 0 -0.5rem;
    width: 100%;
    opacity: 0;
    font-size: 1rem;
    cursor: pointer;
  }
  .currency option {
    color: var(--color-text-primary);
    background-color: var(--color-bg-secondary);
  }
  .which {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    justify-content: center;
    min-height: 2.75rem;
    margin-top: 0.75rem;
    padding-left: 3.375rem;
  }
  /* The icon is part of it, so it can be pressed too. */
  .switch {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    max-width: 100%;
    min-height: 1.5rem;
    cursor: pointer;
  }
  .switch:disabled {
    cursor: not-allowed;
  }
  .icon {
    position: absolute;
    left: 0;
    top: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 2.75rem;
    height: 2.75rem;
    border-radius: 50%;
    background-color: color-mix(in srgb, var(--color-primary) 18%, transparent);
  }
  .switch:hover:not(:disabled) .icon {
    background-color: color-mix(in srgb, var(--color-primary) 28%, transparent);
  }
  .address {
    position: relative;
    display: flex;
    flex-direction: column;
    max-width: 100%;
    font-size: 0.8125rem;
    line-height: 1.4;
    text-align: left;
    color: var(--color-caption);
    cursor: pointer;
  }
  /* Easier to press than it is tall. */
  .address::after {
    content: '';
    position: absolute;
    inset: 0 -0.5rem -0.625rem;
  }
  .address:hover {
    color: var(--color-text-primary);
  }
  .address-line {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    min-width: 0;
  }
  .address-from {
    font-size: 0.75rem;
    white-space: nowrap;
  }
  .address-text {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .balance {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    min-width: 0;
    min-height: 2.75rem;
    cursor: pointer;
  }
  .amount {
    font-size: calc(2.125rem * var(--fit, 1));
    line-height: 1.1;
    font-weight: 700;
    letter-spacing: -0.02em;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .compact .amount {
    font-size: calc(1.5rem * var(--fit, 1));
  }
  @media (max-width: 480px) {
    /* Close keeps its width, so it stays where it is on every screen (WalletBar). */
    .tool:not(:last-child) {
      width: 2.25rem;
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
  .sum {
    display: flex;
    align-items: baseline;
    gap: 0.375rem;
  }
  .unit {
    font-size: calc(0.875rem * var(--fit, 1));
    font-weight: 600;
    color: var(--color-caption);
  }
  .unknown {
    white-space: nowrap;
    font-size: calc(1.125rem * var(--fit, 1));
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
    margin: 0 -0.5rem 0 auto;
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
    margin-top: 0.25rem;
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
