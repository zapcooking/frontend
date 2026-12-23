<script lang="ts">
  /** The Bite being posted, over whichever page its creator is on. */
  import { goto } from '$app/navigation';
  import XIcon from 'phosphor-svelte/lib/X';
  import { bitePosting } from '$lib/bites/composerStore';
  import { biteHref } from '$lib/bites/links';
  import { cancelPosting, tryAgain } from '$lib/bites/posting';
  import BiteShareButton from './BiteShareButton.svelte';

  const done = () => bitePosting.set(null);

  function view(href: string) {
    done();
    void goto(href);
  }
</script>

{#if $bitePosting}
  <div class="strip" data-testid="bite-posting">
    <p role={$bitePosting.phase === 'failed' ? 'alert' : 'status'}>
      {#if $bitePosting.phase === 'uploading'}
        Posting your Bite... {Math.floor($bitePosting.progress * 100)}%
      {:else if $bitePosting.phase === 'publishing'}
        Posting your Bite... 100%
      {:else if $bitePosting.phase === 'live'}
        Your Bite is live.
      {:else}
        {$bitePosting.error}
      {/if}
    </p>
    {#if $bitePosting.phase === 'uploading'}
      <button type="button" on:click={cancelPosting}>Cancel</button>
    {:else if $bitePosting.phase === 'live'}
      {@const href = biteHref($bitePosting.event, $bitePosting.saved)}
      <button type="button" on:click={() => view(href)}>View Bite</button>
      <BiteShareButton path={href} title={$bitePosting.title}>Share</BiteShareButton>
    {:else if $bitePosting.phase === 'failed'}
      {@const { title } = $bitePosting}
      <button type="button" on:click={() => tryAgain(title)}>Try again</button>
    {/if}
    {#if $bitePosting.phase === 'live' || $bitePosting.phase === 'failed'}
      <button type="button" class="close" aria-label="Close" on:click={done}>
        <XIcon size={18} weight="bold" />
      </button>
    {/if}
  </div>
{/if}

<style>
  .strip {
    position: fixed;
    /* Under the page's own header, and under every dialog. */
    top: calc(env(safe-area-inset-top, 0px) + 4.25rem);
    left: 50%;
    z-index: 40;
    display: flex;
    align-items: center;
    gap: 0.25rem;
    width: max-content;
    max-width: calc(100vw - 1.5rem);
    padding: 0.125rem 0.375rem 0.125rem 1rem;
    border: 1px solid var(--color-input-border);
    border-radius: 1.5rem;
    font-size: 0.9375rem;
    color: var(--color-text-primary);
    background: var(--color-bg-primary);
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.3);
    /* Its own layer, or iPhone Safari paints a playing video over it. */
    transform: translate3d(-50%, 0, 0);
  }
  p {
    padding: 0.625rem 0.5rem 0.625rem 0;
    font-variant-numeric: tabular-nums;
  }
  .strip :global(button) {
    flex-shrink: 0;
    min-width: 2.75rem;
    min-height: 2.75rem;
    padding: 0 0.5rem;
    font-weight: 600;
    color: var(--color-primary);
  }
  .strip .close {
    display: flex;
    align-items: center;
    justify-content: center;
    color: inherit;
  }
</style>
