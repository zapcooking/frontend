<script lang="ts">
  /**
   * Covers a post its author marked as sensitive until the reader taps Show.
   * What's inside isn't created before that, so no picture is loaded.
   * Covers can be nested: showing the post opens all of them.
   */
  import EyeSlashIcon from 'phosphor-svelte/lib/EyeSlash';
  import {
    SENSITIVE_LABEL,
    contentWarning,
    isCovered,
    revealPost,
    revealedPosts
  } from '$lib/contentWarning';

  export let event: { id?: string; tags?: string[][] } | null | undefined;

  /** An event without an id can't be remembered. */
  let shownHere = false;

  $: covered = !shownHere && isCovered(event, $revealedPosts);
  $: reason = contentWarning(event);

  function show() {
    if (event?.id) revealPost(event.id);
    else shownHere = true;
  }
</script>

{#if covered}
  <div class="sensitive-cover" data-testid="sensitive-cover">
    <EyeSlashIcon size={24} aria-hidden="true" />
    <p class="label">{SENSITIVE_LABEL}</p>
    {#if reason}<p class="reason">{reason}</p>{/if}
    <!-- The post around it is often a link. -->
    <button
      type="button"
      aria-label="Show sensitive content"
      on:click|stopPropagation|preventDefault={show}
      on:keydown|stopPropagation>Show</button
    >
  </div>
{:else}
  <slot />
{/if}

<style>
  .sensitive-cover {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.25rem;
    margin-block: 0.25rem 0.75rem;
    padding: 1.25rem 1rem;
    border: 1px solid var(--color-input-border);
    border-radius: 0.75rem;
    background: var(--color-bg-secondary);
    color: var(--color-text-secondary);
    font-size: 0.875rem;
    line-height: 1.4;
    text-align: center;
  }

  .label {
    color: var(--color-text-primary);
    font-weight: 600;
  }

  .reason {
    max-width: 100%;
    overflow-wrap: anywhere;
  }

  button {
    min-height: 44px;
    margin-top: 0.5rem;
    padding: 0.5rem 1.5rem;
    border: 1px solid var(--color-input-border);
    border-radius: 9999px;
    background: var(--color-bg-primary);
    color: var(--color-text-primary);
    font-weight: 600;
    cursor: pointer;
  }
</style>
