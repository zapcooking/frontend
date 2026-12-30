<script lang="ts">
  import { goto } from '$app/navigation';
  import { onMount } from 'svelte';
  import { userPublickey } from '$lib/nostr';
  import { kitchenProfileFlag, usualSwapsFlag } from '$lib/stores/kitchenProfile';
  import KitchenProfileEditor from '../../../components/kitchenProfile/KitchenProfileEditor.svelte';
  import UsualSwapsEditor from '../../../components/kitchenProfile/UsualSwapsEditor.svelte';
  import WhatCheffyRemembers from '../../../components/kitchenProfile/WhatCheffyRemembers.svelte';
  import { cookingSyncFlag } from '$lib/cookingSync/flag';
  import '../../../components/kitchenProfile/preferences.css';
  import SlidersIcon from 'phosphor-svelte/lib/SlidersHorizontal';

  let swapsEditor: UsualSwapsEditor;

  onMount(() => {
    if (!$userPublickey) {
      goto('/login?redirect=' + encodeURIComponent('/my-kitchen/preferences'));
    }
  });
</script>

<svelte:head>
  <title>Cooking preferences - zap.cooking</title>
</svelte:head>

<div class="cooking-preferences flex flex-col gap-6 max-w-[40rem]">
  <div class="flex items-center gap-3">
    <div
      class="w-12 h-12 rounded-full bg-gradient-to-br from-action to-action flex items-center justify-center flex-shrink-0"
    >
      <SlidersIcon size={24} weight="fill" class="text-white" />
    </div>
    <div>
      <h1 class="text-2xl font-bold" style="color: var(--color-text-primary)">
        Cooking preferences <span class="text-xs font-semibold align-middle text-caption">BETA</span>
      </h1>
      <p class="text-sm text-caption">
        A few defaults Cheffy, the Meal Planner and Nourish can use. You can change or clear them
        any time.
      </p>
    </div>
  </div>

  {#if !$kitchenProfileFlag}
    <p class="text-sm text-caption">Cooking preferences aren't available yet.</p>
  {:else if $userPublickey}
    <WhatCheffyRemembers on:editswap={(e) => swapsEditor?.edit(e.detail)} />
    <KitchenProfileEditor />
    {#if $usualSwapsFlag}<UsualSwapsEditor bind:this={swapsEditor} />{/if}
    {#if $cookingSyncFlag}
      {#await import('../../../components/kitchenProfile/CookingSyncSettings.svelte') then settings}
        <svelte:component this={settings.default} />
      {/await}
    {/if}
  {/if}
</div>
