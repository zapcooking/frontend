<script lang="ts">
  /** One emoji: the character, or the picture of a custom one (NIP-30). */
  export let emoji: string;
  export let url: string | undefined = undefined;

  // A picture that is gone leaves the name, as it was written.
  let failed = '';
</script>

{#if url && failed !== url}<img
    class="custom-emoji"
    src={url}
    alt={emoji}
    title={emoji}
    loading="lazy"
    decoding="async"
    on:error={() => (failed = url ?? '')}
  />{:else}{emoji}{/if}
