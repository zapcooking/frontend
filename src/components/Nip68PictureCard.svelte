<script lang="ts">
  import type { NDKEvent } from '@nostr-dev-kit/ndk';
  import { parseNip68PictureEvent } from '$lib/nip68';
  import CaretLeftIcon from 'phosphor-svelte/lib/CaretLeft';
  import CaretRightIcon from 'phosphor-svelte/lib/CaretRight';

  export let event: Pick<NDKEvent, 'content' | 'tags'>;

  $: picture = parseNip68PictureEvent(event);
  let activeIndex = 0;
  $: if (activeIndex >= picture.images.length) activeIndex = 0;

  function prev() {
    if (picture.images.length <= 1) return;
    activeIndex = (activeIndex - 1 + picture.images.length) % picture.images.length;
  }

  function next() {
    if (picture.images.length <= 1) return;
    activeIndex = (activeIndex + 1) % picture.images.length;
  }
</script>

<div class="flex flex-col gap-2">
  {#if picture.title}
    <h3 class="text-base font-semibold leading-snug" style="color: var(--color-text-primary);">
      {picture.title}
    </h3>
  {/if}

  {#if picture.images.length > 0}
    {@const current = picture.images[activeIndex]}
    <div
      class="relative overflow-hidden rounded-xl"
      style="background-color: var(--color-bg-secondary); border: 1px solid var(--color-input-border);"
    >
      <img
        src={current.url}
        alt={current.alt || picture.title || 'Picture'}
        loading="lazy"
        decoding="async"
        class="w-full max-h-[560px] object-contain mx-auto block"
      />

      {#if picture.images.length > 1}
        <button
          type="button"
          on:click|stopPropagation={prev}
          aria-label="Previous photo"
          class="absolute left-2 top-1/2 -translate-y-1/2 w-8 h-8 rounded-full flex items-center justify-center bg-black/60 text-white hover:bg-black/80 cursor-pointer"
        >
          <CaretLeftIcon size={18} weight="bold" />
        </button>
        <button
          type="button"
          on:click|stopPropagation={next}
          aria-label="Next photo"
          class="absolute right-2 top-1/2 -translate-y-1/2 w-8 h-8 rounded-full flex items-center justify-center bg-black/60 text-white hover:bg-black/80 cursor-pointer"
        >
          <CaretRightIcon size={18} weight="bold" />
        </button>
        <span
          class="absolute top-2 right-2 px-2 py-0.5 rounded-full text-xs font-medium bg-black/65 text-white"
        >
          {activeIndex + 1} / {picture.images.length}
        </span>
      {/if}
    </div>
  {/if}

  {#if picture.caption}
    <p class="text-sm whitespace-pre-wrap break-words" style="color: var(--color-text-primary);">
      {picture.caption}
    </p>
  {/if}

  {#if picture.hashtags.length > 0}
    <div class="flex flex-wrap gap-1.5">
      {#each picture.hashtags.slice(0, 8) as tag}
        <a
          href={`/tag/${encodeURIComponent(tag)}`}
          class="text-xs font-medium hover:underline"
          style="color: var(--color-primary);"
        >
          #{tag}
        </a>
      {/each}
    </div>
  {/if}
</div>
