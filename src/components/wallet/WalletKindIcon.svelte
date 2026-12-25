<script lang="ts">
  import LightningIcon from 'phosphor-svelte/lib/Lightning';
  import SparkLogo from '../icons/SparkLogo.svelte';
  import NwcLogo from '../icons/NwcLogo.svelte';
  import BitcoinConnectLogo from '../icons/BitcoinConnectLogo.svelte';

  export let kind: 'spark' | 'nwc' | 'webln' | 'bitcoin-connect';
  export let size = 24;
</script>

{#if kind === 'spark'}
  <SparkLogo {size} className="text-orange-500 flex-shrink-0" />
{:else if kind === 'nwc'}
  <NwcLogo {size} className="flex-shrink-0" />
{:else if kind === 'bitcoin-connect'}
  <BitcoinConnectLogo {size} className="text-orange-500 flex-shrink-0" />
{:else}
  <LightningIcon {size} weight="fill" class="text-orange-500 flex-shrink-0" />
{/if}
