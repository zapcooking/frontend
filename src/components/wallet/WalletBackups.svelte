<script lang="ts">
  /** One wallet's backup: whether there is one, how to make it, and the phrase to write down. */
  import { createEventDispatcher } from 'svelte';
  import type { Wallet } from '$lib/wallet';
  import Spinner from '../Spinner.svelte';
  import { savedBackups, type SavedBackups } from '$lib/wallet/walletBackupSearch';
  import { backupDay } from '$lib/wallet/backupDay';
  import { isOurNwcBackupOf } from '$lib/wallet/nwcBackup';
  import CheckCircleIcon from 'phosphor-svelte/lib/CheckCircle';
  import WarningCircleIcon from 'phosphor-svelte/lib/WarningCircle';
  import CaretDownIcon from 'phosphor-svelte/lib/CaretDown';

  export let wallet: Wallet;
  export let pubkey: string;
  /** The signer can encrypt a backup that will open again later. */
  export let canSave: boolean;
  /** They wrote the phrase down. */
  export let written = false;
  /** Another app has a backup of it. */
  export let elsewhere = false;
  export let busy = false;
  /** Goes up when a backup was made or deleted, to look again. */
  export let changes = 0;
  /** It was made a moment ago: this is the first screen they see of it, with a way on. */
  export let created = false;
  /** It was backed up here, whether or not a relay shows it yet. */
  export let savedNow = false;

  const dispatch = createEventDispatcher<{
    reveal: Wallet;
    save: Wallet;
    /** `certain`: the backup is known to be of this wallet. */
    remove: { wallet: Wallet; certain: boolean };
    check: Wallet;
    download: Wallet;
    help: void;
    done: void;
  }>();

  let saved: SavedBackups | null = null;
  let looking = 0;
  /** Is the one NWC backup of this wallet? Null when only the signer could tell. */
  let isOf: boolean | null = null;
  $: ({ kind, data } = wallet);
  $: void look(pubkey, kind, data, changes);
  async function look(of: string, kind: number, data: string, _changes: number) {
    const mine = ++looking;
    saved = null;
    const found = (await savedBackups(of).catch(() => null)) ?? { complete: false, answered: false, spark: {} };
    const whose = found.nwc && kind === 3 ? await isOurNwcBackupOf(of, data).catch(() => null) : null;
    if (mine !== looking) return;
    isOf = whose;
    saved = found;
  }

  const day = backupDay;
  $: nwc = kind === 3;
  /** Entries from before a Spark wallet was saved with its id. */
  $: unnamed = kind === 4 && !/^[0-9a-f]{16}$/.test(data);
  $: at = nwc ? saved?.nwc : saved?.spark[data];
  $: certain = !!at && (!nwc || isOf === true);
  /** There is one NWC backup per account, so saving may take another wallet's place. It may be on
      a relay that didn't answer, too. */
  $: replaces = nwc && !!saved && !certain && (!!at || !saved.complete);
  /** A wallet made just now has no older backup to look for. */
  $: isNew = created && !certain && !savedNow;
  let asking = false;
  $: if (!replaces) asking = false;
  function save() {
    if (replaces && !asking) asking = true;
    else {
      asking = false;
      dispatch('save', wallet);
    }
  }
</script>

<section class="card" data-testid="wallet-backups">
  <div class="state" class:good={certain || created} role="status">
    {#if certain || created}
      <CheckCircleIcon size={24} weight="fill" class="flex-shrink-0" />
    {:else if saved}
      <WarningCircleIcon size={24} weight="fill" class="flex-shrink-0" />
    {:else}
      <Spinner size="24px" />
    {/if}
    <div>
      <h3>
        {#if isNew}Your wallet is ready
        {:else if certain || created}Saved to Nostr
        {:else if !saved}Looking for a backup
        {:else if elsewhere}Backed up by another app
        {:else if at && isOf === false}Not backed up
        {:else if at || (!nwc && saved.olderSpark) || unnamed}May not be backed up
        {:else if saved.complete}Not backed up
        {:else}No backup found yet{/if}
      </h3>
      <p>
        {#if isNew && written}
          You have the phrase, so you can get this wallet back.
        {:else if isNew && canSave}
          Back it up so you can get it back if you lose this device.
        {:else if isNew}
          Write down the phrase below so you can get it back if you lose this device.
        {:else if created && !certain}
          Encrypted so only you can open it
        {:else if at && certain}
          {day(at)}, encrypted so only you can open it
        {:else if saved && elsewhere}
          Sidecar or another app saved it to Nostr.
          {#if at && isOf === false}Your Zap Cooking backup is of another wallet, and saving here replaces that one.{/if}
        {:else if at && isOf === false}
          The NWC backup from {day(at)} is of another wallet. Backing this one up replaces it.
        {:else if at}
          There is an NWC backup from {day(at)}, but it may be of another wallet.
        {:else if !saved}
          Asking your relays
        {:else if !nwc && saved.olderSpark}
          An older backup, from {day(saved.olderSpark)}, may be of this wallet.
        {:else if unnamed}
          Can't tell if a backup is of this wallet.
        {:else if !saved.complete}
          Some relays didn't answer.
        {:else if canSave}
          If you lose this device, you could lose this wallet.
        {:else}
          Your signer can't save it to Nostr. Keep the {nwc ? 'connection string' : 'phrase'} below instead.
        {/if}
      </p>
    </div>
  </div>
  {#if canSave}
    {#if asking}
      <p role="alert">
        {#if at}Replace the backup from {day(at)}?{:else}Some relays didn't answer, so there may be a backup we can't see.
          Replace it?{/if}
        If it's of another wallet, you need that wallet's connection string to get it back.
      </p>
    {/if}
    <button
      type="button"
      class="wallet-big-btn"
      class:main={!certain && !(created && (savedNow || written))}
      disabled={busy || (!saved && !created)}
      on:click={save}
    >
      {busy ? 'Backing up...' : asking ? (at ? 'Replace it' : 'Back up anyway') : certain || (created && savedNow) ? 'Back up again' : 'Back up to Nostr'}
    </button>
    {#if asking}
      <button type="button" class="wallet-big-btn keep" on:click={() => (asking = false)}>{at ? 'Keep it' : 'Not now'}</button>
    {/if}
  {/if}
</section>

<section class="card">
  <h3>{nwc ? 'Connection string' : 'Recovery phrase'}</h3>
  <p>
    {#if nwc}
      Keep a copy to connect this wallet again.
    {:else if written}
      You wrote it down. It works even without your Nostr account.
    {:else}
      Write it down. It works even without your Nostr account.
    {/if}
  </p>
  <button
    type="button"
    class="wallet-big-btn"
    class:main={!canSave && !written}
    on:click={() => dispatch('reveal', wallet)}
  >
    {nwc ? 'Show connection string' : 'Show phrase'}
  </button>
</section>

{#if created}
  {#if isNew && !written}
    <p class="risk">
      Without a backup or the recovery phrase, nobody can get your money back if you lose this device or clear
      your browser.
    </p>
  {/if}
  <button
    type="button"
    class="wallet-big-btn"
    class:main={!isNew || written}
    disabled={busy}
    on:click={() => dispatch('done')}
  >
    {!isNew || written ? 'Continue' : 'Back up later'}
  </button>
{:else}
<details>
  <summary>More options <CaretDownIcon size={16} weight="bold" /></summary>
  <div class="more">
    <button type="button" class="wallet-big-btn" on:click={() => dispatch('check', wallet)}>Check each relay</button>
    {#if nwc}
      <button type="button" class="wallet-big-btn" on:click={() => dispatch('download', wallet)}>Download as a file</button>
    {:else}
      <button type="button" class="wallet-big-btn" on:click={() => dispatch('help')}>Recovery help</button>
    {/if}
    <button
      type="button"
      class="wallet-big-btn danger"
      disabled={busy || !saved || (saved.complete && !at && !unnamed)}
      on:click={() => dispatch('remove', { wallet, certain })}
    >
      Delete backup
    </button>
  </div>
</details>
{/if}

<style>
  .card {
    margin-bottom: 0.75rem;
    padding: 1rem;
    border: 1px solid var(--color-input-border);
    border-radius: 0.875rem;
  }
  h3 {
    font-weight: 600;
    color: var(--color-text-primary);
  }
  p {
    margin: 0.125rem 0 0.875rem;
    font-size: 0.875rem;
    line-height: 1.4;
    color: var(--color-caption);
  }
  .state {
    display: flex;
    gap: 0.625rem;
    color: var(--color-primary);
  }
  .keep {
    margin-top: 0.5rem;
  }
  .risk {
    margin: 0.25rem 0.25rem 0.75rem;
    color: var(--color-text-primary);
  }
  .state.good {
    color: var(--color-success);
  }
  summary {
    display: flex;
    align-items: center;
    justify-content: space-between;
    min-height: 2.75rem;
    padding: 0 0.25rem;
    font-size: 0.9375rem;
    font-weight: 600;
    color: var(--color-text-primary);
    cursor: pointer;
    list-style: none;
  }
  summary::-webkit-details-marker {
    display: none;
  }
  summary :global(svg) {
    transition: transform 0.15s ease;
  }
  details[open] summary :global(svg) {
    transform: rotate(180deg);
  }
  .more {
    display: grid;
    gap: 0.5rem;
    padding: 0.25rem 0 0.5rem;
  }
</style>
