<script lang="ts">
  import { goto } from '$app/navigation';
  import { onMount } from 'svelte';
  import { openMonoComposer } from '$lib/monoComposerStore';

  onMount(() => {
    void goto('/feed', { replaceState: true }).then(() => {
      openMonoComposer('notes');
    });
  });
</script>

<svelte:head>
  <title>Post to Feed - zap.cooking</title>
</svelte:head>
