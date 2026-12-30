<script lang="ts">
  import { responsiveImg } from '$lib/landing/responsiveImg';
  import { getImageOrPlaceholder } from '$lib/placeholderImages';

  export let href: string;
  export let title: string;
  export let image = '';
  /** Picks the stand-in photo, so it's the same one each time. */
  export let seed: string;
  export let note = '';
  export let eager = false;
  /** On another site: opens in a new tab. */
  export let away = false;
  /** It's the cook's connected blog, so it may see that the visit came from zap.cooking. */
  export let ownBlog = false;

  let useOriginal = false;
  let failed = false;
  $: url = getImageOrPlaceholder(failed ? '' : image, seed);
  $: img = useOriginal
    ? { src: url }
    : responsiveImg(url, [240, 360, 480, 640], '(min-width: 640px) 280px, 45vw');

  // First the resized copy, then the original, then a stand-in.
  function onError() {
    if (!useOriginal) useOriginal = true;
    else failed = true;
  }
</script>

<a
  {href}
  class="card"
  target={away ? '_blank' : undefined}
  rel={away ? (ownBlog ? 'noopener' : 'noopener noreferrer') : undefined}
  referrerpolicy={away && ownBlog ? 'strict-origin' : undefined}
>
  <img
    src={img.src}
    srcset={img.srcset}
    sizes={img.sizes}
    alt=""
    loading={eager ? 'eager' : 'lazy'}
    decoding="async"
    on:error={onError}
  />
  <span class="title">{title}</span>
  {#if note}<span class="text-caption text-sm">{note}</span>{/if}
</a>

<style>
  .card {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    min-width: 0;
    border-radius: 1rem;
    color: var(--color-text-primary);
  }
  .card:hover .title {
    color: var(--color-primary);
  }
  img {
    width: 100%;
    aspect-ratio: 4 / 5;
    object-fit: cover;
    border-radius: 1rem;
    background-color: var(--color-input-bg);
  }
  .title {
    font-weight: 500;
    line-height: 1.3;
    display: -webkit-box;
    line-clamp: 3;
    -webkit-line-clamp: 3;
    -webkit-box-orient: vertical;
    overflow: hidden;
    overflow-wrap: anywhere;
  }
</style>
