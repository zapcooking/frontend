<script lang="ts">
  import { optimizeImageUrl } from '$lib/imageOptimizer';

  export let src: string | null | undefined;
  /** Width on screen, in CSS pixels. */
  export let width: number;
  export let className = '';

  // The resized picture, then the original, then a plain placeholder.
  let failed = 0;
  let lastSrc: typeof src;
  $: if (src !== lastSrc) {
    lastSrc = src;
    failed = 0;
  }
  $: candidates = src ? [...new Set([optimizeImageUrl(src, { width: width * 2 }), src])] : [];
  $: shown = candidates[failed];
</script>

{#if shown}
  <img
    src={shown}
    alt=""
    class="{className} object-cover"
    loading="lazy"
    decoding="async"
    on:error={() => (failed += 1)}
  />
{:else}
  <span class="{className} placeholder" aria-hidden="true">🍳</span>
{/if}

<style>
  .placeholder {
    display: flex;
    align-items: center;
    justify-content: center;
    background-color: var(--color-input-bg);
  }
</style>
