<script lang="ts">
  import { sourceUrl as normalizeSourceUrl, withSourceAttribution } from '$lib/anonImport';
  import { findSourceDuplicate } from '$lib/recipeSource';
  import { recipeAddress, recipeNameTag } from '$lib/recipeAddress';
  import { writable, type Writable } from 'svelte/store';
  import TagsComboBox from '../../components/TagsComboBox.svelte';
  import StringComboBox from '../../components/StringComboBox.svelte';
  import { ndk, userPublickey } from '$lib/nostr';
  import {
    createMarkdown,
    validateMarkdownTemplate,
    type OtherSection
  } from '$lib/recipeValidator';
  import { NDKEvent } from '@nostr-dev-kit/ndk';
  import { buildImetaTagWithAlt } from '$lib/feed/imeta';
  import type { recipeTagSimple } from '$lib/consts';
  import { browser } from '$app/environment';
  import { beforeDraftOwnerChanges, onDraftOwnerChange } from '$lib/draftOwner';
  import { afterNavigate, goto } from '$app/navigation';
  import { signInPath } from '$lib/auth/signInReturn';
  import { page } from '$app/stores';
  import { nip19 } from 'nostr-tools';
  import MediaUploader from '../../components/MediaUploader.svelte';
  import { addClientTagToEvent } from '$lib/nip89';
  import { publishQueue } from '$lib/publishQueue';
  import Button from '../../components/Button.svelte';
  import MarkdownEditor from '../../components/MarkdownEditor.svelte';
  import { onMount, onDestroy, tick } from 'svelte';
  import { RECIPE_TAG_PREFIX_NEW } from '$lib/consts';
  import { getMissingFields } from '$lib/recipeValidation';
  import {
    saveDraft,
    getDraft,
    deletePublishedDraft,
    getDraftWithSyncState,
    draftsStore,
    draftSyncState,
    initializeDraftStore
  } from '$lib/draftStore';
  import FloppyDiskIcon from 'phosphor-svelte/lib/FloppyDisk';
  import CloudCheckIcon from 'phosphor-svelte/lib/CloudCheck';
  import CloudArrowUpIcon from 'phosphor-svelte/lib/CloudArrowUp';
  import SpinnerIcon from 'phosphor-svelte/lib/CircleNotch';
  import WarningIcon from 'phosphor-svelte/lib/Warning';
  import Modal from '../../components/Modal.svelte';

  let title = '';
  let images: Writable<string[]> = writable([]);
  let imageAlts: Writable<Record<string, string>> = writable({});
  let selectedTags: Writable<recipeTagSimple[]> = writable([]);
  let summary = '';
  let chefsnotes = '';
  let preptime = '';
  let cooktime = '';
  let servings = '';
  let ingredientsArray: Writable<string[]> = writable([]);
  let ingredients = ``;
  let directionsArray: Writable<string[]> = writable([]);
  let directions = ``;
  let additionalMarkdown = '';
  // Parts of the recipe being edited that this form has no field for. Published as they were.
  let otherSections: OtherSection[] | undefined;
  let sourceUrl = '';
  // When the recipe being edited first came out. Published as it was.
  let publishedAt: number | undefined;

  let resultMessage = ' ';
  let duplicateRecipeHref: string | null = null;
  let disablePublishButton = false;
  let currentDraftId: string | null = null;
  // Where this recipe is published: from its draft, or set at the first try to publish
  // if that comes first. Kept, so trying again doesn't make a second recipe.
  let address: string | undefined;

  // Post-publish state
  let publishedNaddr: string | null = null;
  let publishedTitle: string = '';
  // Waiting to be sent in the background. The draft goes once it has been.
  let queued: { draftId: string; naddr: string; title: string } | null = null;
  $: if (queued && !$draftsStore.some((d) => d.id === queued?.draftId)) {
    publishedNaddr = queued.naddr;
    publishedTitle = queued.title;
    queued = null;
    currentDraftId = null;
  }
  let draftSaveMessage = '';
  let currentDraftSyncStatus: 'local' | 'syncing' | 'synced' | 'error' | undefined = undefined;
  let isSavingDraft = false;
  let showCancelConfirm = false;
  let hasDraftContent = false;

  let cancelListenerAttached = false;

  // Auto-save state
  let autoSaveTimer: ReturnType<typeof setTimeout> | null = null;
  let initialLoadComplete = false;
  let lastSavedSignature = '';
  const AUTO_SAVE_DEBOUNCE_MS = 2000;

  onMount(async () => {
    if ($userPublickey == '') {
      goto(signInPath());
      return;
    }

    // Initialize draft store
    initializeDraftStore();

    // Check for draft ID in URL
    const draftId = $page.url.searchParams.get('draft');
    if (draftId) {
      loadDraftById(draftId);
    }

    if (browser) {
      window.addEventListener('create-cancel-requested', handleCancelRequest);
      cancelListenerAttached = true;
    }

    // Compute the baseline signature immediately (bypassing the debounced
    // reactive) so the first edit after load is detected correctly.
    await tick();
    if (draftSignatureTimer) {
      clearTimeout(draftSignatureTimer);
      draftSignatureTimer = null;
    }
    recomputeDraftSignature();
    lastSavedSignature = draftSignature;
    initialLoadComplete = true;
  });

  const stopWatching = [
    publishQueue.onRecipeGaveUp((gaveUp) => {
      if (!queued || gaveUp !== address) return;
      queued = null;
      resultMessage = "We couldn't confirm that your recipe was sent. It's saved in your drafts.";
    }),
    beforeDraftOwnerChanges(() => {
      if (initialLoadComplete && !publishedNaddr) runAutoSave();
    }),
    onDraftOwnerChange((from, to) => {
      if (!initialLoadComplete || !from) return;
      // Signed out: as when opening this page. The address has the draft's id,
      // so its author comes back to it.
      if (!to) goto(signInPath());
      clearForm();
      if (to) forgetCurrentDraft();
      if (autoSaveTimer) clearTimeout(autoSaveTimer);
      if (draftSignatureTimer) clearTimeout(draftSignatureTimer);
      autoSaveTimer = draftSignatureTimer = null;
      recomputeDraftSignature();
      lastSavedSignature = draftSignature;
    })
  ];

  function clearForm() {
    title = summary = chefsnotes = preptime = cooktime = servings = '';
    additionalMarkdown = sourceUrl = '';
    otherSections = undefined;
    publishedAt = undefined;
    images.set([]);
    imageAlts.set({});
    selectedTags.set([]);
    ingredientsArray.set([]);
    directionsArray.set([]);
    publishedNaddr = null;
    publishedTitle = '';
    duplicateRecipeHref = null;
    resultMessage = ' ';
    currentDraftId = null;
    currentDraftSyncStatus = undefined;
    address = undefined;
    queued = null;
  }

  onDestroy(() => {
    stopWatching.forEach((stop) => stop());
    if (browser && cancelListenerAttached) {
      window.removeEventListener('create-cancel-requested', handleCancelRequest);
    }
    if (autoSaveTimer) {
      clearTimeout(autoSaveTimer);
      autoSaveTimer = null;
    }
    if (draftSignatureTimer) {
      clearTimeout(draftSignatureTimer);
      draftSignatureTimer = null;
    }
  });

  // "Start fresh", or another draft: the page stays, so clear it. Otherwise the next
  // recipe would keep this one's draft and address, and replace it.
  afterNavigate(({ from, to }) => {
    if (!initialLoadComplete || from?.route.id !== to?.route.id) return;
    const draftId = to?.url.searchParams.get('draft') ?? null;
    if (draftId && draftId === currentDraftId) return;
    if (autoSaveTimer) clearTimeout(autoSaveTimer);
    if (!publishedNaddr) runAutoSave();
    clearForm();
    if (draftId) loadDraftById(draftId);
    recomputeDraftSignature();
    lastSavedSignature = draftSignature;
  });

  function scheduleAutoSave() {
    if (autoSaveTimer) clearTimeout(autoSaveTimer);
    autoSaveTimer = setTimeout(runAutoSave, AUTO_SAVE_DEBOUNCE_MS);
  }

  function draftFields() {
    return {
      title,
      images: $images,
      imageAlts: $imageAlts,
      tags: $selectedTags,
      summary,
      chefsnotes,
      preptime,
      cooktime,
      servings,
      ingredients: $ingredientsArray,
      directions: $directionsArray,
      additionalMarkdown,
      otherSections,
      sourceUrl: sourceUrl || undefined,
      publishedAt,
      address
    };
  }

  function runAutoSave() {
    autoSaveTimer = null;
    // Defer to a manual save in flight; retry once it completes
    if (isSavingDraft) {
      scheduleAutoSave();
      return;
    }
    // Flush any pending debounced signature computation so we compare against
    // the latest typed state, not the previous tick's.
    if (draftSignatureTimer) {
      clearTimeout(draftSignatureTimer);
      draftSignatureTimer = null;
      recomputeDraftSignature();
    }
    // Skip the very first save when the composer is empty and there's no
    // existing draft — no point creating an empty draft entry. But once a
    // draft exists, always persist subsequent changes (including clearing
    // all fields) so the "I deleted everything" state is saved too.
    if (!hasDraftContent && !currentDraftId) return;
    if (draftSignature === lastSavedSignature) return;

    const signatureAtSave = draftSignature;
    const saveResult = saveDraft(draftFields(), currentDraftId || undefined, false);
    const { draftId } = saveResult;
    if (!draftId) {
      // Content-less: nothing was created, or the emptied draft was deleted
      if (saveResult.deletedId) forgetCurrentDraft();
      lastSavedSignature = signatureAtSave;
      return;
    }

    // Only rewrite the URL when the draft id first gets assigned — avoids
    // thrashing $page and causing the editor to jump while typing.
    if (browser && currentDraftId !== draftId) {
      const url = new URL(window.location.href);
      url.searchParams.set('draft', draftId);
      window.history.replaceState({}, '', url.toString());
    }
    currentDraftId = draftId;
    address = saveResult.draft.address;
    lastSavedSignature = signatureAtSave;
    // No isSavingDraft toggle and no status message — keep auto-save silent
    // so it doesn't mutate UI that's in the user's field of view.
  }

  // The current draft no longer exists (emptied and deleted): drop the id
  // and the ?draft= param so a reload doesn't report "Draft not found".
  function forgetCurrentDraft() {
    currentDraftId = null;
    // Deleted by the cook, so its absence doesn't mean the recipe was sent.
    queued = null;
    currentDraftSyncStatus = undefined;
    if (browser) {
      const url = new URL(window.location.href);
      url.searchParams.delete('draft');
      window.history.replaceState({}, '', url.toString());
    }
  }

  function loadDraftById(draftId: string) {
    const draft = getDraftWithSyncState(draftId);
    if (draft) {
      currentDraftId = draftId;
      currentDraftSyncStatus = draft.syncStatus;
      title = draft.title;
      images.set(draft.images);
      imageAlts.set(draft.imageAlts || {});
      selectedTags.set(draft.tags);
      summary = draft.summary;
      chefsnotes = draft.chefsnotes;
      preptime = draft.preptime;
      cooktime = draft.cooktime;
      servings = draft.servings;
      ingredientsArray.set(draft.ingredients);
      directionsArray.set(draft.directions);
      additionalMarkdown = draft.additionalMarkdown;
      otherSections = draft.otherSections;
      sourceUrl = normalizeSourceUrl(draft.sourceUrl || '');
      publishedAt = draft.publishedAt;
      // One saved before drafts had addresses gets the same here as in any other tab.
      address = recipeAddress(draft.address, $userPublickey, draft.title, draftId).address;
      draftSaveMessage = 'Draft loaded';
      setTimeout(() => {
        draftSaveMessage = '';
      }, 2000);
    } else {
      // Draft not found: clear current draft state and URL param, and show an error message.
      console.error(`[Create] Draft ${draftId} not found`);
      currentDraftId = null;
      draftSaveMessage = 'Draft not found. It may have been deleted.';
      if (browser) {
        const url = new URL(window.location.href);
        url.searchParams.delete('draft');
        window.history.replaceState({}, '', url.toString());
      }
      setTimeout(() => {
        draftSaveMessage = '';
      }, 4000);
    }
  }

  function navigateBack() {
    if (browser && window.history.length > 1) {
      window.history.back();
    } else {
      goto('/');
    }
  }

  function handleCancelRequest(event: Event) {
    event.preventDefault();
    if (!hasDraftContent) {
      navigateBack();
      return;
    }
    showCancelConfirm = true;
  }

  async function saveDraftAndClose() {
    if (isSavingDraft) return;
    await handleSaveDraft();
    showCancelConfirm = false;
    navigateBack();
  }

  function discardDraftAndClose() {
    showCancelConfirm = false;
    navigateBack();
  }

  async function handleSaveDraft() {
    if (isSavingDraft) return;

    isSavingDraft = true;
    draftSaveMessage = '';

    // Save with immediate sync when sync is available
    const syncAvailable = $draftSyncState.syncAvailable;
    const saveResult = saveDraft(draftFields(), currentDraftId || undefined, syncAvailable);
    const { draftId, syncPromise } = saveResult;
    if (!draftId) {
      // Content-less: nothing was created, or the emptied draft was deleted
      if (saveResult.deletedId) {
        forgetCurrentDraft();
        draftSaveMessage = 'Empty draft removed';
      } else {
        draftSaveMessage = 'Add a title or some content to save a draft';
      }
      lastSavedSignature = draftSignature;
      isSavingDraft = false;
      setTimeout(() => {
        draftSaveMessage = '';
      }, 3000);
      return;
    }
    currentDraftId = draftId;
    address = saveResult.draft.address;

    // Update URL to include draft ID (without navigation)
    if (browser) {
      const url = new URL(window.location.href);
      url.searchParams.set('draft', currentDraftId);
      window.history.replaceState({}, '', url.toString());
    }

    if (syncPromise) {
      // Show syncing state
      currentDraftSyncStatus = 'syncing';
      draftSaveMessage = 'Syncing to relays...';

      try {
        const success = await syncPromise;
        if (success) {
          currentDraftSyncStatus = 'synced';
          draftSaveMessage = 'Saved & synced to relays!';
        } else {
          currentDraftSyncStatus = 'error';
          draftSaveMessage = 'Saved locally (sync failed)';
        }
      } catch (e) {
        currentDraftSyncStatus = 'error';
        draftSaveMessage = 'Saved locally (sync failed)';
      }
    } else {
      // No sync available, just local save
      currentDraftSyncStatus = 'local';
      draftSaveMessage = 'Saved locally';
    }

    lastSavedSignature = draftSignature;
    isSavingDraft = false;
    setTimeout(() => {
      draftSaveMessage = '';
    }, 3000);
  }

  /** Store the draft as it is now, and say which version that was. */
  function saveForPublishing(): { id: string; updatedAt: number } | undefined {
    if (autoSaveTimer) clearTimeout(autoSaveTimer);
    autoSaveTimer = null;
    recomputeDraftSignature();
    lastSavedSignature = draftSignature;
    const { draft } = saveDraft(draftFields(), currentDraftId || undefined);
    if (!draft) return undefined;
    currentDraftId = draft.id;
    const url = new URL(window.location.href);
    url.searchParams.set('draft', draft.id);
    window.history.replaceState({}, '', url.toString());
    return { id: draft.id, updatedAt: draft.updatedAt };
  }

  function formatStringArrays() {
    ingredients = '';
    $ingredientsArray.forEach((e) => {
      ingredients += `- ${e}\n`;
    });
    directions = '';
    let i = 0;
    $directionsArray.forEach((e) => {
      i++;
      directions += `${i}. ${e}\n`;
    });
  }

  // Which required fields are still empty — drives the publish gate and
  // the "Still needed" hint next to the action buttons
  $: missingFields = getMissingFields({
    title,
    tags: $selectedTags,
    ingredients: $ingredientsArray,
    directions: $directionsArray,
    images: $images
  });
  $: canPublish = missingFields.length === 0;

  async function publishRecipe() {
    formatStringArrays();
    disablePublishButton = true;
    const place = recipeAddress(address, $userPublickey, title);
    address = place.address;
    try {
      duplicateRecipeHref = await findSourceDuplicate(
        $ndk,
        $userPublickey || '',
        sourceUrl,
        place.identifier
      );
      // "Start fresh", or another account, while that was looking: not this recipe any more.
      if (address !== place.address) return;
      if (duplicateRecipeHref) {
        resultMessage = 'Error: You have already published a recipe from this link. Your draft is still saved.';
        return;
      }
      const md = createMarkdown(
        chefsnotes,
        preptime,
        cooktime,
        servings,
        ingredients,
        directions,
        withSourceAttribution(additionalMarkdown, sourceUrl),
        otherSections
      );
      const va = validateMarkdownTemplate(md);
      if (typeof va == 'string') {
        resultMessage = `Error: ${va}`;
      } else if ($images.length == 0) {
        resultMessage = `Error: No Image Uploaded`;
      } else if (va) {
        const event = new NDKEvent($ndk);
        event.kind = 30023;
        event.content = md;
        event.tags.push(['d', place.identifier]);
        event.tags.push(['title', title]);
        if (sourceUrl) event.tags.push(['r', sourceUrl]);
        if (publishedAt) event.tags.push(['published_at', String(publishedAt)]);
        event.tags.push(['t', RECIPE_TAG_PREFIX_NEW]);
        event.tags.push(recipeNameTag(place.identifier));
        if (summary !== '') {
          event.tags.push(['summary', summary]);
        }
        if ($images.length > 0) {
          for (let i = 0; i < $images.length; i++) {
            event.tags.push(['image', $images[i]]);
          }
          // NIP-92 imeta alt text per image (screen readers)
          for (const img of $images) {
            const alt = $imageAlts[img]?.trim();
            if (alt) event.tags.push(buildImetaTagWithAlt(img, alt));
          }
        }
        $selectedTags.forEach((t) => {
          if (t.title) {
            event.tags.push([
              't',
              `${RECIPE_TAG_PREFIX_NEW}-${t.title.toLowerCase().replaceAll(' ', '-')}`
            ]);
          }
        });

        // Add NIP-89 client tag
        addClientTagToEvent(event);

        // Publish via publishQueue.
        //
        // Why not bare event.publish(): NDK 2.x's outbox model on writes
        // routes a publish to the AUTHOR's NIP-65 write relays, which
        // can skip the relays /r/<naddr> readers consult. publishQueue's
        // "all" mode explicitly fans out to every pool relay, and
        // persists a retry queue in IndexedDB if any of them flake.
        // The draft is stored first, with its address, and kept until the recipe is sent.
        const draft = saveForPublishing();
        const publishResult = await publishQueue.publishWithRetry(event, 'all', draft);
        if (!publishResult.success && !publishResult.queued) {
          throw new Error(publishResult.error || 'Publish failed');
        }

        if (publishResult.success && draft) deletePublishedDraft(draft);
        // The page has gone on to another recipe since: leave it alone.
        if (address !== place.address) return;

        // Use the signed-in user's pubkey for the naddr — event.pubkey
        // can be undefined when the publish was queued before signing
        // completed. $userPublickey is always populated at this point
        // (handlePublish already gated on it).
        const recipePubkey = event.pubkey || $userPublickey;
        if (!recipePubkey) {
          throw new Error('Unable to determine author pubkey for recipe address');
        }

        const naddr = nip19.naddrEncode({
          identifier: place.identifier,
          pubkey: recipePubkey,
          kind: 30023
        });

        // Not on any relay yet, so don't say it's published: stay here until the
        // background retry has sent it.
        if (publishResult.queued) {
          resultMessage =
            'Publish queued. Your recipe will be published as soon as relays are reachable.';
          if (draft) queued = { draftId: draft.id, naddr, title };
          return;
        }
        resultMessage = 'Success!';

        // Delete the draft since it's now published
        currentDraftId = null;

        // Show post-publish celebration screen
        publishedNaddr = naddr;
        publishedTitle = title;
        return; // Don't reset disablePublishButton - keep it disabled
      }
    } catch (err) {
      console.error('error while publishing', err);
      if (address === place.address)
        resultMessage = 'Error: Something went wrong, Error: ' + String(err);
    } finally {
      if (resultMessage == 'Processing...') {
        resultMessage = ' ';
      }
      disablePublishButton = false;
    }
  }

  $: hasDraftContent =
    Boolean(title.trim()) ||
    $images.length > 0 ||
    $selectedTags.length > 0 ||
    Boolean(summary.trim()) ||
    Boolean(chefsnotes.trim()) ||
    Boolean(preptime.trim()) ||
    Boolean(cooktime.trim()) ||
    Boolean(servings.trim()) ||
    $ingredientsArray.length > 0 ||
    $directionsArray.length > 0 ||
    Boolean(additionalMarkdown.trim());

  // Serialized form of all draft fields — drives change detection for
  // auto-save. Declared explicitly (and the compute debounced via the
  // reactive below) so TS knows the var exists before onMount reads it,
  // and so we don't re-JSON.stringify the entire draft on every keystroke
  // for recipes with long ingredient/direction lists.
  let draftSignature = '';
  let draftSignatureTimer: ReturnType<typeof setTimeout> | null = null;

  function recomputeDraftSignature() {
    draftSignature = JSON.stringify([
      title,
      $images,
      $selectedTags,
      summary,
      chefsnotes,
      preptime,
      cooktime,
      servings,
      $ingredientsArray,
      $directionsArray,
      additionalMarkdown
    ]);
  }

  $: {
    // Touch every draft field so Svelte tracks it as a dep.
    title;
    $images;
    $selectedTags;
    summary;
    chefsnotes;
    preptime;
    cooktime;
    servings;
    $ingredientsArray;
    $directionsArray;
    additionalMarkdown;
    if (!browser) {
      recomputeDraftSignature();
    } else {
      if (draftSignatureTimer) clearTimeout(draftSignatureTimer);
      draftSignatureTimer = setTimeout(() => {
        draftSignatureTimer = null;
        recomputeDraftSignature();
      }, 250);
    }
  }

  // Schedule an auto-save whenever the draft changes (post-load). We also
  // allow the save-through-empty case when a draft already exists so that
  // clearing all fields on an existing draft is persisted.
  $: if (
    initialLoadComplete &&
    (hasDraftContent || currentDraftId) &&
    draftSignature !== lastSavedSignature
  ) {
    scheduleAutoSave();
  }
</script>

<svelte:head>
  <title>Create a Recipe - zap.cooking</title>
</svelte:head>

{#if publishedNaddr}
  <!-- Post-publish celebration screen -->
  <div class="flex flex-col items-center justify-center max-w-[480px] mx-auto py-12 px-4 text-center gap-6">
    <div class="text-5xl">&#127881;</div>
    <div>
      <h1 class="text-2xl font-bold mb-2">Recipe Published!</h1>
      <p class="text-sm" style="color: var(--color-caption);">
        <strong>"{publishedTitle}"</strong> is live on zap.cooking.
      </p>
    </div>

    <hr class="w-full border-t" style="border-color: var(--color-input-border);" />

    <div>
      <p class="text-sm font-semibold mb-1">Want more eyes on this?</p>
      <p class="text-xs" style="color: var(--color-caption);">
        Boost your recipe to get featured in the kitchen.
      </p>
    </div>

    <div class="flex flex-col sm:flex-row gap-3 w-full sm:w-auto">
      <a
        href="/boost?recipe={publishedNaddr}"
        class="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-full text-sm font-semibold text-on-action transition-all min-h-[44px]"
        style="background-color: var(--color-action);"
      >
        &#9889; Boost This Recipe
      </a>
      <a
        href="/recipe/{publishedNaddr}"
        class="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-full text-sm font-semibold transition-all min-h-[44px]"
        style="border: 1.5px solid var(--color-input-border); color: var(--color-text-primary);"
      >
        View Recipe
      </a>
    </div>
  </div>
{:else}
<form on:submit|preventDefault={publishRecipe} class="flex flex-col max-w-[760px] gap-6">
  <div class="flex justify-between items-center">
    <h1>Create Recipe</h1>
  </div>

  {#if currentDraftId}
    <div class="text-sm text-caption flex items-center gap-2">
      <span>Editing draft</span>
      {#if $draftSyncState.syncAvailable}
        {#if currentDraftSyncStatus === 'synced'}
          <span class="flex items-center gap-1 text-green-500" title="Synced to cloud">
            <CloudCheckIcon size={14} />
            <span>Synced</span>
          </span>
        {:else}
          <span class="flex items-center gap-1 text-caption" title="Saved locally, will sync">
            <CloudArrowUpIcon size={14} />
            <span>Local</span>
          </span>
        {/if}
      {/if}
      <span>•</span>
      <button
        type="button"
        class="underline hover:text-primary cursor-pointer"
        on:click={() => goto('/create')}>Start fresh</button
      >
    </div>
  {/if}

  <div class="flex flex-col gap-2">
    <h3>Title*</h3>
    <span class="text-caption">Remember to make your title unique!</span>
    <input placeholder="Title" bind:value={title} class="input" />
  </div>

  <div class="flex flex-col gap-2">
    <h3>Tags*</h3>
    <span class="text-caption">Select tags that describe your recipe</span>
    <TagsComboBox {selectedTags} />
  </div>

  <div class="flex flex-col gap-2">
    <h3>Brief Summary</h3>
    <textarea
      placeholder="Some brief description of the dish (can be the same as chef's notes)"
      bind:value={summary}
      rows="6"
      class="input"
    />
  </div>

  <div class="flex flex-col gap-2">
    <h3>Chef's Notes</h3>
    <span class="text-caption">Some notes about this recipe. (Markdown is supported)</span>
    <MarkdownEditor
      bind:value={chefsnotes}
      placeholder="Eg. where the recipe is from, or any additional information"
      rows={6}
    />
  </div>

  <div class="flex flex-col gap-4">
    <h3>Details</h3>
    <div class="flex flex-col gap-2">
      <span class="font-bold">Prep Time</span>
      <input placeholder="20 min" bind:value={preptime} class="input" />
    </div>
    <div class="flex flex-col gap-2">
      <span class="font-bold">Cooking Time</span>
      <input placeholder="1 hour and 5 min" bind:value={cooktime} class="input" />
    </div>
    <div class="flex flex-col gap-2">
      <span class="font-bold">Servings (persons)</span>
      <input placeholder="4" bind:value={servings} class="input" />
    </div>
  </div>
  <div class="flex flex-col gap-2">
    <h3>Ingredients*</h3>
    <StringComboBox placeholder={'2 eggs'} selected={ingredientsArray} showIndex={false} />
  </div>
  <div class="flex flex-col gap-2">
    <h3>Directions*</h3>
    <StringComboBox placeholder={'Bake for 30 min'} selected={directionsArray} showIndex={false} />
  </div>
  <div class="flex flex-col gap-2">
    <h3>Photos & Videos*</h3>
    <span class="text-caption">First image will be your cover photo</span>
    <MediaUploader uploadedImages={images} altTexts={imageAlts} />
  </div>

  {#if missingFields.length > 0}
    <p class="text-sm text-caption">
      Still needed: {missingFields.join(', ')}
    </p>
  {/if}

  <!-- The draft status gets its own line: sharing the action row, the
       message appeared and disappeared as drafts auto-saved and squeezed
       the Save Draft button into changing shape. -->
  {#if draftSaveMessage}
    <p
      class="text-sm text-right m-0 {currentDraftSyncStatus === 'synced'
        ? 'text-green-500'
        : currentDraftSyncStatus === 'error'
          ? 'text-yellow-500'
          : currentDraftSyncStatus === 'syncing'
            ? 'text-blue-500'
            : 'text-caption'}"
    >
      {draftSaveMessage}
    </p>
  {/if}

  <div class="flex justify-end items-center gap-2">
    <span
      class={resultMessage.includes('Error')
        ? 'text-[var(--color-danger)]'
        : resultMessage.includes('Success')
          ? 'text-green-500'
          : ''}
    >
      {resultMessage}
      {#if duplicateRecipeHref}<a href={duplicateRecipeHref} class="underline">Open your existing recipe</a>{/if}
    </span>
    <!-- shrink-0 + nowrap: "Save Draft" stays one line whatever text sits
         beside it. The auto-save status used to share this row and squeeze
         the button onto two lines as it came and went; it now has its own
         line above, and the button never shrinks for resultMessage either. -->
    <button
      type="button"
      on:click={handleSaveDraft}
      disabled={isSavingDraft}
      class="flex items-center gap-2 px-4 py-2.5 rounded-full bg-input hover:bg-accent-gray transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shrink-0 whitespace-nowrap"
      title={$draftSyncState.syncAvailable
        ? 'Save draft to local & sync to relays'
        : 'Save draft locally (login with encryption to sync)'}
    >
      {#if isSavingDraft}
        <SpinnerIcon size={18} class="animate-spin" />
        <span>Saving...</span>
      {:else if currentDraftSyncStatus === 'synced'}
        <CloudCheckIcon size={18} class="text-green-500" />
        <span>Save Draft</span>
      {:else if currentDraftSyncStatus === 'error'}
        <WarningIcon size={18} class="text-yellow-500" />
        <span>Save Draft</span>
      {:else if $draftSyncState.syncAvailable}
        <CloudArrowUpIcon size={18} />
        <span>Save Draft</span>
      {:else}
        <FloppyDiskIcon size={18} />
        <span>Save Draft</span>
      {/if}
    </button>
    <Button disabled={disablePublishButton || !canPublish} type="submit">Publish Recipe</Button>
  </div>
</form>
{/if}

<Modal bind:open={showCancelConfirm}>
  <svelte:fragment slot="title">Save draft before leaving?</svelte:fragment>
  <div class="flex flex-col gap-3">
    <p class="text-sm" style="color: var(--color-caption);">
      You have unsaved changes. Save a draft so you can come back to this recipe later.
    </p>
    <div class="flex flex-wrap gap-3 justify-end mt-2">
      <Button primary={false} on:click={() => (showCancelConfirm = false)} disabled={isSavingDraft}>
        Keep editing
      </Button>
      <Button primary={false} on:click={discardDraftAndClose} disabled={isSavingDraft}>
        Discard
      </Button>
      <Button
        on:click={saveDraftAndClose}
        disabled={isSavingDraft}
        class="!bg-action hover:!bg-action-hover"
      >
        {isSavingDraft ? 'Saving...' : 'Save Draft'}
      </Button>
    </div>
  </div>
</Modal>
