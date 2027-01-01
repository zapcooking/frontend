<script lang="ts">
  import { blur } from 'svelte/transition';
  import { clickOutside } from '$lib/clickOutside';
  import { mobileSearchOpen } from '$lib/stores/mobileSearch';
  import { openSearch, openTag } from '$lib/searchNav';
  import TagsSearchAutocomplete from './TagsSearchAutocomplete.svelte';

  $: open = $mobileSearchOpen;

  function close() {
    mobileSearchOpen.set(false);
  }
</script>

{#if open}
  <div
    class="mobile-search-overlay"
    transition:blur={{ amount: 10, duration: 300 }}
  >
    <div class="mobile-search-backdrop"></div>
    <div
      class="mobile-search-container"
      use:clickOutside
      on:click_outside={close}
    >
      <TagsSearchAutocomplete
        placeholderString="Search recipes, tags, or people"
        action={openTag}
        onSubmitQuery={openSearch}
        autofocus={true}
      />
    </div>
  </div>
{/if}

<style>
  .mobile-search-overlay {
    position: fixed;
    z-index: 9999;
    width: 100%;
    height: 100%;
    top: 0;
    left: 0;
  }

  /* Its own element: on iPhone, a blur on a parent of the suggestions stops
     them from scrolling by touch. */
  .mobile-search-backdrop {
    position: absolute;
    inset: 0;
    background-color: rgba(0, 0, 0, 0.5);
    backdrop-filter: blur(4px);
    -webkit-backdrop-filter: blur(4px);
  }

  .mobile-search-container {
    position: fixed;
    z-index: 10000;
    inset-inline: 0;
    /* High up, so the suggestions fit above the keyboard. */
    top: calc(env(safe-area-inset-top, 0px) + 0.75rem);
    width: calc(100% - 1.5rem);
    margin-inline: auto;
  }

  @media (min-width: 640px) {
    .mobile-search-container {
      top: 5rem;
      width: 75%;
    }
  }

  @media (min-width: 768px) {
    .mobile-search-container {
      width: 50%;
    }
  }

  @media (min-width: 1024px) {
    .mobile-search-container {
      width: 33.333%;
    }
  }
</style>
