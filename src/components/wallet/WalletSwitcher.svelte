<script lang="ts">
  /** Every connected wallet, and which one pays. */
  import { createEventDispatcher } from 'svelte';
  import type { Wallet } from '$lib/wallet';
  import { getCachedBalance } from '$lib/wallet/walletStore';
  import type { OutsideWallet, Payer } from '$lib/wallet/payer';
  import WalletKindIcon from './WalletKindIcon.svelte';
  import CheckCircleIcon from 'phosphor-svelte/lib/CheckCircle';
  import CircleIcon from 'phosphor-svelte/lib/Circle';

  export let wallets: Wallet[];
  export let payer: Payer | null;
  /** The browser wallet's name, when there is one. */
  export let browser = '';
  /** Sidecar or Coaster: nobody connected it, it was found. */
  export let found = false;
  export let bitcoinConnect = '';
  export let balancesVisible = true;

  const dispatch = createEventDispatcher<{ here: number; outside: OutsideWallet; add: void }>();

  const sats = (n: number | null) => (n === null ? '' : `${n.toLocaleString()} sats`);

  interface Row {
    icon: 'spark' | 'nwc' | OutsideWallet;
    name: string;
    about: string;
    pays: boolean;
    pick: () => void;
  }
  $: rows = [
    ...wallets.map(
      (w): Row => ({
        icon: w.kind === 4 ? 'spark' : 'nwc',
        name: w.kind === 4 ? 'Spark wallet' : w.name,
        about:
          (balancesVisible && sats(getCachedBalance(w.id))) ||
          (w.kind === 4 ? 'Kept in this app' : 'Connected with NWC'),
        pays: w.active,
        pick: () => dispatch('here', w.id)
      })
    ),
    ...(browser
      ? [
          {
            icon: 'webln',
            name: browser,
            about: found ? 'Found in your browser' : 'In your browser',
            pays: payer === 'webln',
            pick: () => dispatch('outside', 'webln')
          } satisfies Row
        ]
      : []),
    ...(bitcoinConnect
      ? [
          {
            icon: 'bitcoin-connect',
            name: bitcoinConnect,
            about: 'Opens a payment window',
            pays: payer === 'bitcoin-connect',
            pick: () => dispatch('outside', 'bitcoin-connect')
          } satisfies Row
        ]
      : [])
  ];
</script>

<ul>
  {#each rows as row}
    <li>
      <button type="button" class="pick" class:pays={row.pays} aria-pressed={row.pays} on:click={row.pick}>
        <WalletKindIcon kind={row.icon} size={26} />
        <span class="words">
          <span class="name">{row.name}</span>
          <span class="about">{row.about}</span>
        </span>
        {#if row.pays}
          <CheckCircleIcon size={24} weight="fill" class="text-primary flex-shrink-0" />
        {:else}
          <CircleIcon size={24} class="text-caption flex-shrink-0" />
        {/if}
      </button>
    </li>
  {/each}
</ul>
<button type="button" class="wallet-big-btn" on:click={() => dispatch('add')}>Add a wallet</button>
<p class="wallet-hint">All of them stay connected. Zaps come from the one you pick.</p>

<style>
  ul {
    display: grid;
    gap: 0.5rem;
    margin-bottom: 0.875rem;
  }
  .pick {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    width: 100%;
    min-height: 4rem;
    padding: 0.75rem 0.875rem;
    border: 1px solid var(--color-input-border);
    border-radius: 0.875rem;
    text-align: left;
    cursor: pointer;
  }
  .pick:hover {
    background-color: color-mix(in srgb, var(--color-text-primary) 6%, transparent);
  }
  .pick.pays {
    border-color: var(--color-primary);
    background-color: color-mix(in srgb, var(--color-primary) 7%, transparent);
  }
  .pick:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 1px;
  }
  .words {
    flex: 1;
    min-width: 0;
  }
  .name,
  .about {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .name {
    font-weight: 600;
    color: var(--color-text-primary);
  }
  .about {
    font-size: 0.8125rem;
    color: var(--color-caption);
  }
  .wallet-hint {
    margin-top: 0.875rem;
  }
</style>
