<script lang="ts">
  /** Adding a wallet: the ones already backed up come first, then a new one, then the rest. */
  import { createEventDispatcher } from 'svelte';
  import type { SparkBackupEntry } from '$lib/spark';
  import { backupDay } from '$lib/wallet/backupDay';
  import WalletKindIcon from './WalletKindIcon.svelte';
  import CaretDownIcon from 'phosphor-svelte/lib/CaretDown';
  import CaretRightIcon from 'phosphor-svelte/lib/CaretRight';

  /** There is no wallet yet. */
  export let first = false;
  /** Null when they can't be looked for: no signer that can open them. */
  export let spark: SparkBackupEntry[] | null = null;
  export let nwc = false;
  export let looking = false;
  /** Some relays didn't answer, so finding nothing isn't proof. */
  export let unsure = false;
  export let hasSpark = false;
  export let hasNwc = false;
  export let hasBitcoinConnect = false;
  /** An extension that has to be connected by hand. */
  export let browserWallet = false;
  export let busy = '';

  const dispatch = createEventDispatcher<{
    restoreSpark: SparkBackupEntry;
    restoreNwc: void;
    again: void;
    create: void;
    phrase: void;
    nwc: void;
    bitcoinConnect: void;
    browser: void;
  }>();

  const SHOWN = 2;
  let all = false;
  let others = false;
  let joke = false;

  $: sparkFound = hasSpark ? [] : (spark ?? []);
  $: nwcFound = nwc && !hasNwc;
  $: found = sparkFound.length > 0 || nwcFound;
  $: shown = all ? sparkFound : sparkFound.slice(0, SHOWN);
  const day = (at: number) => (at ? backupDay(at) : 'an unknown date');
</script>

{#if first}
  <p class="intro">Zap cooks, and get zapped for your recipes.</p>
{/if}

{#if busy}
  <div class="busy" role="status">
    <span class="spinner"></span>
    <p>{busy}</p>
  </div>
{:else}
  {#if found}
    <h3>Found in your backups</h3>
    {#each shown as backup, i (backup.id)}
      <div class="card found">
        <div class="who">
          <WalletKindIcon kind="spark" size={28} />
          <div class="words">
            <div class="name">
              Spark wallet{#if sparkFound.length > 1 && backup.walletId}
                <span class="id">{backup.walletId.slice(0, 6)}</span>{/if}
            </div>
            <div class="about">Backed up {day(backup.createdAt)}</div>
          </div>
        </div>
        <button
          type="button"
          class="wallet-big-btn"
          class:main={i === 0}
          on:click={() => dispatch('restoreSpark', backup)}>Restore</button
        >
      </div>
    {/each}
    {#if sparkFound.length > shown.length}
      <button type="button" class="link" on:click={() => (all = true)}>
        Show {sparkFound.length - shown.length} more
      </button>
    {/if}
    {#if nwcFound}
      <div class="card found">
        <div class="who">
          <WalletKindIcon kind="nwc" size={28} />
          <div class="words">
            <div class="name">NWC wallet</div>
            <div class="about">A saved connection</div>
          </div>
        </div>
        <button
          type="button"
          class="wallet-big-btn"
          class:main={!sparkFound.length}
          on:click={() => dispatch('restoreNwc')}>Restore</button
        >
      </div>
    {/if}
  {:else if looking}
    <p class="note" role="status">Looking for a wallet you backed up...</p>
  {:else if unsure}
    <p class="note" role="status">
      No backup found yet, but some relays didn't answer.
      <button type="button" class="link" on:click={() => dispatch('again')}>Check again</button>
    </p>
  {/if}

  {#if !hasSpark}
    {#if found}<h3>Or start fresh</h3>{/if}
    <div class="stack">
      <button
        type="button"
        class="wallet-big-btn"
        class:main={!found && !looking}
        on:click={() => dispatch('create')}>Create a new wallet</button
      >
      <button type="button" class="wallet-big-btn" on:click={() => dispatch('phrase')}>
        Enter a recovery phrase
      </button>
    </div>
  {/if}

  <button
    type="button"
    class="others"
    aria-expanded={others || hasSpark}
    disabled={hasSpark}
    on:click={() => (others = !others)}
  >
    <span class="words">
      <span class="name">Connect another wallet</span>
      {#if !(others || hasSpark)}
        <span class="about">NWC, Bitcoin Connect{browserWallet ? ' or your browser' : ''}</span>
      {/if}
    </span>
    {#if !hasSpark}
      <span class="caret" class:open={others}><CaretDownIcon size={18} weight="bold" /></span>
    {/if}
  </button>
  {#if others || hasSpark}
    <div class="stack">
      {#if browserWallet}
        <button type="button" class="kind" on:click={() => dispatch('browser')}>
          <WalletKindIcon kind="webln" size={26} />
          <span class="words">
            <span class="name">Browser wallet</span>
            <span class="about">Alby or another extension</span>
          </span>
          <CaretRightIcon size={16} class="text-caption flex-shrink-0" />
        </button>
      {/if}
      {#if !hasNwc}
        <button type="button" class="kind" on:click={() => dispatch('nwc')}>
          <WalletKindIcon kind="nwc" size={26} />
          <span class="words">
            <span class="name">Nostr Wallet Connect</span>
            <span class="about">Paste a connection string</span>
          </span>
          <CaretRightIcon size={16} class="text-caption flex-shrink-0" />
        </button>
      {/if}
      {#if !hasBitcoinConnect}
        <button type="button" class="kind" on:click={() => dispatch('bitcoinConnect')}>
          <WalletKindIcon kind="bitcoin-connect" size={26} />
          <span class="words">
            <span class="name">Bitcoin Connect</span>
            <span class="about">Link a wallet app</span>
          </span>
          <CaretRightIcon size={16} class="text-caption flex-shrink-0" />
        </button>
      {/if}
      {#if !browserWallet && hasNwc && hasBitcoinConnect}
        <p class="note">Every kind of wallet is already connected.</p>
      {/if}
    </div>
    <button type="button" class="link coins" on:click={() => (joke = !joke)}>
      Looking for Ethereum, Solana or other coins?
    </button>
    {#if joke}
      <p class="note">Just kidding, Zap Cooking is bitcoin only!</p>
      <!-- svelte-ignore a11y-media-has-caption -->
      <video
        class="rounded-lg w-full"
        src="https://video.nostr.build/ab7659486ab83bf66fe446251687ede7a3b5779cc16afbadbdb21be60bc596bb.mp4"
        autoplay
        loop
        muted
        playsinline
        controls
      ></video>
    {/if}
  {/if}
{/if}

<style>
  .intro {
    margin-bottom: 1rem;
    color: var(--color-caption);
  }
  h3 {
    margin: 0 0 0.5rem;
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--color-caption);
  }
  .card {
    margin-bottom: 0.625rem;
    padding: 0.875rem;
    border: 1px solid var(--color-input-border);
    border-radius: 0.875rem;
  }
  .who {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    margin-bottom: 0.75rem;
  }
  .words {
    flex: 1;
    min-width: 0;
    text-align: left;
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
  .id {
    margin-left: 0.25rem;
    font-family: ui-monospace, monospace;
    font-size: 0.8125rem;
    font-weight: 400;
    color: var(--color-caption);
  }
  .stack {
    display: grid;
    gap: 0.5rem;
    margin-bottom: 0.75rem;
  }
  .card + h3,
  .link + h3 {
    margin-top: 1.25rem;
  }
  .note {
    margin-bottom: 1rem;
    font-size: 0.875rem;
    color: var(--color-caption);
  }
  .link {
    min-height: 2.5rem;
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--color-text-primary);
    text-decoration: underline;
    text-underline-offset: 0.2rem;
    cursor: pointer;
  }
  .coins {
    font-weight: 400;
    color: var(--color-caption);
  }
  .others,
  .kind {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    width: 100%;
    min-height: 3.5rem;
    cursor: pointer;
  }
  .others:disabled {
    cursor: default;
  }
  .kind {
    min-height: 4rem;
    padding: 0.625rem 0.875rem;
    border: 1px solid var(--color-input-border);
    border-radius: 0.875rem;
  }
  .kind:hover {
    background-color: color-mix(in srgb, var(--color-text-primary) 6%, transparent);
  }
  .caret {
    display: flex;
    transition: transform 0.15s ease;
  }
  .caret.open {
    transform: rotate(180deg);
  }
  .busy {
    padding: 3rem 1rem;
    text-align: center;
    color: var(--color-text-primary);
  }
  .spinner {
    display: block;
    width: 2rem;
    height: 2rem;
    margin: 0 auto 1rem;
    border: 2px solid var(--color-primary);
    border-top-color: transparent;
    border-radius: 50%;
    animation: turn 0.9s linear infinite;
  }
  @keyframes turn {
    to {
      transform: rotate(360deg);
    }
  }
  button:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 1px;
  }
</style>
