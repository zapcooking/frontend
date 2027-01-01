<script lang="ts">
  /** Adding a wallet: the ones already backed up come first, then a new one, then the rest. */
  import { createEventDispatcher } from 'svelte';
  import type { SparkBackupEntry } from '$lib/spark';
  import { backupDay } from '$lib/wallet/backupDay';
  import Spinner from '../Spinner.svelte';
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

  // Backups turn up one after another. What is on screen stays where it is, and what
  // comes later goes below it, so that no button moves away under a finger.
  type Found = { key: string; backup?: SparkBackupEntry };
  let order: string[] = [];
  function inPlace(now: Found[]): Found[] {
    const at = (f: Found) => (order.includes(f.key) ? order.indexOf(f.key) : order.length);
    const placed = [...now].sort((a, b) => at(a) - at(b));
    order = placed.map((f) => f.key);
    return placed;
  }
  $: list = inPlace([
    ...sparkFound.map((backup) => ({ key: backup.dTag, backup })),
    ...(nwcFound ? [{ key: 'nwc' }] : [])
  ]);
  $: found = list.length > 0;
  $: extra = new Set(list.filter((f) => f.backup).slice(SHOWN));
  $: shown = [...list.filter((f) => !extra.has(f)), ...(all ? extra : [])];

  /** The rest still moves when a backup is found: a tap right then was meant for something else. */
  const MOVED_MS = 500;
  let shape = '';
  let movedAt = 0;
  function moved(next: string) {
    if (shape && shape !== next) movedAt = Date.now();
    shape = next;
  }
  $: moved([...list.map((f) => f.key), looking, unsure].join());
  function tapped(e: MouseEvent) {
    // A key press goes to what has the focus, wherever that is.
    if (!e.detail || Date.now() - movedAt > MOVED_MS) return;
    e.stopPropagation();
    e.preventDefault();
  }

  const day = (at: number) => (at ? backupDay(at) : 'an unknown date');
</script>

{#if first}
  <p class="intro">Zap cooks, and get zapped for your recipes.</p>
{/if}

{#if busy}
  <div class="busy" role="status">
    <Spinner size="2rem" />
    <p>{busy}</p>
  </div>
{:else}
  <!-- svelte-ignore a11y-click-events-have-key-events a11y-no-static-element-interactions -->
  <div on:click|capture={tapped}>
  {#if found}
    <h3>Found in your backups</h3>
    {#each shown as { key, backup }, i (key)}
      <div class="card found">
        <div class="who">
          <WalletKindIcon kind={backup ? 'spark' : 'nwc'} size={28} />
          <div class="words">
            {#if backup}
              <div class="name">
                Spark wallet{#if sparkFound.length > 1 && backup.walletId}
                  <span class="id">{backup.walletId.slice(0, 6)}</span>{/if}
              </div>
              <div class="about">Backed up {day(backup.createdAt)}</div>
            {:else}
              <div class="name">NWC wallet</div>
              <div class="about">A saved connection</div>
            {/if}
          </div>
        </div>
        <button
          type="button"
          class="wallet-big-btn"
          class:main={i === 0}
          on:click={() => (backup ? dispatch('restoreSpark', backup) : dispatch('restoreNwc'))}>Restore</button
        >
      </div>
    {/each}
    {#if extra.size && !all}
      <button type="button" class="link" on:click={() => (all = true)}>
        Show {extra.size} more
      </button>
    {/if}
  {/if}
  {#if looking}
    <!-- As tall as the card that may take its place. -->
    <p class="card looking" role="status">
      <Spinner /> {found ? 'Looking for more' : 'Checking for a saved wallet'}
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
  {#if !looking && !found && unsure}
    <!-- Below the rest: most people who see this have never had a wallet here. -->
    <p class="note before">
      Some relays didn't answer. Used a wallet here before?
      <button type="button" class="link" on:click={() => dispatch('again')}>Check again</button>
    </p>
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
  </div>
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
  .looking {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    min-height: 8.25rem;
    border-style: dashed;
    font-size: 0.875rem;
    color: var(--color-caption);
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
  .before {
    margin: 0.5rem 0 0;
    text-align: center;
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
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1rem;
    padding: 3rem 1rem;
    text-align: center;
    color: var(--color-text-primary);
  }
  button:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 1px;
  }
</style>
