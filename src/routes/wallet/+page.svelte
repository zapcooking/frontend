<script lang="ts">
  import { onMount } from 'svelte';
  import { browser } from '$app/environment';
  import { goto } from '$app/navigation';
  import { openWallet } from '$lib/wallet/walletModalStore';

  onMount(async () => {
    if (!browser) return;
    // Open it only once we've arrived: the wallet closes on every page change.
    await goto('/', { replaceState: true });
    openWallet();
  });
</script>

<svelte:head>
  <title>Wallet - zap.cooking</title>
</svelte:head>
