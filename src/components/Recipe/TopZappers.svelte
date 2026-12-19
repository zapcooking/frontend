<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { userPublickey } from '$lib/nostr';
  import type { NDKEvent } from '@nostr-dev-kit/ndk';
  import { formatAmount } from '$lib/utils';
  import { fetchZapTally } from '$lib/recipeZaps';
  import CustomAvatar from '../CustomAvatar.svelte';
  import LightningIcon from 'phosphor-svelte/lib/Lightning';

  export let event: NDKEvent;
  export let refreshKey: number = 0;

  type ZapperInfo = {
    pubkey: string;
    totalSats: number;
  };

  let topZappers: ZapperInfo[] = [];
  let loading = true;
  let mounted = false;

  const MAX_VISIBLE = 5;

  async function fetchTopZappers(eventId: string, forceRefresh = false): Promise<ZapperInfo[]> {
    const dTag = event.tags.find((tag) => tag[0] === 'd')?.[1];
    const authorPubkey = event.author?.hexpubkey || event.pubkey;
    const aTag = dTag && authorPubkey ? `${event.kind}:${authorPubkey}:${dTag}` : undefined;

    // Shares the in-flight/cached tally with TotalZaps.svelte on initial mount
    const tally = await fetchZapTally(eventId, 500, 6000, aTag, forceRefresh);
    return Array.from(tally.satsByZapper.entries())
      .map(([pubkey, totalSats]) => ({ pubkey, totalSats }))
      .sort((a, b) => b.totalSats - a.totalSats);
  }

  async function loadTopZappers(forceRefresh = false) {
    if (!event?.id || !mounted) return;

    loading = true;
    topZappers = [];

    try {
      const result = await fetchTopZappers(event.id, forceRefresh);
      if (!mounted) return;
      topZappers = result;
    } catch (error) {
      console.error('Error loading top zappers:', error);
    } finally {
      if (mounted) loading = false;
    }
  }

  onMount(() => {
    mounted = true;
    loadTopZappers(false);
  });

  // Reload when refreshKey changes (force-bypass short tally cache)
  $: if (mounted && refreshKey > 0) {
    loadTopZappers(true);
  }

  onDestroy(() => {
    mounted = false;
  });

  $: visibleZappers = topZappers.slice(0, MAX_VISIBLE);
  $: hiddenCount = topZappers.length - MAX_VISIBLE;
  $: hiddenTotal = topZappers.slice(MAX_VISIBLE).reduce((sum, z) => sum + z.totalSats, 0);
</script>

{#if !loading && topZappers.length > 0}
  <div class="flex flex-wrap items-center gap-1.5 mb-2">
    <LightningIcon size={16} class="text-yellow-500" weight="fill" />
    {#each visibleZappers as zapper}
      <a
        href="/user/{zapper.pubkey}"
        class="flex items-center gap-1 h-6 px-1 pr-2 rounded-full bg-accent-gray hover:bg-yellow-500/20 transition-colors {zapper.pubkey ===
        $userPublickey
          ? 'ring-1 ring-yellow-500'
          : ''}"
        title="{zapper.totalSats} sats"
      >
        <CustomAvatar pubkey={zapper.pubkey} size={18} className="rounded-full" />
        <span class="text-xs text-primary-color">{formatAmount(zapper.totalSats)}</span>
      </a>
    {/each}

    {#if hiddenCount > 0}
      <span
        class="flex items-center h-6 px-2 rounded-full bg-accent-gray text-primary-color text-xs"
        title="{hiddenCount} more zappers ({hiddenTotal} sats)"
      >
        +{hiddenCount}
      </span>
    {/if}
  </div>
{/if}
