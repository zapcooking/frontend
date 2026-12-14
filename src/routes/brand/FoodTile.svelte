<!--
  One collage tile. The page's deck decides which photo it shows; the tile
  preloads each new photo and cross-fades to it, so a swap never flashes an
  empty square. A photo that fails to load is reported back so the deck can
  replace it, and the tile keeps its current photo meanwhile.
-->
<script lang="ts">
  import { createEventDispatcher, onDestroy } from 'svelte';
  import { browser } from '$app/environment';
  import { optimizeImageUrl } from '$lib/imageOptimizer';

  export let src = '';

  const dispatch = createEventDispatcher<{ failed: string }>();
  // The server renders the starting photo directly; the browser takes over swaps.
  let layers: [string, string] = [src, ''];
  let front = 0;
  let destroyed = false;
  let pending = '';

  function preload(url: string): Promise<boolean> {
    return new Promise((resolve) => {
      const img = new Image();
      const t = setTimeout(() => resolve(false), 8000);
      img.referrerPolicy = 'no-referrer';
      img.onload = () => {
        clearTimeout(t);
        resolve(img.naturalWidth > 0);
      };
      img.onerror = () => {
        clearTimeout(t);
        resolve(false);
      };
      img.src = url;
    });
  }

  // Posts link full-size originals (often 4000 px and several MB); a tile is
  // at most ~200 px wide, so remote photos load as a resized copy.
  const sized = (url: string) => (/^https?:\/\//.test(url) ? optimizeImageUrl(url, { width: 400 }) : url);

  async function show(url: string) {
    let target = url && sized(url);
    if (!target || target === layers[front] || url === layers[front]) return;
    pending = url;
    let ok = await preload(target);
    // The resizer isn't on every deploy (Cloudflare's /cdn-cgi/image only runs
    // on Cloudflare), so a failed resized copy falls back to the original.
    if (!ok && target !== url && !destroyed && pending === url) {
      target = url;
      ok = await preload(url);
    }
    if (destroyed || pending !== url) return;
    if (!ok) {
      dispatch('failed', url);
      return;
    }
    if (!layers[front]) {
      layers[front] = target;
    } else {
      front = 1 - front;
      layers[front] = target;
    }
    layers = layers;
  }

  $: if (browser) show(src);

  onDestroy(() => (destroyed = true));
</script>

<span class="food-tile">
  {#each layers as layer, i (i)}
    {#if layer}
      <img src={layer} alt="" class:shown={i === front} decoding="async" referrerpolicy="no-referrer" />
    {/if}
  {/each}
</span>

<style>
  .food-tile {
    position: relative;
    display: block;
    width: 100%;
    aspect-ratio: 1;
    overflow: hidden;
    border-radius: 8%;
    background: rgba(255, 255, 255, 0.08);
  }
  img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    opacity: 0;
    transition: opacity 700ms ease;
  }
  img.shown {
    opacity: 1;
  }
  @media (prefers-reduced-motion: reduce) {
    img {
      transition: none;
    }
  }
</style>
