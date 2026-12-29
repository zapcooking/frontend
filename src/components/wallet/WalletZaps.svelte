<script lang="ts">
  /** The zaps of someone whose wallet is outside the app, in place of its payments. */
  import { onDestroy } from 'svelte';
  import { ndk, ndkReady } from '$lib/nostr';
  import { watchZaps, type ZapList } from '$lib/wallet/zapList';
  import Spinner from '../Spinner.svelte';
  import WalletActivityItem from './WalletActivityItem.svelte';
  import LightningIcon from 'phosphor-svelte/lib/Lightning';

  export let pubkey: string;
  /** The wallet that has the full list. */
  export let wallet: string;
  export let amountsVisible = true;

  const nothing: ZapList = { zaps: [], loading: true, more: false, failed: false };
  let list = nothing;
  let watch: ReturnType<typeof watchZaps> | null = null;
  let open: string | null = null;
  let turn = 0;

  $: void start(pubkey);
  async function start(of: string) {
    const mine = ++turn;
    watch?.stop();
    watch = null;
    list = nothing;
    open = null;
    await ndkReady;
    if (mine !== turn) return;
    watch = watchZaps($ndk, of, (now) => {
      if (mine === turn) list = now;
    });
  }
  onDestroy(() => {
    turn++;
    watch?.stop();
  });
</script>

<h2>Zaps</h2>
{#if list.zaps.length}
  <div data-testid="wallet-zaps">
    {#each list.zaps as tx (tx.id)}
      <WalletActivityItem
        {tx}
        {amountsVisible}
        expanded={open === tx.id}
        on:toggle={() => (open = open === tx.id ? null : tx.id)}
      />
    {/each}
  </div>
{:else if list.loading}
  <p class="empty flex items-center justify-center gap-2" role="status"><Spinner /> Loading your zaps</p>
{:else if !list.failed}
  <p class="empty">
    <LightningIcon size={32} class="mx-auto mb-3" />
    No zaps yet
  </p>
{/if}

{#if list.failed}
  <p class="note" role="status">
    {list.zaps.length ? 'Some relays didn\'t answer.' : "Your relays didn't answer."}
  </p>
{/if}
{#if (list.more && list.zaps.length) || list.failed}
  <button type="button" class="wallet-btn w-full mt-3" on:click={() => watch?.more()} disabled={list.loading}>
    {list.loading ? 'Loading...' : list.failed ? 'Try again' : 'Load more'}
  </button>
{/if}
{#if !list.loading}
  <p class="note">Only zaps, from every wallet you use. {wallet} lists all its payments.</p>
{/if}

<style>
  h2 {
    margin-bottom: 0.25rem;
    font-size: 0.75rem;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--color-caption);
  }
  .empty,
  .note {
    text-align: center;
    color: var(--color-caption);
  }
  .empty {
    padding: 2rem 1rem;
    font-size: 0.875rem;
  }
  .note {
    margin-top: 1rem;
    font-size: 0.75rem;
  }
</style>
