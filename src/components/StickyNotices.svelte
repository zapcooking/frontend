<script lang="ts">
  /** Holds notices below the site header, so they're seen from far down a long list. */
  import { onMount, tick } from 'svelte';

  let notice: HTMLDivElement;
  let height = 0;

  /** Scrolls what's being typed in out from under the notice. */
  function uncover() {
    const input = document.activeElement;
    if (!notice || !input?.closest('#app-scroll input')) return;
    const under = notice.getBoundingClientRect();
    const typing = input.getBoundingClientRect();
    if (typing.top < under.bottom + 8 && typing.bottom > under.top) {
      document.getElementById('app-scroll')?.scrollBy({ top: typing.top - under.bottom - 8 });
    }
  }
  // It appeared or changed, an input was tapped, or the phone's keyboard opened.
  $: if (height) void tick().then(uncover);
  onMount(() => {
    const later = () => requestAnimationFrame(uncover);
    const view = window.visualViewport;
    document.addEventListener('focusin', later);
    view?.addEventListener('resize', later);
    return () => {
      document.removeEventListener('focusin', later);
      view?.removeEventListener('resize', later);
    };
  });
</script>

<div class="sticky z-20 notices" bind:this={notice} bind:clientHeight={height}>
  <slot />
</div>

<style>
  .notices {
    /* The page's scroller is padded by the header's height, so this is just below it. */
    top: 0;
    background-color: var(--color-bg-primary);
    border-radius: 0.75rem;
  }
</style>
