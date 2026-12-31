<script lang="ts">
  /** A recipe draft on the real recipe page, before it's published. */
  import { onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import { page } from '$app/stores';
  import { ndk, userPublickey } from '$lib/nostr';
  import { draftSyncState, draftsStore, initializeDraftStore } from '$lib/draftStore';
  import { openMonoRecipe } from '$lib/monoComposerStore';
  import { recipeDraftPreviewEvent } from '$lib/recipeDraftPreview';
  import { getMissingFields } from '$lib/recipeValidation';
  import { signInPath } from '$lib/auth/signInReturn';
  import Recipe from '../../../components/Recipe/Recipe.svelte';
  import PanLoader from '../../../components/PanLoader.svelte';
  import EyeIcon from 'phosphor-svelte/lib/Eye';
  import PencilSimpleIcon from 'phosphor-svelte/lib/PencilSimple';
  import PrinterIcon from 'phosphor-svelte/lib/Printer';

  let recipe: Recipe | null = null;
  let loaded = false;

  onMount(() => {
    if (!$userPublickey) {
      void goto(signInPath());
      return;
    }
    initializeDraftStore();
    loaded = true;
  });

  $: draft = $draftsStore.find((d) => d.id === $page.params.id);
  // Follows the draft, so changes made in the composer show here as they're saved.
  $: event = draft && $userPublickey ? recipeDraftPreviewEvent(draft, $userPublickey, $ndk) : null;
  const filled = (lines: string[]) => lines.filter((line) => line.trim());
  $: missing = draft
    ? getMissingFields({
        ...draft,
        ingredients: filled(draft.ingredients),
        directions: filled(draft.directions)
      })
    : [];
</script>

<svelte:head>
  <title>{draft?.title.trim() || 'Draft'} (preview) - zap.cooking</title>
  <meta name="robots" content="noindex" />
</svelte:head>

{#if draft && event}
  <div class="preview-bar">
    <div class="preview-text">
      <p class="preview-title"><EyeIcon size={18} /> Draft preview</p>
      <p>Only you can see this. It's how the recipe will look once published.</p>
      {#if missing.length}
        <p>Still needed before publishing: {missing.join(', ')}.</p>
      {/if}
    </div>
    <div class="preview-actions">
      <button type="button" class="preview-btn" on:click={() => recipe?.openPrint()}>
        <PrinterIcon size={18} /> Print
      </button>
      <button
        type="button"
        class="preview-btn primary"
        on:click={() => draft && openMonoRecipe(draft.id)}
      >
        <PencilSimpleIcon size={18} /> Edit
      </button>
    </div>
  </div>
  {#key draft.id}
    <Recipe bind:this={recipe} {event} preview />
  {/key}
{:else if !loaded || $draftSyncState.isSyncing}
  <div class="flex justify-center items-center page-loader"><PanLoader /></div>
{:else}
  <div class="flex flex-col justify-center items-center page-loader gap-4 text-center">
    <h1 class="text-2xl font-bold" style="color: var(--color-text-primary);">Draft not found</h1>
    <p class="text-caption">It may have been published or deleted, or it's on another device.</p>
    <a href="/drafts" class="px-4 py-2 bg-action text-on-action rounded-full hover:opacity-80">
      My Drafts
    </a>
  </div>
{/if}

<style>
  .preview-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem 1rem;
    max-width: 760px;
    margin-bottom: 1.5rem;
    padding: 0.75rem 1rem;
    border: 1px dashed var(--color-primary);
    border-radius: 0.75rem;
    background: color-mix(in srgb, var(--color-primary) 8%, transparent);
    font-size: 0.875rem;
    color: var(--color-text-secondary);
  }
  /* The browser's own Print: the rules above win over `print:hidden`. */
  @media print {
    .preview-bar {
      display: none;
    }
  }
  .preview-text {
    flex: 1 1 16rem;
    min-width: 0;
  }
  .preview-title {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    font-weight: 600;
    color: var(--color-text-primary);
  }
  .preview-actions {
    display: flex;
    gap: 0.5rem;
  }
  .preview-btn {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    min-height: 2.5rem;
    padding: 0 1rem;
    border-radius: 9999px;
    font-weight: 600;
    white-space: nowrap;
    cursor: pointer;
    color: var(--color-text-primary);
    background: var(--color-input-bg);
    border: 1px solid var(--color-input-border);
  }
  .preview-btn.primary {
    color: var(--color-on-action);
    background: var(--color-action);
    border-color: var(--color-action);
  }
</style>
