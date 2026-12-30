<script lang="ts">
  /**
   * Why an edit wasn't published, or why the editor doesn't open, and what the cook can do.
   * The newer version can be read here too. Closing it goes back to the editor.
   */
  import Modal from './Modal.svelte';
  import { parseMarkdown } from '$lib/parser';
  import { imetaAltByUrl } from '$lib/feed/imeta';
  import type { FoundVersion } from '$lib/recipeVersions';

  export let found: Exclude<FoundVersion, { status: 'newest' }>;
  /** The editor isn't opened at all, because the recipe was deleted. */
  export let opening = false;
  /** Publish mine, or try again. */
  export let onGoOn: () => void = () => {};
  /** Back to the editor, or done reading the notice. */
  export let onClose: () => void;

  let open = true;
  let reading = false;

  const TEXTS = {
    newer: {
      title: "There's a newer version of this recipe",
      body: "It was saved somewhere else. Your edit hasn't been published, and it's still here. If you publish yours, it replaces the newer version.",
      goOn: 'Publish mine instead'
    },
    'not-checked': {
      title: "Your edit isn't published yet",
      body: "We couldn't check for a newer version of this recipe. Your edit is still here. Check your connection and try again.",
      goOn: 'Try again'
    },
    deleted: {
      title: 'This recipe was deleted somewhere else',
      body: "Your edit hasn't been published, and it's still here. If you publish it, the recipe comes back.",
      goOn: 'Publish mine'
    }
  };
  $: texts = TEXTS[found.status];
  $: newer = found.status === 'newer' ? found.event : null;
  const tagOf = (tags: string[][], name: string) => tags.find((t) => t[0] === name)?.[1] ?? '';
  $: images = (newer?.tags ?? []).filter((t) => t[0] === 'image' && t[1]).map((t) => t[1]);
  $: alts = newer ? imetaAltByUrl(newer) : new Map<string, string>();

  function goOn() {
    open = false;
    onGoOn();
  }
  function close() {
    open = false;
    onClose();
  }
</script>

{#if opening}
  <Modal bind:open cleanup={onClose} autoHeight compact noHeader>
    <p class="body" role="alert">This recipe was deleted somewhere else.</p>
    <div class="answers"><button type="button" class="main" on:click={close}>OK</button></div>
  </Modal>
{:else if reading && newer}
  <Modal bind:open cleanup={onClose} autoHeight wide dismissOnBackdrop={false}>
    <span slot="title">{tagOf(newer.tags, 'title')}</span>
    <article class="newer">
      {#each images as url}
        <img src={url} alt={alts.get(url) ?? ''} loading="lazy" />
      {/each}
      {#if tagOf(newer.tags, 'summary')}<p>{tagOf(newer.tags, 'summary')}</p>{/if}
      <div class="prose max-w-none">{@html parseMarkdown(newer.content)}</div>
    </article>
    <div class="answers">
      <button type="button" class="main" on:click={close}>Keep editing</button>
    </div>
  </Modal>
{:else}
  <Modal bind:open cleanup={onClose} autoHeight compact dismissOnBackdrop={false}>
    <span slot="title">{texts.title}</span>
    <p class="body" role="alert">{texts.body}</p>
    <div class="answers">
      {#if newer}
        <button type="button" class="main" on:click={() => (reading = true)}>
          See the newer version
        </button>
      {/if}
      <button type="button" class:main={!newer} on:click={goOn}>{texts.goOn}</button>
      <button type="button" on:click={close}>Keep editing</button>
    </div>
  </Modal>
{/if}

<style>
  .body {
    font-size: 0.875rem;
    color: var(--color-text-primary);
  }
  .answers {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-top: 1rem;
  }
  .answers button {
    min-height: 44px;
    padding: 0.5rem 1rem;
    border: 1px solid var(--color-input-border);
    border-radius: 10px;
    background: none;
    color: var(--color-text-primary);
    font-size: 0.875rem;
    font-weight: 600;
    cursor: pointer;
  }
  .answers .main {
    border-color: transparent;
    background: var(--color-action);
    color: var(--color-on-action);
  }
  .newer {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    overflow-wrap: anywhere;
  }
  .newer img {
    width: 100%;
    max-height: 320px;
    object-fit: cover;
    border-radius: 12px;
  }
</style>
