<script lang="ts">
  import { NDKEvent, NDKUser } from '@nostr-dev-kit/ndk';
  import { createEventDispatcher } from 'svelte';
  import ZapModal from './ZapModal.svelte';
  import ZapIcon from './icons/ZapIcon.svelte';
  import { formatAmount } from '$lib/utils';
  import { canOneTapZap, sendOneTapZap, getOneTapAmount } from '$lib/oneTapZap';
  import { addPendingOp, removePendingOp } from '$lib/stores/pendingOps';
  import { showToast } from '$lib/toast';
  import { zapMayStillGoThrough } from '$lib/zapPending';

  export let event: NDKEvent | null = null;
  export let user: NDKUser | null = null;
  export let showAmount = false;
  export let zapCount = 0;
  export let zapTotal = 0;
  export let size: 'sm' | 'md' | 'lg' = 'md';
  export let variant: 'default' | 'minimal' | 'icon-only' = 'default';

  const dispatch = createEventDispatcher();

  let zapModalOpen = false;
  let isZapping = false;
  $: zapTarget = event ?? user;

  async function handleZapClick() {
    if (isZapping) return;
    const target = event || user;
    if (!target) return;

    if (canOneTapZap()) {
      isZapping = true;
      const opId = addPendingOp('Sending zap ⚡');
      try {
        const result = await sendOneTapZap(target);
        if (result.success) {
          showToast('success', result.amount ? `⚡ Sent ${result.amount.toLocaleString()} sats` : '⚡ Zap sent');
          dispatch('zap-complete', { amount: result.amount });
        } else if (!zapMayStillGoThrough(result)) {
          console.warn('[ZapButton] One-tap zap failed, opening modal:', result.error);
          zapModalOpen = true;
        }
      } finally {
        removePendingOp(opId);
        isZapping = false;
      }
    } else {
      zapModalOpen = true;
    }
  }

  function handleZapComplete(e: CustomEvent<{ amount: number }>) {
    zapModalOpen = false;
    dispatch('zap-complete', e.detail);
  }

  // Size classes
  const sizeClasses = {
    sm: 'text-xs px-2 py-1',
    md: 'text-sm px-3 py-2',
    lg: 'text-base px-4 py-3'
  };

  // Icon size classes
  const iconSizeClasses = {
    sm: 'w-3 h-3',
    md: 'w-4 h-4',
    lg: 'w-5 h-5'
  };

  // Variant classes
  const variantClasses = {
    default:
      'bg-action hover:bg-action-hover text-on-action rounded-lg font-medium transition-colors',
    minimal:
      'text-primary hover:text-primary hover:bg-primary/10 rounded-lg transition-colors',
    'icon-only':
      'text-primary hover:text-primary hover:bg-primary/10 rounded-full p-2 transition-colors'
  };
</script>

<button
  class="flex items-center gap-2 {sizeClasses[size]} {variantClasses[variant]}"
  on:click={handleZapClick}
  disabled={isZapping}
  title={canOneTapZap() ? `Zap ${getOneTapAmount()} sats` : 'Send Lightning zap'}
>
  <ZapIcon class={iconSizeClasses[size]} weight="fill" />

  {#if variant !== 'icon-only'}
    <span>Zap</span>

    {#if showAmount && zapCount > 0}
      <span class="text-xs opacity-75">
        {formatAmount(zapTotal)} sats
      </span>
    {/if}
  {/if}
</button>

{#if zapModalOpen && zapTarget}
  <ZapModal bind:open={zapModalOpen} event={zapTarget} on:zap-complete={handleZapComplete} />
{/if}
