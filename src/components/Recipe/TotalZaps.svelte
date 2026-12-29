<script lang="ts">
  import { ndk, userPublickey } from '$lib/nostr';
  import type { NDKEvent, NDKSubscription } from '@nostr-dev-kit/ndk';
  import { onMount, onDestroy } from 'svelte';
  import { formatAmount } from '$lib/utils';
  import { isSelfZap } from '$lib/zapOffer';
  import { extractZapAmountSats } from '$lib/zapAmount';
  import { fetchZapTally } from '$lib/recipeZaps';
  import LightningIcon from 'phosphor-svelte/lib/Lightning';
  import { browser } from '$app/environment';

  export let event: NDKEvent;
  let loading = true;
  let totalZapAmount: number = 0;
  let processedZapIds = new Set<string>();
  let hasUserZapped = false;
  let subscription: NDKSubscription | null = null;
  let mounted = false;

  // Your own recipe can't be zapped by you: dimmed until it has a zap to show.
  $: dimmed = isSelfZap(event?.pubkey, $userPublickey) && !loading && totalZapAmount === 0;

  async function loadZaps() {
    if (!event?.id || !mounted) return;

    loading = true;
    totalZapAmount = 0;
    processedZapIds.clear();
    hasUserZapped = false;

    try {
      const dTag = event.tags.find((tag) => tag[0] === 'd')?.[1];
      const authorPubkey = event.author?.hexpubkey || event.pubkey;
      const aTag = dTag && authorPubkey ? `${event.kind}:${authorPubkey}:${dTag}` : undefined;

      // Zap receipts come from the aggregator relays via the shared NDK
      // pool (deduped with TopZappers via in-flight cache).
      const tally = await fetchZapTally(event.id, 500, 6000, aTag);

      // Component may have unmounted while fetchZapTally was in flight
      if (!mounted) return;

      totalZapAmount = tally.totalSats;
      // Seed processedZapIds with all historical receipts already tallied
      // so the live subscription below never double-counts them!
      processedZapIds = new Set(tally.zapIds);

      // Check if current user zapped
      if ($userPublickey && tally.satsByZapper.has($userPublickey)) {
        hasUserZapped = true;
      }

      loading = false;

      // Also subscribe to new zaps via NDK for real-time updates
      if (subscription) {
        subscription.stop();
      }

      if (aTag) {
        const filters = [
          { kinds: [9735], '#a': [aTag] },
          { kinds: [9735], '#e': [event.id] }
        ];

        subscription = $ndk.subscribe(filters);

        subscription.on('event', (zapEvent: NDKEvent) => {
          if (!zapEvent.id || processedZapIds.has(zapEvent.id)) return;
          processedZapIds.add(zapEvent.id);
          const { sats } = extractZapAmountSats(zapEvent);
          if (sats > 0) totalZapAmount += sats;

          if ($userPublickey && !hasUserZapped) {
            const descTag = zapEvent.tags.find((t) => t[0] === 'description');
            if (descTag?.[1]) {
              try {
                const zapRequest = JSON.parse(descTag[1]);
                if (zapRequest.pubkey === $userPublickey) {
                  hasUserZapped = true;
                }
              } catch {
                // Ignore malformed description tags
              }
            }
          }
        });
      }

    } catch (error) {
      console.error('Error loading recipe zaps:', error);
      loading = false;
    }
  }

  onMount(() => {
    mounted = true;
    loadZaps();
  });

  onDestroy(() => {
    mounted = false;
    if (subscription) {
      subscription.stop();
    }
    subscription = null;
  });
</script>

<div class="flex items-center gap-1.5" class:opacity-50={dimmed}>
  <LightningIcon size={24} class={totalZapAmount > 0 ? 'text-yellow-500' : 'text-caption'} weight={hasUserZapped ? "fill" : "regular"} />
  <span class="text-caption">{#if loading}...{:else}{formatAmount(totalZapAmount)}{/if}</span>
</div>
