<script lang="ts">
  /** "Continue as …" inside a page or window. Unlike in the header, a phone has room for all of it. */
  import ContinueAsChip from './ContinueAsChip.svelte';

  export let pubkey: string;
</script>

<div class="unlock"><ContinueAsChip {pubkey} /></div>

<style>
  .unlock {
    margin-top: 0.75rem;
  }

  .unlock :global(.continue-chip) {
    max-width: 100%;
  }

  .unlock :global(.continue-chip-prefix) {
    display: inline;
  }
</style>
