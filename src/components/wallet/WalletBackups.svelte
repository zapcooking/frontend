<script lang="ts">
  /** Each wallet's backups: what there is, and how to make, check or delete one. */
  import { createEventDispatcher } from 'svelte';
  import type { Wallet } from '$lib/wallet';
  import { savedBackups, type SavedBackups } from '$lib/wallet/walletBackupSearch';
  import { isOurNwcBackupOf } from '$lib/wallet/nwcBackup';
  import WalletKindIcon from './WalletKindIcon.svelte';
  import CheckCircleIcon from 'phosphor-svelte/lib/CheckCircle';

  export let wallets: Wallet[];
  export let pubkey: string;
  /** The signer can encrypt a backup that will open again later. */
  export let canSave: boolean;
  export let busy = false;
  /** Goes up when a backup was made or deleted, to look again. */
  export let changes = 0;

  const dispatch = createEventDispatcher<{
    reveal: Wallet;
    save: Wallet;
    /** `certain`: the backup is known to be of this wallet. */
    remove: { wallet: Wallet; certain: boolean };
    check: Wallet;
    download: Wallet;
    help: void;
  }>();

  let saved: SavedBackups | null = null;
  let looking = 0;
  /** By wallet id: is the one NWC backup of this wallet? Null when only the signer could tell. */
  let isOf: Record<number, boolean | null> = {};
  $: void look(pubkey, wallets, changes);
  async function look(of: string, among: Wallet[], _changes: number) {
    const mine = ++looking;
    saved = null;
    const found = (await savedBackups(of).catch(() => null)) ?? { complete: false, spark: {} };
    const whose: typeof isOf = {};
    if (found.nwc)
      for (const w of among)
        if (w.kind === 3) whose[w.id] = await isOurNwcBackupOf(of, w.data).catch(() => null);
    if (mine !== looking) return;
    isOf = whose;
    saved = found;
  }

  const day = (at: number) => new Date(at * 1000).toLocaleDateString();
  /** Entries from before a Spark wallet was saved with its id. */
  const unnamed = (w: Wallet) => w.kind === 4 && !/^[0-9a-f]{16}$/.test(w.data);
  const madeAt = (wallet: Wallet, from: SavedBackups | null) =>
    wallet.kind === 3 ? from?.nwc : from?.spark[wallet.data];
</script>

<p class="wallet-hint">Backups are encrypted with your Nostr key and stored on relays.</p>

{#each wallets as wallet (wallet.id)}
  {@const nwc = wallet.kind === 3}
  {@const at = madeAt(wallet, saved)}
  {@const certain = !!at && (!nwc || isOf[wallet.id] === true)}
  <section class="wallet-section" data-testid="wallet-backups">
    <div class="who">
      <WalletKindIcon kind={nwc ? 'nwc' : 'spark'} size={20} />
      <h3>{wallet.name}</h3>
    </div>

    <p class="state" class:good={certain} role="status">
      {#if at && certain}
        <CheckCircleIcon size={16} weight="fill" class="flex-shrink-0" />
        Backed up to Nostr on {day(at)}
      {:else if at && isOf[wallet.id] === false}
        Not backed up. The NWC backup from {day(at)} is of another wallet, and backing this one up replaces it.
      {:else if at}
        There is an NWC backup from {day(at)}, but it may be of another wallet.
      {:else if !saved}
        Looking for a backup...
      {:else if !nwc && saved.olderSpark}
        An older backup, from {day(saved.olderSpark)}, may be of this wallet
      {:else if unnamed(wallet)}
        Can't tell if this wallet is backed up
      {:else if saved.complete}
        Not backed up to Nostr
      {:else}
        No backup found yet, but some relays didn't answer
      {/if}
    </p>

    <div class="buttons">
      <button type="button" class="wallet-btn wide" on:click={() => dispatch('reveal', wallet)}>
        {nwc ? 'View connection string' : 'View recovery phrase'}
      </button>
      {#if canSave}
        <button type="button" class="wallet-btn" disabled={busy} on:click={() => dispatch('save', wallet)}>
          {busy ? 'Backing up...' : 'Back up to Nostr'}
        </button>
      {/if}
      <button
        type="button"
        class="wallet-btn danger"
        disabled={busy || !saved || (saved.complete && !at && !unnamed(wallet))}
        on:click={() => dispatch('remove', { wallet, certain })}
      >
        Delete backup
      </button>
      <button type="button" class="wallet-btn" on:click={() => dispatch('check', wallet)}>Check relays</button>
      {#if nwc}
        <button type="button" class="wallet-btn" on:click={() => dispatch('download', wallet)}>Download</button>
      {:else}
        <button type="button" class="wallet-btn" on:click={() => dispatch('help')}>Recovery help</button>
      {/if}
    </div>

    {#if !canSave}
      <p class="wallet-hint">
        Backing up to Nostr isn't available with your signer. Keep the {nwc
          ? 'connection string'
          : 'recovery phrase'} somewhere safe instead.
      </p>
    {:else if nwc}
      <p class="wallet-hint">Kept apart from backups made by other apps, so it never replaces theirs.</p>
    {/if}
  </section>
{/each}

<style>
  .who {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
  }
  h3 {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 600;
    color: var(--color-text-primary);
  }
  .state {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    margin: 0.375rem 0 0.75rem;
    font-size: 0.8125rem;
    color: var(--color-caption);
  }
  .state.good {
    color: var(--color-success);
  }
  .buttons {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0.5rem;
    margin-bottom: 0.625rem;
  }
  .wide {
    grid-column: 1 / -1;
  }
</style>
