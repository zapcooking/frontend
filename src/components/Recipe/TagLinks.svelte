<script lang="ts">
  import { recipeCategories } from '$lib/recipeAddress';
  import type { NDKEvent } from '@nostr-dev-kit/ndk';

  export let event: NDKEvent;

  const tags = recipeCategories(event.tags);
</script>

<div class="flex flex-wrap gap-2 text-[14px]">
  {#each tags as tag}
    <a
      href="/tag/{tag.title}"
      class="rounded-full px-2 py-1 bg-input hover:bg-accent-gray transition duration-300 cursor-pointer"
      style="color: var(--color-text-primary)"
    >
      {tag.title}
    </a>
  {/each}
</div>
