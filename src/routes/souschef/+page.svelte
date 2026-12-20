<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { browser } from '$app/environment';
  import { goto } from '$app/navigation';
  import { writable, type Writable } from 'svelte/store';
  import { ndk, userPublickey } from '$lib/nostr';
  import { NDKEvent } from '@nostr-dev-kit/ndk';
  import { Fetch } from 'hurdak';
  import { stripImageExif } from '$lib/imageExif';
  import { saveDraft } from '$lib/draftStore';
  import { findSourceDuplicate } from '$lib/recipeSource';
  import { membershipStatusMap, queueMembershipLookup, type MembershipStatus } from '$lib/stores/membershipStatus';
  import { recipeTags, RECIPE_TAG_PREFIX_NEW, type recipeTagSimple } from '$lib/consts';
  import { createMarkdown, validateMarkdownTemplate } from '$lib/recipeValidator';
  import { addClientTagToEvent } from '$lib/nip89';
  import { recipeAddress, recipeNameTag } from '$lib/recipeAddress';
  import { publishQueue } from '$lib/publishQueue';
  import { nip19 } from 'nostr-tools';
  import {
    ANON_IMPORT_HANDOFF_KEY,
    readImportHandoff,
    writeImportHandoff,
    withSourceAttribution,
    sourceUrl,
    type AnonImportHandoff
  } from '$lib/anonImport';
  import { detectMode } from '$lib/souschefDetect';
  import { signNip98AuthHeader } from '$lib/nip98';
  import type { ExtractErrorCode } from '$lib/extractErrors';
  import Button from '../../components/Button.svelte';
  import TagsComboBox from '../../components/TagsComboBox.svelte';
  import StringComboBox from '../../components/StringComboBox.svelte';
  import MediaUploader from '../../components/MediaUploader.svelte';
  import MarkdownEditor from '../../components/MarkdownEditor.svelte';
  import UploadIcon from 'phosphor-svelte/lib/UploadSimple';
  import SparkleIcon from 'phosphor-svelte/lib/Sparkle';
  import ArrowsClockwiseIcon from 'phosphor-svelte/lib/ArrowsClockwise';
  import WarningIcon from 'phosphor-svelte/lib/Warning';
  import CheckCircleIcon from 'phosphor-svelte/lib/CheckCircle';
  import PencilIcon from 'phosphor-svelte/lib/PencilSimple';
  import ImageIcon from 'phosphor-svelte/lib/Image';
  import FloppyDiskIcon from 'phosphor-svelte/lib/FloppyDisk';

  // Membership gate
  let membershipMap: Record<string, MembershipStatus> = {};
  const unsubMembership = membershipStatusMap.subscribe((v) => { membershipMap = v; });
  $: if ($userPublickey) queueMembershipLookup($userPublickey);
  $: normalizedPk = String($userPublickey || '').trim().toLowerCase();
  $: hasMembership = Boolean(membershipMap[normalizedPk]?.active);

  // State management
  let isLoading = true;
  let errorMessage = '';

  // Anon preview — set when an unauthenticated user arrives via the
  // landing hero with a parsed recipe stashed in sessionStorage.
  // The recipe stays editable; saving or publishing requires sign-in.
  let isAnonPreview = false;
  let anonPreviewSourceUrl = '';
  // Set at the first try to publish, so trying again doesn't make a second recipe.
  let address: string | undefined;
  
  // Input mode — derived from the unified input via `detectMode`
  // (extracted to `$lib/souschefDetect` so it can be unit-tested).
  // The page used to split image / URL / text behind explicit tabs;
  // now a single textarea + drop zone auto-detects from the content.
  // Downstream code (extractRecipe, image rehost) still branches on
  // the mode, so the discriminator survives — it just isn't
  // user-selectable.

  // Unified input state. `textInput` holds either a URL or pasted
  // recipe text; `uploadedImageData` is set on drop/paste/upload.
  let textInput = '';
  let fileInput: HTMLInputElement;
  let isDragging = false;
  let uploadedImageData: string | null = null;
  let uploadedImagePreview: string | null = null;

  // Publishing state
  let isPublishing = false;
  let publishError = '';
  let publishInfo = '';
  let duplicateRecipeHref: string | null = null;

  // Extraction state
  let isExtracting = false;
  let extractionProgress = '';
  let extractionError = '';
  let extractionSuccess = false;
  
  // Extracted recipe data (editable)
  let title = '';
  let images: Writable<string[]> = writable([]);
  let selectedTags: Writable<recipeTagSimple[]> = writable([]);
  let summary = '';
  let chefsnotes = '';
  let preptime = '';
  let cooktime = '';
  let servings = '';
  let ingredientsArray: Writable<string[]> = writable([]);
  let directionsArray: Writable<string[]> = writable([]);
  let additionalMarkdown = '';
  
  onMount(() => {
    if (browser) {
      try {
        const staged = readImportHandoff(sessionStorage);
        if (staged) hydrateFromHandoff(staged, !$userPublickey);
      } catch {
        stageStorageError = 'Allow browser storage to continue reviewing an imported recipe.';
      }
    }
    isLoading = false;
    return () => unsubMembership();
  });

  function hydrateFromHandoff(handoff: AnonImportHandoff, viewOnly: boolean) {
    const recipe = handoff.recipe;
    title = recipe.title || '';
    summary = recipe.summary || '';
    chefsnotes = recipe.chefsnotes || '';
    preptime = recipe.preptime || '';
    cooktime = recipe.cooktime || '';
    servings = recipe.servings || '';
    ingredientsArray.set(recipe.ingredients || []);
    directionsArray.set(recipe.directions || []);

    // Tag matching mirrors the authenticated extractRecipe path so the
    // handoff looks identical to a fresh member extraction.
    const matchedTags: recipeTagSimple[] = [];
    for (const tagName of recipe.tags || []) {
      const normalizedTag = tagName.toLowerCase().trim();
      const existing = recipeTags.find((t) => t.title.toLowerCase() === normalizedTag);
      matchedTags.push(existing ?? { title: tagName });
    }
    selectedTags.set(matchedTags);

    // Anon can't rehost to nostr.build (NIP-98 sign required) — use the
    // raw external URLs as-is. If the user signs in and publishes, the
    // URLs are emitted on the kind:30023 event directly; this matches
    // the existing member-side fallback when rehosting fails.
    if (Array.isArray(recipe.imageUrls) && recipe.imageUrls.length > 0) {
      images.set(recipe.imageUrls);
    }

    anonPreviewSourceUrl = sourceUrl(handoff.sourceUrl);
    additionalMarkdown = handoff.additionalMarkdown || '';
    address = handoff.address;
    stagingActive = true;
    isAnonPreview = viewOnly;
    extractionSuccess = true;
  }

  let stagingActive = false;
  let stageStorageError = '';

  // Persist edits before navigation, including a full page load for authentication.
  $: if (browser && !isLoading && stagingActive && extractionSuccess) {
    let saved = false;
    try { saved = writeImportHandoff(sessionStorage, {
      recipe: { title, summary, chefsnotes, preptime, cooktime, servings,
        ingredients: $ingredientsArray, directions: $directionsArray,
        tags: $selectedTags.map(t => t.title), imageUrls: $images },
      sourceUrl: anonPreviewSourceUrl, additionalMarkdown, address, at: Date.now()
    }); } catch { /* Browser storage can be disabled at the property level. */ }
    stageStorageError = saved ? '' : 'Your edits could not be kept in this tab. Allow browser storage before leaving this page.';
  }
  $: if (isAnonPreview && $userPublickey) isAnonPreview = false;

  function finishStaging() {
    stagingActive = false;
    try { sessionStorage.removeItem(ANON_IMPORT_HANDOFF_KEY); } catch { /* Already saved elsewhere. */ }
  }

  function signInToKeepRecipe() {
    if (stageStorageError) return;
    goto('/login?redirect=/souschef');
  }

  // Image handling
  function handleDrop(e: DragEvent) {
    e.preventDefault();
    isDragging = false;
    if (e.dataTransfer?.files) {
      handleFiles(e.dataTransfer.files);
    }
  }
  
  function handleDragOver(e: DragEvent) {
    e.preventDefault();
    isDragging = true;
  }
  
  function handleDragLeave() {
    isDragging = false;
  }
  
  function handleFileSelect(e: Event) {
    const target = e.target as HTMLInputElement;
    if (target.files) {
      handleFiles(target.files);
    }
  }
  
  async function handleFiles(files: FileList) {
    if (files.length === 0) return;
    await processImageFile(files[0]);
  }

  async function processImageFile(file: File): Promise<void> {
    if (!file.type.startsWith('image/')) {
      extractionError = 'Please upload an image file (JPG, PNG, WEBP, or GIF)';
      return;
    }

    // Check file size (max 20MB for OpenAI)
    if (file.size > 20 * 1024 * 1024) {
      extractionError = 'Image file is too large. Please use an image under 20MB.';
      return;
    }

    // Read as base64. Wrap FileReader's callback API in a Promise so
    // `await processImageFile(...)` actually waits for the read to
    // finish — otherwise the await resolves the instant we call
    // `readAsDataURL`, before `uploadedImageData` is populated.
    await new Promise<void>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => {
        uploadedImageData = reader.result as string;
        uploadedImagePreview = uploadedImageData;
        extractionError = '';
        resolve();
      };
      reader.onerror = () => {
        extractionError = 'Failed to read image file';
        resolve();
      };
      reader.readAsDataURL(file);
    });
  }

  // Paste handler — intercept image clipboard items and route them
  // through the same upload path so users can paste a screenshot
  // directly. Plain text/URL paste falls through to the textarea.
  function handlePaste(e: ClipboardEvent) {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          void processImageFile(file);
          return;
        }
      }
    }
  }

  function removeImage() {
    uploadedImageData = null;
    uploadedImagePreview = null;
    // Clear the file input value so picking the same file again
    // re-fires `change`. Browsers don't fire `change` when the new
    // FileList matches the prior one.
    if (fileInput) fileInput.value = '';
  }
  
  // Detection runs live on input/drop/paste. Text mode requires ≥30
  // chars to avoid flickering between `null` and `text` on every
  // keystroke; the threshold is enforced inside detectMode().
  // TODO(analytics): emit `sous_chef_mode_detected({mode})` when
  // detectedMode flips from null → a real mode.
  $: detectedMode = detectMode(textInput, !!uploadedImageData);
  $: canExtract = detectedMode !== null;

  // Upload image to nostr.build
  async function uploadToNostrBuild(file: File): Promise<string | null> {
    const sanitized = await stripImageExif(file);
    const body = new FormData();
    body.append('file[]', sanitized);
    
    const url = 'https://nostr.build/api/v2/upload/files';
    const template = new NDKEvent($ndk);
    template.kind = 27235;
    template.created_at = Math.floor(Date.now() / 1000);
    template.content = '';
    template.tags = [
      ['u', url],
      ['method', 'POST']
    ];

    await template.sign();
    
    const authEvent = {
      id: template.id,
      pubkey: template.pubkey,
      created_at: template.created_at,
      kind: template.kind,
      tags: template.tags,
      content: template.content,
      sig: template.sig
    };

    try {
      const result = await Fetch.fetchJson(url, {
        body,
        method: 'POST',
        headers: {
          Authorization: `Nostr ${btoa(JSON.stringify(authEvent))}`
        }
      });
      
      if (result && result.data && result.data[0]?.url) {
        return result.data[0].url;
      }
    } catch (error) {
      console.error('Upload failed:', error);
    }
    return null;
  }
  
  // Convert base64 to File
  function base64ToFile(base64: string, filename: string): File {
    const arr = base64.split(',');
    const mime = arr[0].match(/:(.*?);/)?.[1] || 'image/jpeg';
    const bstr = atob(arr[1]);
    let n = bstr.length;
    const u8arr = new Uint8Array(n);
    while (n--) {
      u8arr[n] = bstr.charCodeAt(n);
    }
    return new File([u8arr], filename, { type: mime });
  }
  
  // Re-host an external image URL to nostr.build
  async function rehostImage(imageUrl: string): Promise<string | null> {
    try {
      const response = await fetch(imageUrl);
      if (!response.ok) return null;
      
      const blob = await response.blob();
      const file = new File([blob], 'recipe-image.jpg', { type: blob.type || 'image/jpeg' });
      return await uploadToNostrBuild(file);
    } catch (error) {
      console.error('Failed to rehost image:', error);
      return null;
    }
  }
  
  // Signed-in-audience copy per server error code. The server's `error`
  // string is an audience-neutral fallback; this page owns its own
  // wording (the user is on Sous Chef already, so blocked-site recovery
  // points at pasting the recipe text right here).
  const EXTRACT_CODE_COPY: Partial<Record<ExtractErrorCode, string>> = {
    INVALID_REQUEST: 'Something went wrong with that request. Refresh the page and try again.',
    INVALID_URL: 'That doesn’t look like a working link. Check the URL and try again.',
    UNSUPPORTED_URL: 'We can only import from public websites. Check the link and try again.',
    TEXT_TOO_LONG:
      'That’s more text than we can read at once — trim it down to just the recipe and try again.',
    SOURCE_BLOCKED:
      'That site blocks automatic imports. Copy the recipe text from the page and paste it here instead.',
    SOURCE_NOT_FOUND:
      'We couldn’t find a recipe page at that link. It may have moved — double-check the URL.',
    SOURCE_UNAVAILABLE: 'That site isn’t responding right now. Give it a few minutes and try again.',
    SOURCE_TOO_LARGE:
      'That page is too big for us to read. Try the recipe’s print-friendly page, or paste the recipe text here instead.',
    TOO_MANY_REDIRECTS:
      'That link kept redirecting without landing on a recipe. Copy the address directly from the recipe page and try again.',
    AI_UNAVAILABLE: 'Our recipe assistant is temporarily unavailable — try again in a minute.',
    INTERNAL: 'Something went wrong on our end. Try again in a bit.'
  };

  // Extract recipe (requires login; redirect so reviewer can see upload UI first)
  async function extractRecipe() {
    if (!$userPublickey) {
      goto('/login?redirect=/souschef');
      return;
    }
    // Snapshot the detected mode so async awaits below see a stable
    // discriminator even if textInput were to change mid-flight. (The
    // textarea is disabled during isExtracting, so this is belt+
    // suspenders — but cheap belt+suspenders.)
    const mode = detectedMode;
    if (!mode || isExtracting) return;

    // Non-member upsell: image/text are gated. The button stays
    // visually enabled and the click itself is the conversion event
    // — we redirect to /membership without calling the import API.
    if (!hasMembership && (mode === 'text' || mode === 'image')) {
      // TODO(analytics): emit `sous_chef_upsell_triggered` with { mode }
      goto('/membership');
      return;
    }

    isExtracting = true;
    extractionError = '';
    extractionProgress = 'Analyzing content...';

    try {
      const requestBody: any = {
        type: mode,
        pubkey: $userPublickey
      };

      if (mode === 'image') {
        requestBody.imageData = uploadedImageData;
        extractionProgress = 'Extracting recipe from image...';
      } else if (mode === 'text') {
        requestBody.textData = textInput.trim();
        extractionProgress = 'Formatting your recipe...';
      } else {
        requestBody.url = textInput.trim();
        extractionProgress = 'Fetching and extracting recipe from URL...';
      }

      const bodyString = JSON.stringify(requestBody);
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };

      if (mode === 'image' || mode === 'text') {
        headers.Authorization = await signNip98AuthHeader($ndk, {
          method: 'POST',
          url: `${location.origin}/api/extract-recipe`,
          bodyString
        });
      }

      const response = await fetch('/api/extract-recipe', {
        method: 'POST',
        headers,
        body: bodyString
      });

      const data = await response.json();

      if (!response.ok || !data.success) {
        // Prefer our own copy for known codes; fall back to the
        // server's neutral string for codes this build doesn't know.
        const mapped =
          typeof data?.code === 'string' ? EXTRACT_CODE_COPY[data.code as ExtractErrorCode] : undefined;
        extractionError = response.status === 429
          ? 'You have reached the import limit. Please try again later.'
          : mapped || EXTRACT_CODE_COPY.INTERNAL!;
        return;
      }

      // Populate the form with extracted data
      const recipe = data.recipe;
      title = recipe.title || '';
      summary = recipe.summary || '';
      chefsnotes = recipe.chefsnotes || '';
      preptime = recipe.preptime || '';
      cooktime = recipe.cooktime || '';
      servings = recipe.servings || '';
      ingredientsArray.set(recipe.ingredients || []);
      directionsArray.set(recipe.directions || []);

      // Match tags to existing tags
      const matchedTags: recipeTagSimple[] = [];
      for (const tagName of recipe.tags || []) {
        const normalizedTag = tagName.toLowerCase().trim();
        const existingTag = recipeTags.find(t =>
          t.title.toLowerCase() === normalizedTag
        );
        if (existingTag) {
          matchedTags.push(existingTag);
        } else {
          matchedTags.push({ title: tagName });
        }
      }
      selectedTags.set(matchedTags);

      // Handle image upload/rehosting
      const uploadedUrls: string[] = [];

      if (mode === 'image' && uploadedImageData) {
        // Upload the user's image to nostr.build
        extractionProgress = 'Uploading image to nostr.build...';
        const file = base64ToFile(uploadedImageData, 'recipe-image.jpg');
        const uploadedUrl = await uploadToNostrBuild(file);
        if (uploadedUrl) {
          uploadedUrls.push(uploadedUrl);
        }
      } else if (mode === 'url' && recipe.imageUrls && recipe.imageUrls.length > 0) {
        // Rehost the first image from the URL to nostr.build
        extractionProgress = 'Downloading and uploading recipe image...';
        const firstImageUrl = recipe.imageUrls[0];
        const rehostedUrl = await rehostImage(firstImageUrl);
        if (rehostedUrl) {
          uploadedUrls.push(rehostedUrl);
        } else {
          // If rehosting fails, try to use the original URL directly
          // (some sites block this, but it's worth trying)
          uploadedUrls.push(firstImageUrl);
        }
      }
      
      // Set the images
      if (uploadedUrls.length > 0) {
        images.set(uploadedUrls);
      }
      
      anonPreviewSourceUrl = mode === 'url' ? sourceUrl(textInput.trim()) : '';
      address = undefined;
      stagingActive = !!anonPreviewSourceUrl;
      extractionSuccess = true;
      extractionProgress = '';
      
    } catch (err) {
      extractionError = EXTRACT_CODE_COPY.SOURCE_UNAVAILABLE!;
      extractionProgress = '';
    } finally {
      isExtracting = false;
    }
  }
  
  // Save as draft and navigate to drafts page
  function saveDraftOnly() {
    if (!$userPublickey) {
      goto('/login?redirect=/souschef');
      return;
    }
    const draftData = {
      title,
      images: $images,
      tags: $selectedTags,
      summary,
      chefsnotes,
      preptime,
      cooktime,
      servings,
      ingredients: $ingredientsArray,
      directions: $directionsArray,
      additionalMarkdown: withSourceAttribution(additionalMarkdown, anonPreviewSourceUrl),
      sourceUrl: anonPreviewSourceUrl || undefined,
      address
    };
    
    const saved = saveDraft(draftData);
    if (!saved.draftId) return;
    // Keep the staged copy as a recovery path if local draft storage fails.
    
    // Navigate to user's drafts tab
    if ($userPublickey) {
      goto(`/user/${nip19.npubEncode($userPublickey)}/drafts`);
    }
  }
  
  // Publish recipe directly to relays
  async function publishRecipe() {
    if (!$userPublickey) {
      goto('/login?redirect=/souschef');
      return;
    }

    if (!title || $images.length === 0 || $selectedTags.length === 0 || $ingredientsArray.length === 0 || $directionsArray.length === 0) {
      publishError = 'Please fill in all required fields (title, tags, ingredients, directions) and add at least one image.';
      return;
    }

    isPublishing = true;
    publishError = '';
    publishInfo = '';

    try {
      const place = recipeAddress(address, $userPublickey, title);
      address = place.address;
      duplicateRecipeHref = await findSourceDuplicate(
        $ndk,
        $userPublickey,
        anonPreviewSourceUrl,
        place.identifier
      );
      if (duplicateRecipeHref) {
        publishError = 'You have already published a recipe from this link. Open it below; your edits here are still saved.';
        isPublishing = false;
        return;
      }
      // Format ingredients/directions into markdown strings
      let ingredients = '';
      $ingredientsArray.forEach((e) => {
        ingredients += `- ${e}\n`;
      });
      let directions = '';
      let i = 0;
      $directionsArray.forEach((e) => {
        i++;
        directions += `${i}. ${e}\n`;
      });

      const md = createMarkdown(
        chefsnotes,
        preptime,
        cooktime,
        servings,
        ingredients,
        directions,
        withSourceAttribution(additionalMarkdown, anonPreviewSourceUrl)
      );
      const va = validateMarkdownTemplate(md);
      if (typeof va === 'string') {
        publishError = va;
        isPublishing = false;
        return;
      }

      const event = new NDKEvent($ndk);
      event.kind = 30023;
      event.content = md;
      event.tags.push(['d', place.identifier]);
      event.tags.push(['title', title]);
      if (anonPreviewSourceUrl) event.tags.push(['r', anonPreviewSourceUrl]);
      event.tags.push(['t', RECIPE_TAG_PREFIX_NEW]);
      event.tags.push(recipeNameTag(place.identifier));
      if (summary !== '') {
        event.tags.push(['summary', summary]);
      }
      for (let j = 0; j < $images.length; j++) {
        event.tags.push(['image', $images[j]]);
      }
      $selectedTags.forEach((t) => {
        if (t.title) {
          event.tags.push([
            't',
            `${RECIPE_TAG_PREFIX_NEW}-${t.title.toLowerCase().replaceAll(' ', '-')}`
          ]);
        }
      });

      addClientTagToEvent(event);

      // Publish via publishQueue (same path as /create).
      //
      // Deliberate behavior change vs bare event.publish(): NDK's outbox
      // model routes writes to the author's NIP-65 write relays. The queue
      // fans out to the pool (+ pantry for kind 30023) and persists an
      // IndexedDB retry if relays flake — more reliable for imports.
      const publishResult = await publishQueue.publishWithRetry(event, 'all');
      if (!publishResult.success && !publishResult.queued) {
        throw new Error(publishResult.error || 'Publish failed');
      }

      // Queued for retry — surface honestly and stay put. The recipe may
      // not be fetchable yet (same honesty as /create's queued message;
      // we skip redirect so /recipe/<naddr> doesn't 404).
      if (publishResult.queued) {
        publishInfo =
          'Publish queued. Your recipe will be published as soon as relays are reachable.';
        isPublishing = false;
        return;
      }

      const recipePubkey = event.pubkey || $userPublickey;
      if (!recipePubkey) {
        throw new Error('Unable to determine author pubkey for recipe address');
      }

      const naddr = nip19.naddrEncode({
        identifier: place.identifier,
        pubkey: recipePubkey,
        kind: 30023
      });

      finishStaging();
      goto(`/recipe/${naddr}`);
    } catch (err) {
      console.error('Error publishing recipe:', err);
      publishError = 'Your recipe could not be published. Your edits are still here; please try again.';
      isPublishing = false;
    }
  }
  
  const stopWatching = publishQueue.onRecipeGaveUp((gaveUp) => {
    if (!publishInfo || gaveUp !== address) return;
    publishInfo = '';
    publishError = "We couldn't confirm that your recipe was sent. Your edits are still here.";
  });
  onDestroy(stopWatching);

  // Cancel and go back
  function handleCancel() {
    goto('/');
  }
  
  // Check if form has data
  $: hasFormData = title || $ingredientsArray.length > 0 || $directionsArray.length > 0;
</script>

<svelte:head>
  <title>Sous Chef - zap.cooking</title>
</svelte:head>

<!-- Inherit the selected site palette; tool workflows and layout stay independent of style. -->
<div class="flex flex-col max-w-[760px] mx-auto gap-6 pb-8">
  <!-- Header -->
  <div class="flex flex-col gap-2">
    <div class="flex items-center gap-3">
      <SparkleIcon size={32} class="text-primary" weight="fill" />
      <h1>Sous Chef</h1>
    </div>
    <p class="text-caption">
      Turn photos, links, or pasted text into ready-to-post recipes.
    </p>
    <p class="text-caption">
      A little extra help in the kitchen.
    </p>
  </div>

  {#if isLoading}
    <!-- Loading state -->
    <div class="flex flex-col items-center justify-center py-16 gap-4">
      <ArrowsClockwiseIcon size={48} class="animate-spin text-primary" />
      <p class="text-caption">Checking membership status...</p>
    </div>
  {:else}
    {#if $userPublickey && !hasMembership && !isAnonPreview && !extractionSuccess
         && (detectedMode === 'text' || detectedMode === 'image')}
      <!-- Contextual upgrade nudge — only renders when the unified
           input has detected a gated mode (image or text). URL is free
           for everyone, so the banner stays hidden in that case and
           when the input is empty. The CTA copy says "Cook+ and above"
           because the server gate is `hasActiveMembership` (any tier),
           not specifically Pro Kitchen.
           TODO(tier-consolidation): when Cook+ is removed in the
           planned single-tier consolidation, rewrite this copy to
           "members" and revisit whether the gate should narrow then. -->
      <div class="flex items-start gap-3 p-4 rounded-xl" style="background-color: color-mix(in srgb, var(--color-primary) 8%, transparent); border: 1px solid color-mix(in srgb, var(--color-primary) 25%, transparent);">
        <SparkleIcon size={22} class="text-primary flex-shrink-0 mt-0.5" weight="fill" />
        <div class="flex-1">
          <p class="text-sm">
            <span class="font-semibold" style="color: var(--color-primary);">URL imports are on us.</span>
            Image and text imports are a Cook+ and above feature.
            <button type="button" class="underline" on:click={() => goto('/membership')}>Unlock Cook+</button>.
          </p>
        </div>
      </div>
    {/if}
    <!-- Has membership - show extraction UI -->
    
    {#if !extractionSuccess}
      <!-- Unified input — auto-detects URL / image / text. Mode is
           derived from the textarea + uploadedImageData; explicit tabs
           were removed in the souschef/consolidate refactor. -->
      <div class="flex flex-col gap-4">
        <!-- Hidden file input — triggered by the toolbar "Upload image"
             button or programmatically on keyboard fallback. -->
        <input
          bind:this={fileInput}
          type="file"
          accept="image/jpeg,image/png,image/webp,image/gif"
          class="hidden"
          on:change={handleFileSelect}
        />

        {#if uploadedImagePreview}
          <!-- Image-mode preview. The textarea is intentionally hidden
               while an image is staged — one mode at a time. -->
          <div class="relative rounded-xl overflow-hidden">
            <img
              src={uploadedImagePreview}
              alt="Recipe to extract"
              class="w-full max-h-[400px] object-contain bg-input"
            />
            <button
              type="button"
              aria-label="Remove image"
              class="absolute top-3 right-3 bg-black/60 hover:bg-red-500 text-white rounded-full p-2 transition-all cursor-pointer"
              on:click={removeImage}
            >
              <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="18" y1="6" x2="6" y2="18"></line>
                <line x1="6" y1="6" x2="18" y2="18"></line>
              </svg>
            </button>
          </div>
        {:else}
          <!-- Unified textarea + drop zone. The whole container is the
               drop target so users can drop anywhere; paste of an image
               from the clipboard is intercepted in handlePaste. -->
          <div
            class="relative flex flex-col rounded-xl border-2 border-dashed transition-all duration-200"
            class:border-primary={isDragging}
            style="border-color: {isDragging ? 'var(--color-primary)' : 'var(--color-input-border)'}; background-color: var(--color-input-bg)"
            role="group"
            aria-label="Recipe input. Paste a URL, paste recipe text, or drop a photo."
            on:drop={handleDrop}
            on:dragover={handleDragOver}
            on:dragleave={handleDragLeave}
          >
            <textarea
              id="souschef-input"
              aria-label="Recipe input. Paste a URL, paste recipe text, or drop a photo."
              bind:value={textInput}
              on:paste={handlePaste}
              placeholder="Paste a recipe URL, paste recipe text, or drop a photo…"
              rows="8"
              class="w-full bg-transparent border-0 p-4 resize-none focus:outline-none focus:ring-0 text-base"
              disabled={isExtracting}
            />
            <div class="flex items-center justify-end gap-3 px-4 py-2 border-t" style="border-color: var(--color-input-border)">
              <button
                type="button"
                class="inline-flex items-center gap-1.5 text-sm font-medium text-caption hover:text-primary transition-colors"
                on:click={() => fileInput.click()}
                disabled={isExtracting}
              >
                <UploadIcon size={16} />
                Upload image
              </button>
            </div>
          </div>
        {/if}

        <!-- Error message -->
        {#if extractionError}
          <div class="flex items-start gap-3 p-4 rounded-xl bg-red-500/10 border border-red-500/20">
            <WarningIcon size={20} class="text-[var(--color-danger)] flex-shrink-0 mt-0.5" />
            <p class="text-sm text-[var(--color-danger)]">{extractionError}</p>
          </div>
        {/if}
        
        <!-- Extract Button -->
        {#if !$userPublickey}
          <p class="text-sm text-caption mb-2">Sign in to extract and save this recipe.</p>
        {/if}
        <Button 
          disabled={!canExtract || isExtracting}
          on:click={extractRecipe}
        >
          {#if isExtracting}
            <ArrowsClockwiseIcon size={18} class="animate-spin" />
            {extractionProgress}
          {:else if $userPublickey}
            🤖 Get Recipe
          {:else}
            Sign in to get recipe
          {/if}
        </Button>
      </div>
    {:else}
      <!-- Extraction Success - Show Editor -->
      <div class="flex flex-col gap-6">
        {#if isAnonPreview}
          <!-- Anon-preview banner (via landing hero handoff) -->
          <div class="flex items-start gap-3 p-4 rounded-xl" style="background-color: color-mix(in srgb, var(--color-primary) 8%, transparent); border: 1px solid color-mix(in srgb, var(--color-primary) 25%, transparent);">
            <SparkleIcon size={24} class="text-primary flex-shrink-0 mt-0.5" weight="fill" />
            <div class="flex-1">
              <p class="font-semibold" style="color: var(--color-primary);">Recipe imported — sign in to save or publish</p>
              <p class="text-sm text-caption mt-1">
                {#if anonPreviewSourceUrl}
                  Parsed from <span class="font-mono text-xs break-all">{anonPreviewSourceUrl}</span>.
                {/if}
                You can review the details below. Edit anything below. Sign in when you are ready to save a draft or explicitly publish.
              </p>
            </div>
          </div>
        {:else}
          <!-- Success Banner -->
          <div class="flex items-center gap-3 p-4 rounded-xl bg-green-500/10 border border-green-500/20">
            <CheckCircleIcon size={24} class="text-green-500" weight="fill" />
            <div class="flex-1">
              <p class="font-semibold text-green-600 dark:text-green-400">Recipe Extracted Successfully!</p>
              <p class="text-sm text-caption">
                Review and edit the details below, then choose an action.
                {#if $images.length > 0}
                  <span class="inline-flex items-center gap-1 ml-1">
                    <ImageIcon size={14} class="text-green-500" />
                    <span class="text-green-600 dark:text-green-400">Image ready!</span>
                  </span>
                {/if}
              </p>
            </div>
          </div>
        {/if}
        
        {#if stageStorageError}<p role="alert" class="text-[var(--color-danger)]">{stageStorageError}</p>{/if}
        {#if anonPreviewSourceUrl && !isAnonPreview}
          <p class="text-sm text-caption">Original recipe: <a href={anonPreviewSourceUrl} target="_blank" rel="noopener noreferrer">{anonPreviewSourceUrl}</a></p>
        {/if}
        <!-- Recipe Form -->
        <div class="flex flex-col gap-6">
          <!-- Title -->
          <div class="flex flex-col gap-2">
            <h3>Title*</h3>
            <input placeholder="Recipe title" bind:value={title} class="input" />
          </div>
          
          <!-- Tags -->
          <div class="flex flex-col gap-2">
            <h3>Tags</h3>
            <span class="text-caption text-sm">Edit or add tags that describe your recipe</span>
            <TagsComboBox {selectedTags} />
          </div>
          
          <!-- Summary -->
          <div class="flex flex-col gap-2">
            <h3>Brief Summary</h3>
            <textarea
              placeholder="Brief description of the dish"
              bind:value={summary}
              rows="3"
              class="input"

            />
          </div>
          
          <!-- Chef's Notes -->
          <div class="flex flex-col gap-2">
            <h3>Chef's Notes</h3>
            <MarkdownEditor
              bind:value={chefsnotes}
              placeholder="Notes about this recipe"
              rows={4}
            />
          </div>
          
          <!-- Details -->
          <div class="flex flex-col gap-4">
            <h3>Details</h3>
            <div class="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div class="flex flex-col gap-2">
                <span class="text-sm font-medium">Prep Time</span>
                <input placeholder="20 min" bind:value={preptime} class="input" />
              </div>
              <div class="flex flex-col gap-2">
                <span class="text-sm font-medium">Cook Time</span>
                <input placeholder="1 hour" bind:value={cooktime} class="input" />
              </div>
              <div class="flex flex-col gap-2">
                <span class="text-sm font-medium">Servings</span>
                <input placeholder="4" bind:value={servings} class="input" />
              </div>
            </div>
          </div>
          
          <!-- Ingredients -->
          <div class="flex flex-col gap-2">
            <h3>Ingredients*</h3>
            <StringComboBox placeholder="Add ingredient..." selected={ingredientsArray} showIndex={false} />
          </div>
          
          <!-- Directions -->
          <div class="flex flex-col gap-2">
            <h3>Directions*</h3>
            <StringComboBox placeholder="Add step..." selected={directionsArray} showIndex={false} />
          </div>
          
          <!-- Photos -->
          <div class="flex flex-col gap-2">
            <h3>Photos & Videos{#if $images.length > 0}<span class="text-green-500 ml-2 text-sm font-normal">({$images.length} added)</span>{/if}</h3>
            <span class="text-caption text-sm">
              {#if $images.length > 0}
                Image extracted and uploaded! Add more or rearrange below.
              {:else}
                Add images before publishing. First image will be your cover.
              {/if}
            </span>
            <MediaUploader uploadedImages={images} />
          </div>
        </div>
        
        <!-- Action Buttons -->
        <div class="flex flex-col gap-5 pt-6">
          {#if publishError}
            <div class="flex items-start gap-3 p-4 rounded-xl bg-red-500/10 border border-red-500/20">
              <WarningIcon size={20} class="text-[var(--color-danger)] flex-shrink-0 mt-0.5" />
              <div><p role="alert" class="text-sm text-[var(--color-danger)]">{publishError}</p>{#if duplicateRecipeHref}<a class="underline" href={duplicateRecipeHref}>Open your existing recipe</a>{/if}</div>
            </div>
          {/if}

          {#if publishInfo}
            <div class="flex items-start gap-3 p-4 rounded-xl bg-green-500/10 border border-green-500/20">
              <CheckCircleIcon size={20} class="text-green-500 flex-shrink-0 mt-0.5" />
              <p class="text-sm text-green-600 dark:text-green-400">{publishInfo}</p>
            </div>
          {/if}

          {#if isAnonPreview}
            <!-- Staged edits remain in sessionStorage through sign-in. -->
            <button
              type="button"
              on:click={signInToKeepRecipe}
              disabled={!!stageStorageError}
              class="w-full flex items-center justify-center gap-2 px-6 py-3 rounded-full font-semibold transition-all"
              style="background: linear-gradient(135deg, var(--color-action), var(--color-action)); color: var(--color-on-action); box-shadow: 0 2px 8px color-mix(in srgb, var(--color-primary) 30%, transparent);"
            >
              <SparkleIcon size={18} weight="fill" />
              Sign in to save or publish
            </button>
            <p class="text-xs text-caption text-center">
              No account? You can create one in a few seconds — no email required.
            </p>
          {:else}
          <!-- Primary: Publish Recipe -->
          <button
            type="button"
            on:click={publishRecipe}
            disabled={isPublishing || !title || $images.length === 0 || $selectedTags.length === 0 || $ingredientsArray.length === 0 || $directionsArray.length === 0}
            class="w-full flex items-center justify-center gap-2 px-6 py-3 rounded-full font-semibold transition-all disabled:opacity-50 disabled:cursor-not-allowed"
            style="background: linear-gradient(135deg, var(--color-action), var(--color-action)); color: var(--color-on-action); box-shadow: 0 2px 8px color-mix(in srgb, var(--color-primary) 30%, transparent);"
            class:hover:shadow-lg={!isPublishing && title && $images.length > 0 && $selectedTags.length > 0 && $ingredientsArray.length > 0 && $directionsArray.length > 0}
          >
            {#if isPublishing}
              <ArrowsClockwiseIcon size={18} class="animate-spin" />
              Publishing...
            {:else}
              <PencilIcon size={18} weight="bold" />
              Publish Recipe
            {/if}
          </button>
          
          <!-- Secondary: Save Draft -->
          <button
            type="button"
            on:click={saveDraftOnly}
            disabled={!title || $ingredientsArray.length === 0 || $directionsArray.length === 0}
            class="w-full flex items-center justify-center gap-2 px-6 py-3 rounded-full font-semibold transition-all border-2 disabled:opacity-50 disabled:cursor-not-allowed"
            style="border-color: var(--color-input-border); color: var(--color-text-primary); background-color: transparent;"
            class:hover:bg-input={title && $ingredientsArray.length > 0 && $directionsArray.length > 0}
          >
            <FloppyDiskIcon size={18} />
            Save Draft
          </button>
          
          <!-- Tertiary: Cancel -->
          <button
            type="button"
            on:click={handleCancel}
            class="w-full flex items-center justify-center gap-1.5 py-2 text-sm font-medium transition-colors hover:opacity-70"
            style="color: var(--color-text-secondary);"
          >
            Cancel
          </button>
          {/if}
        </div>
      </div>
    {/if}
  {/if}
</div>
