<script lang="ts">
  import { onMount, tick } from 'svelte';
  import ParsedBio from '../ParsedBio.svelte';

  export let text: string;
  export let open = false;
  /** The cook's connected blog, if there is one. */
  export let blog: string | null | undefined = null;

  /** Lines shown while it's closed. The sizes in the styles below go with this. */
  const LINES = 4;
  let words: HTMLElement;
  let button: HTMLButtonElement;
  /** Until it's measured, the styles alone decide whether the button can be seen. */
  let measured = false;
  let long = false;

  function measure() {
    const limit = LINES * parseFloat(getComputedStyle(words).lineHeight) + 1;
    long = words.offsetHeight > limit;
    measured = true;
    // The keyboard must not reach a link that can't be seen.
    const top = words.getBoundingClientRect().top;
    for (const link of words.querySelectorAll<HTMLElement>('a, button')) {
      const starts = (link.getClientRects()[0]?.top ?? top) - top;
      link.inert = long && !open && starts > limit - 2;
    }
  }

  onMount(() => {
    measure();
    // The width, the font and the names in the bio can all change how many lines it takes.
    const resized = new ResizeObserver(measure);
    resized.observe(words);
    const changed = new MutationObserver(measure);
    changed.observe(words, { childList: true, subtree: true, characterData: true });
    return () => {
      resized.disconnect();
      changed.disconnect();
    };
  });
  $: if (measured) void [open, measure()];

  async function toggle() {
    open = !open;
    await tick();
    // Closing a long one can leave the button above the screen.
    if (!open) button?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  }
</script>

<div class="bio" class:open class:long>
  <div id="kitchen-bio" class="max-w-2xl break-words" bind:this={words}>
    <ParsedBio {text} {blog} early />
  </div>
  {#if !measured || long}
    <div class="row">
      <button
        type="button"
        aria-expanded={open}
        aria-controls="kitchen-bio"
        bind:this={button}
        on:click={toggle}>{open ? 'Show less' : 'Read more'}</button
      >
    </div>
  {/if}
</div>

<!-- Without scripts the button can't work, so all of it shows. -->
<noscript>
  <style>
    .bio {
      max-height: none !important;
    }
    .bio .row {
      display: none !important;
    }
  </style>
</noscript>

<style>
  /*
   * Four lines, and the button where the fifth would be. A bio of four lines or fewer is too
   * short to reach the button, so it stays out of sight. That makes the first paint right,
   * before any script has measured anything.
   */
  .bio {
    position: relative;
    max-height: 7.5rem;
    overflow: hidden;
    /* Unlike hidden, this can't be scrolled by moving to a link inside. */
    overflow: clip;
    line-height: 1.5rem;
    color: var(--color-text-secondary);
  }
  .long {
    min-height: 7.5rem;
  }
  .open {
    max-height: none;
  }
  .row {
    position: absolute;
    top: 6rem;
    right: 0;
    left: 0;
    height: 1.5rem;
    background-color: var(--color-bg-primary);
  }
  .open .row {
    position: static;
  }
  button {
    display: block;
    font-weight: 600;
    line-height: 1.5rem;
    color: var(--color-primary);
  }
  button:hover {
    text-decoration: underline;
  }
  button:focus-visible {
    outline: 2px solid currentColor;
    outline-offset: -2px;
  }
</style>
