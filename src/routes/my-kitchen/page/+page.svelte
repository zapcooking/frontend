<script lang="ts">
  /** My Kitchen → My page: what a cook's public page shows first, and whether it's on. */
  import { onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import { kitchenPagesFlag } from '$lib/stores/kitchenPages';
  import { userPublickey } from '$lib/nostr';
  import KitchenPageEditor from '../../../components/kitchenPage/KitchenPageEditor.svelte';

  onMount(() => {
    if (!$userPublickey) goto('/login?redirect=' + encodeURIComponent('/my-kitchen/page'));
  });
</script>

<svelte:head>
  <title>My page - zap.cooking</title>
</svelte:head>

<div class="flex flex-col gap-6" style="color: var(--color-text-primary)">
  <h1 class="text-2xl font-bold">My page</h1>
  {#if !$kitchenPagesFlag}
    <p class="text-sm text-caption">This isn’t available for your account yet.</p>
  {:else if $userPublickey}
    <!-- A different account starts over, so nothing of one is shown to or saved by the other. -->
    {#key $userPublickey}
      <KitchenPageEditor pubkey={$userPublickey} />
    {/key}
  {/if}
</div>
