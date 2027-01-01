<script lang="ts">
  /**
   * Cheffy messenger — the responsive assistant surface.
   *
   *  - < 640px  : full-screen bottom sheet (rounded top, drag handle)
   *  - 640–1024 : centered modal, max ~640px
   *  - ≥ 1024px : bottom-right floating panel, page stays interactive
   *
   * Mobile / tablet are modal (backdrop + scroll lock + focus trap);
   * desktop is a non-modal panel so the page behind stays usable. The
   * software keyboard is handled with the VisualViewport API so the
   * composer is never covered.
   */
  import { onMount, onDestroy, tick } from 'svelte';
  import { get } from 'svelte/store';
  import { browser } from '$app/environment';
  import { goto } from '$app/navigation';
  import { ndk, userPublickey } from '$lib/nostr';
  import { getAuthManager } from '$lib/authManager';
  import { requireAuth } from '$lib/auth/requireAuth';
  import { loginOverlayOpen } from '$lib/stores/loginOverlay';
  import {
    membershipStatusMap,
    queueMembershipLookup,
    type MembershipStatus
  } from '$lib/stores/membershipStatus';
  import { parseMarkdown, parseRecipeAnswerMarkdown, mentionNamesVersion } from '$lib/parser';
  import { PROMPT_PLACEHOLDERS, SCAN_ERROR_LINE } from '$lib/cheffy';
  import {
    buildRecipePrivacyDisclosure,
    formatRecipeChipMeta
  } from '$lib/cheffyRecipeContext';
  import { fileToBase64, preparePhoto } from '$lib/photoAsk';
  import { scanFridgePhoto } from '$lib/photoScan';
  import {
    cheffyOpen,
    cheffyThread,
    cheffyMemoryChange,
    cheffyAttachedRecipe,
    cheffyPendingSignInRecipe,
    cheffyLoading,
    cheffyDraft,
    cheffyAnnounce,
    cheffyExperienceMode,
    cheffyExperienceUsed,
    cheffyExperienceCount,
    cheffyTrialStatus,
    refreshCheffyTrial,
    cheffyConversion,
    sendCheffy,
    chatInsteadOfPlanDraft,
    askCheffyAboutPhoto,
    retryCheffy,
    startOverCheffy,
    closeCheffy,
    detachCheffyRecipe,
    completePendingRecipeSignIn
  } from '$lib/stores/cheffyChat';
  import { CHEFFY_TRIAL_LIMIT, CHEFFY_TRIAL_PROMPT_CHARS } from '$lib/cheffyTrial';
  import CheffyAvatar from './CheffyAvatar.svelte';
  import CheffyRecipeCard from './CheffyRecipeCard.svelte';
  import CheffySuggestionChips, {
    STARTER_SUGGESTIONS,
    CONTEXT_RECIPE,
    CONTEXT_GENERAL,
    PHOTO_ASK_SUGGESTIONS,
    RECIPE_STEP_STARTERS,
    RECIPE_PAGE_STARTERS,
    type CheffySuggestion
  } from './CheffySuggestionChips.svelte';
  import XIcon from 'phosphor-svelte/lib/X';
  import CaretDownIcon from 'phosphor-svelte/lib/CaretDown';
  import DotsThreeIcon from 'phosphor-svelte/lib/DotsThreeOutline';
  import PaperclipIcon from 'phosphor-svelte/lib/Paperclip';
  import PaperPlaneIcon from 'phosphor-svelte/lib/PaperPlaneTilt';
  import WarningIcon from 'phosphor-svelte/lib/Warning';
  import RefreshIcon from './icons/RefreshIcon.svelte';
  import CameraIcon from 'phosphor-svelte/lib/Camera';
  import ImageIcon from 'phosphor-svelte/lib/Image';
  import LinkIcon from 'phosphor-svelte/lib/LinkSimple';
  import ClipboardIcon from 'phosphor-svelte/lib/ClipboardText';
  import ScanIcon from 'phosphor-svelte/lib/Scan';
  import CheffyProfileControl from './kitchenProfile/CheffyProfileControl.svelte';
  import CheffyRememberCard from './kitchenProfile/CheffyRememberCard.svelte';
  import CheffyMemoryNotice from './kitchenProfile/CheffyMemoryNotice.svelte';
  import { earlierRequests } from '$lib/kitchenProfile/cheffy';
  import { hasHeldCheffyMessage } from '$lib/cheffyHeldMessage';
  import { lockedVaultPubkey } from '$lib/auth/lockedVault';
  import ContinueAsChip from './ContinueAsChip.svelte';
  import KetoDraftHandoffCard from './kitchenProfile/KetoDraftHandoffCard.svelte';

  // ── Membership / sign-in gating (mirrors the /cheffy page) ──────
  let membershipMap: Record<string, MembershipStatus> = {};
  const unsub = membershipStatusMap.subscribe((v) => (membershipMap = v));
  $: if ($userPublickey) queueMembershipLookup($userPublickey);
  $: normalizedPk = String($userPublickey || '')
    .trim()
    .toLowerCase();
  $: signedIn = $userPublickey !== '';
  $: hasMembership = Boolean(membershipMap[normalizedPk]?.active);

  // The server's account ledger owns the trial allowance.
  $: inExperience = signedIn && !hasMembership;
  $: if (inExperience && !$cheffyExperienceMode) cheffyExperienceMode.set(true);
  $: if ($cheffyOpen && inExperience && $cheffyTrialStatus === 'idle') void refreshCheffyTrial();
  $: if (hasMembership && ($cheffyConversion !== null || $cheffyExperienceMode)) {
    cheffyConversion.set(null);
    cheffyExperienceMode.set(false);
  }
  $: if ($cheffyOpen && inExperience && $cheffyExperienceUsed && !$cheffyConversion)
    cheffyConversion.set('used');
  $: showSignInGate = !signedIn;
  $: showTrialLoading = inExperience && $cheffyTrialStatus !== 'ready';

  function convUnlockKitchenPlus() {
    closeCheffy();
    goto('/membership');
  }
  function convKeepExploring() {
    closeCheffy();
  }

  let recipeSignInBusy = false;
  async function signInForRecipe() {
    if (recipeSignInBusy) return;
    recipeSignInBusy = true;
    try {
      const ok = await requireAuth({
        kind: 'cheffy',
        reason: 'Sign in to ask about this recipe'
      });
      if (!ok) {
        // Cancelled sign-in: leave them on the same step, still signed out.
        closeCheffy();
        return;
      }
      const account = get(userPublickey) || getAuthManager()?.getState()?.publicKey || '';
      if (account) {
        completePendingRecipeSignIn(account);
      }
    } finally {
      recipeSignInBusy = false;
    }
  }

  // ── Attached recipe state ──────────────────────────────────────
  $: attachedRecipe = $cheffyAttachedRecipe;
  $: hasAttachedRecipe = attachedRecipe !== null;
  $: recipeWillSend = Boolean(
    attachedRecipe && !attachedRecipe.tooLong && attachedRecipe.context && attachedPhoto === null
  );
  $: recipeHasServings = Boolean(recipeWillSend && attachedRecipe?.servings !== undefined);
  $: recipeChipMeta = attachedRecipe
    ? formatRecipeChipMeta({
        activeStep: attachedRecipe.activeStep,
        totalSteps: attachedRecipe.totalSteps,
        servings: attachedRecipe.servings
      })
    : '';
  $: recipeDisclosure =
    recipeWillSend && attachedRecipe
      ? buildRecipePrivacyDisclosure({
          hasStep: attachedRecipe.activeStep !== undefined,
          hasServings: attachedRecipe.servings !== undefined
        })
      : '';
  $: recipeStarters =
    attachedRecipe?.activeStep !== undefined ? RECIPE_STEP_STARTERS : RECIPE_PAGE_STARTERS;
  $: showRecipeStarters = Boolean(
    recipeWillSend && attachedRecipe && !attachedRecipe.hasAskedAboutThisRecipe && !$cheffyConversion
  );
  $: composerDescribedBy = recipeWillSend
    ? 'cheffy-recipe-chip-summary cheffy-recipe-disclosure'
    : hasAttachedRecipe
      ? 'cheffy-recipe-chip-summary'
      : undefined;

  // ── Layout mode ────────────────────────────────────────────────
  let isDesktop1024 = browser ? window.matchMedia('(min-width: 1024px)').matches : false;
  let isDesktop1280 = browser ? window.matchMedia('(min-width: 1280px)').matches : false;
  let viewportHeight = browser ? (window.visualViewport?.height ?? window.innerHeight) : 900;
  // Use the ≥1280px docked breakpoint both when a recipe is attached AND while
  // awaiting same-page sign-in from a recipe/cooking step (Check 13).
  $: hasRecipeLayout = hasAttachedRecipe || $cheffyPendingSignInRecipe !== null;
  $: isDockedDesktop = hasRecipeLayout ? isDesktop1280 : isDesktop1024;
  $: isModal = !isDockedDesktop;
  $: isShortViewport = isModal && viewportHeight < 480;

  let dialogEl: HTMLDivElement;
  let listEl: HTMLDivElement;
  let composerEl: HTMLTextAreaElement;

  // ── Composer ───────────────────────────────────────────────────
  let placeholderIndex = 0;
  let placeholderTimer: ReturnType<typeof setInterval>;
  // With a photo or sendable recipe attached, freeze the placeholder so
  // rotating prompts don't contradict what's attached.
  $: placeholder = attachedPhoto
    ? 'Ask about this photo…'
    : recipeWillSend
      ? attachedRecipe?.activeStep !== undefined
        ? 'Ask about this step…'
        : 'Ask about this recipe…'
      : PROMPT_PLACEHOLDERS[placeholderIndex];
  // A photo alone is a valid send — the server fills in the question.
  $: canSend = ($cheffyDraft.trim().length > 0 || attachedPhoto !== null) && !$cheffyLoading;

  async function autoSize() {
    await tick();
    if (!composerEl) return;
    composerEl.style.height = 'auto';
    // Check 14: below 480 px visible height, cap composer at 2 lines (~64 px).
    const maxPx = isShortViewport ? 64 : 132;
    const borderY = composerEl.offsetHeight - composerEl.clientHeight;
    const naturalHeight = composerEl.scrollHeight + borderY;
    composerEl.style.height = `${Math.min(naturalHeight, maxPx)}px`;
    composerEl.style.overflowY = naturalHeight > maxPx ? 'auto' : 'hidden';
  }
  $: if (browser) {
    $cheffyDraft;
    isShortViewport;
    autoSize();
  }

  function onComposerKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submitComposer();
    }
  }

  // Scroll only the message list (never the page) as the thread grows.
  $: if (browser && $cheffyThread) scheduleScroll();
  function scheduleScroll() {
    tick().then(() => {
      if (listEl) listEl.scrollTop = listEl.scrollHeight;
    });
  }

  // ── Suggestions ────────────────────────────────────────────────
  // `send` chips fire immediately unless a photo or recipe is attached
  // (Check 3: starter & follow-up suggestions only populate while a recipe
  // is attached). Tracking `lastSeededPrompt` lets tapping a second starter
  // replace an unedited starter without ever clobbering cook-typed text.
  $: lastMsgId = $cheffyThread[$cheffyThread.length - 1]?.id;
  let lastSeededPrompt: string | null = null;
  let lastRecipeKeyForDraft: string | null = null;
  $: if ((attachedRecipe?.a ?? null) !== lastRecipeKeyForDraft) {
    lastRecipeKeyForDraft = attachedRecipe?.a ?? null;
    lastSeededPrompt = null;
  }

  async function handleSuggestion(s: CheffySuggestion) {
    // While a photo or recipe is attached, NEVER auto-send on a chip tap.
    const forcePopulate = attachedPhoto !== null || hasAttachedRecipe;
    if (s.behavior === 'send' && !forcePopulate) {
      lastSeededPrompt = null;
      sendCheffy(s.prompt);
      return;
    }
    const current = $cheffyDraft;
    const canReplace =
      current.trim().length === 0 || (lastSeededPrompt !== null && current === lastSeededPrompt);
    if (canReplace) {
      cheffyDraft.set(s.prompt);
      lastSeededPrompt = s.prompt;
    }
    await tick();
    if (composerEl) {
      composerEl.focus();
      const end = composerEl.value.length;
      composerEl.setSelectionRange(end, end);
    }
  }

  async function removeAttachedRecipe() {
    detachCheffyRecipe({ announce: true });
    lastSeededPrompt = null;
    await tick();
    // Move focus to Cheffy's window (not the composer) so phone keyboards
    // don't pop open mid-cooking while keeping focus inside the dialog.
    dialogEl?.focus();
  }

  async function handleRetry() {
    void retryCheffy();
    await tick();
    dialogEl?.focus();
  }

  // ── Header overflow menu ───────────────────────────────────────
  let menuOpen = false;
  function openFullPage() {
    menuOpen = false;
    closeCheffy();
    goto('/cheffy');
  }

  // ── Attachment action sheet ────────────────────────────────────
  // Two destinations, and the menu now says which is which. Camera and
  // Upload attach the photo to the composer so the member can ask a
  // question about it (POST /api/zappy/ask-photo); Scan is the narrow
  // fridge/pantry ingredient reader it always was (POST /api/zappy/scan).
  let attachOpen = false;
  let cameraInput: HTMLInputElement;
  let uploadInput: HTMLInputElement;
  let scanInput: HTMLInputElement;
  let isScanning = false;
  let scanError = '';

  function pickAskUpload() {
    attachOpen = false;
    uploadInput?.click();
  }
  function pickAskCamera() {
    attachOpen = false;
    cameraInput?.click();
  }
  function pickScan() {
    attachOpen = false;
    scanInput?.click();
  }
  function handoffSousChef() {
    attachOpen = false;
    closeCheffy();
    goto('/souschef');
  }

  // ── Attached photo (the "ask about a photo" path) ──────────────
  // Held in the composer until the member sends, so the question and the
  // photo travel together. The store mints its own preview URL for the
  // thread bubble; this one belongs to the composer chip and is released
  // the moment the chip goes away.
  let attachedPhoto: File | null = null;
  // The cook's own latest text message: the only input "Remember this" reads.
  $: lastUserMessage =
    [...$cheffyThread].reverse().find((m) => m.role === 'user' && m.kind === 'text')?.content ?? '';
  // The cook's earlier messages in this chat: a one-time request there keeps
  // winning over saved preferences until Start over.
  $: earlierUserMessages = earlierRequests($cheffyThread);
  let attachedPhotoUrl = '';

  function clearAttachedPhoto() {
    if (attachedPhotoUrl) {
      URL.revokeObjectURL(attachedPhotoUrl);
      attachedPhotoUrl = '';
    }
    attachedPhoto = null;
  }

  async function handleAttachPhoto(event: Event) {
    const inputEl = event.target as HTMLInputElement;
    const picked = inputEl.files?.[0];
    // Reset immediately so re-picking the same file still fires change.
    if (inputEl) inputEl.value = '';
    if (!picked) return;
    let file: File;
    try {
      file = await preparePhoto(picked);
    } catch (err) {
      scanError = (err as Error).message;
      return;
    }
    scanError = '';
    clearAttachedPhoto();
    attachedPhoto = file;
    attachedPhotoUrl = URL.createObjectURL(file);
    await tick();
    composerEl?.focus();
  }

  // Single send entry point: a held photo makes this a photo turn, and
  // an empty question is fine (the server supplies the default ask).
  function submitComposer() {
    if (!canSend) return;
    lastSeededPrompt = null;
    // Check 17: disabling the textarea/send button during loading blurs them
    // back to document.body, which lets page Arrow keys change the step and
    // breaks Escape. Keep focus on the dialog instead (never popping mobile
    // keyboards back open when an answer lands).
    dialogEl?.focus({ preventScroll: true });
    if (attachedPhoto) {
      const file = attachedPhoto;
      const question = $cheffyDraft;
      clearAttachedPhoto();
      scanError = '';
      askCheffyAboutPhoto(file, question);
      return;
    }
    sendCheffy($cheffyDraft);
  }

  // Hand a scanned file to the composer as an attached photo. Every
  // non-success exit of handleScan does this, which is what makes
  // SCAN_ERROR_LINE's "the photo's still here" true: the member who
  // scanned a plated dish is one Send away from asking about it, instead
  // of re-opening the menu and re-picking the file we threw away.
  function holdScanPhoto(file: File) {
    clearAttachedPhoto();
    attachedPhoto = file;
    attachedPhotoUrl = URL.createObjectURL(file);
  }

  async function handleScan(event: Event) {
    const inputEl = event.target as HTMLInputElement;
    const picked = inputEl.files?.[0];
    if (!picked) return;
    let file: File;
    try {
      file = await preparePhoto(picked);
    } catch (err) {
      scanError = (err as Error).message;
      return;
    }
    isScanning = true;
    scanError = '';
    // Scanning fills the draft with an ingredient list; a held photo
    // would still win on Send and dispatch a photo-ask instead. Drop it
    // so the two stay mutually exclusive (matches /cheffy).
    clearAttachedPhoto();
    try {
      const base64 = await fileToBase64(file);
      const result = await scanFridgePhoto({ ndk: $ndk, imageBase64: base64 });
      if (!result.ok) throw new Error(result.error || SCAN_ERROR_LINE);
      const ingredients: string[] = result.ingredients;
      if (ingredients.length > 0) {
        cheffyDraft.set(`I have: ${ingredients.join(', ')}`);
        await tick();
        composerEl?.focus();
      } else {
        scanError = SCAN_ERROR_LINE;
        holdScanPhoto(file);
        await tick();
        composerEl?.focus();
      }
    } catch (err) {
      scanError = err instanceof Error ? err.message : SCAN_ERROR_LINE;
      holdScanPhoto(file);
    } finally {
      isScanning = false;
      if (inputEl) inputEl.value = '';
    }
  }

  // ── Open / close side effects ──────────────────────────────────
  let prevFocus: HTMLElement | null = null;
  let appScroll: HTMLElement | null = null;
  let savedOverflow = '';
  let wasOpen = false;
  let wasLoading = false;

  function lockScroll() {
    if (appScroll) return;
    const el = document.getElementById('app-scroll');
    if (el) {
      appScroll = el;
      savedOverflow = el.style.overflow;
      // Lock the actual scroll container — scrollTop is retained, so the
      // homepage position is preserved and restored on close.
      el.style.overflow = 'hidden';
    }
  }
  function unlockScroll() {
    if (!appScroll) return;
    appScroll.style.overflow = savedOverflow;
    appScroll = null;
    savedOverflow = '';
  }

  function syncViewport() {
    if (!browser) return;
    const vv = window.visualViewport;
    viewportHeight = vv ? vv.height : window.innerHeight;
    if (!dialogEl) return;
    if (vv && isModal) {
      dialogEl.style.setProperty('--cheffy-vh', `${vv.height}px`);
      dialogEl.style.setProperty('--cheffy-top', `${vv.offsetTop}px`);
    } else {
      dialogEl.style.removeProperty('--cheffy-vh');
      dialogEl.style.removeProperty('--cheffy-top');
    }
  }

  async function onOpen() {
    prevFocus = (document.activeElement as HTMLElement) ?? null;
    if (isModal) lockScroll();
    window.visualViewport?.addEventListener('resize', syncViewport);
    window.visualViewport?.addEventListener('scroll', syncViewport);
    window.addEventListener('resize', syncViewport);
    await tick();
    syncViewport();
    // Focus the dialog (not the composer) so screen-reader users land
    // inside without forcing the mobile keyboard open immediately.
    dialogEl?.focus();
    scheduleScroll();
  }

  function firstVisible(selector: string): HTMLElement | undefined {
    return [...document.querySelectorAll<HTMLElement>(selector)].find(
      (el) => el.getClientRects().length > 0
    );
  }

  function onClose() {
    unlockScroll();
    window.visualViewport?.removeEventListener('resize', syncViewport);
    window.visualViewport?.removeEventListener('scroll', syncViewport);
    window.removeEventListener('resize', syncViewport);
    menuOpen = false;
    attachOpen = false;
    // Return focus to whatever opened the messenger. If that trigger was
    // unmounted (e.g. IntelligenceMenu closed, or switched Cook → Prep on
    // desktop), fall back to Ask Cheffy, the active Cook/Prep tab, or the
    // visible header Intelligence trigger (Check 2).
    const target =
      prevFocus && prevFocus.isConnected
        ? prevFocus
        : firstVisible('[data-testid="cook-ask-cheffy"], [data-testid="recipe-ask-cheffy"]') ??
          firstVisible(
            '[data-testid="cook-tab-cook"][aria-selected="true"], [data-testid="cook-tab-prep"][aria-selected="true"]'
          ) ??
          firstVisible('.zh-intelligence-btn');
    target?.focus?.();
  }

  $: if (browser && $cheffyOpen) {
    if (isModal) lockScroll();
    else unlockScroll();
    syncViewport();
  }

  $: if (browser && $cheffyOpen !== wasOpen) {
    wasOpen = $cheffyOpen;
    if ($cheffyOpen) onOpen();
    else onClose();
  }

  // Keep focus inside Cheffy when loading disables the composer/send controls
  // (e.g. Enter, Send click, suggestion send, or Try again) so Arrow keys never
  // fall through to the cooking page and Escape still closes Cheffy (Check 17).
  $: if (browser && $cheffyOpen && $cheffyLoading !== wasLoading) {
    const nowLoading = $cheffyLoading;
    wasLoading = nowLoading;
    if (nowLoading) {
      const active = document.activeElement;
      if (active === document.body || (active && dialogEl?.contains(active))) {
        dialogEl?.focus({ preventScroll: true });
      }
      tick().then(() => {
        if ($cheffyOpen && document.activeElement === document.body) {
          dialogEl?.focus({ preventScroll: true });
        }
      });
    }
  } else if (!$cheffyOpen) {
    wasLoading = false;
  }

  // ── Focus trap (modal only) + Escape ───────────────────────────
  function handleEscape(e: KeyboardEvent) {
    if ($loginOverlayOpen) return;
    e.preventDefault();
    if (attachOpen) attachOpen = false;
    else if (menuOpen) menuOpen = false;
    else closeCheffy();
  }

  function onWindowKeydown(e: KeyboardEvent) {
    if (!$cheffyOpen || !isModal || e.defaultPrevented) return;
    if (e.key === 'Escape') handleEscape(e);
  }

  function onDialogKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      handleEscape(e);
      return;
    }
    if (e.key !== 'Tab' || !isModal || !dialogEl) return;
    const nodes = dialogEl.querySelectorAll<HTMLElement>(
      'a[href],button:not([disabled]),textarea:not([disabled]),input:not([disabled]),select,[tabindex]:not([tabindex="-1"])'
    );
    if (nodes.length === 0) return;
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  onMount(() => {
    const mq1024 = window.matchMedia('(min-width: 1024px)');
    const mq1280 = window.matchMedia('(min-width: 1280px)');
    isDesktop1024 = mq1024.matches;
    isDesktop1280 = mq1280.matches;
    viewportHeight = window.visualViewport?.height ?? window.innerHeight;
    const onMq1024 = (e: MediaQueryListEvent) => {
      isDesktop1024 = e.matches;
      syncViewport();
    };
    const onMq1280 = (e: MediaQueryListEvent) => {
      isDesktop1280 = e.matches;
      syncViewport();
    };
    mq1024.addEventListener('change', onMq1024);
    mq1280.addEventListener('change', onMq1280);

    placeholderTimer = setInterval(() => {
      placeholderIndex = (placeholderIndex + 1) % PROMPT_PLACEHOLDERS.length;
    }, 4000);

    return () => {
      mq1024.removeEventListener('change', onMq1024);
      mq1280.removeEventListener('change', onMq1280);
    };
  });

  onDestroy(() => {
    unsub();
    if (placeholderTimer) clearInterval(placeholderTimer);
    clearAttachedPhoto();
    if (browser && $cheffyOpen) onClose();
  });
</script>

<svelte:window on:keydown={onWindowKeydown} />

{#if $cheffyOpen}
  <!-- Backdrop: modal only (hidden on desktop so the page stays usable) -->
  <button
    type="button"
    class="cheffy-backdrop"
    class:has-recipe={hasRecipeLayout}
    aria-label="Close Cheffy"
    tabindex="-1"
    on:click={() => closeCheffy()}
  ></button>

  <!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
  <!-- The dialog handles Escape + Tab focus-trap; keydown here is correct. -->
  <div
    class="cheffy-dialog"
    class:has-recipe={hasRecipeLayout}
    class:short-vh={isShortViewport}
    bind:this={dialogEl}
    role="dialog"
    aria-modal={isModal}
    aria-labelledby="cheffy-dialog-title"
    tabindex="-1"
    on:keydown={onDialogKeydown}
  >
    <!-- sr-only live region for status -->
    <div class="sr-only" aria-live="polite" aria-atomic="true">{$cheffyAnnounce}</div>

    <!-- Drag handle (hidden below 480 px visible height to preserve chat space) -->
    {#if !isShortViewport}
      <div class="drag-handle" aria-hidden="true"><span></span></div>
    {/if}

    <!-- Fixed header -->
    <header class="cheffy-head">
      <div class="head-id">
        <CheffyAvatar size={30} expression="happy" />
        <div class="head-text">
          <span id="cheffy-dialog-title" class="head-title">Cheffy</span>
          <span class="head-sub">Kitchen companion</span>
        </div>
      </div>
      <div class="head-actions">
        <div class="menu-wrap">
          <button
            type="button"
            class="icon-btn"
            aria-label="Cheffy options"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            on:click|stopPropagation={() => (menuOpen = !menuOpen)}
          >
            <DotsThreeIcon size={20} weight="bold" />
          </button>
          {#if menuOpen}
            <button
              class="menu-scrim"
              type="button"
              aria-label="Close menu"
              on:click={() => (menuOpen = false)}
            ></button>
            <div class="menu" role="menu">
              <button
                type="button"
                role="menuitem"
                class="menu-item"
                on:click={() => {
                  menuOpen = false;
                  clearAttachedPhoto();
                  scanError = '';
                  lastSeededPrompt = null;
                  startOverCheffy();
                }}
                disabled={$cheffyLoading || ($cheffyThread.length === 0 && !hasAttachedRecipe)}
              >
                Start over
              </button>
              {#if !hasAttachedRecipe}
                <button type="button" role="menuitem" class="menu-item" on:click={openFullPage}>
                  Open full Cheffy
                </button>
              {/if}
            </div>
          {/if}
        </div>
        <button
          type="button"
          class="icon-btn minimize-btn"
          aria-label="Minimize Cheffy"
          on:click={() => closeCheffy()}
        >
          <CaretDownIcon size={20} weight="bold" />
        </button>
        <button
          type="button"
          class="icon-btn"
          aria-label="Close Cheffy"
          on:click={() => closeCheffy()}
        >
          <XIcon size={20} weight="bold" />
        </button>
      </div>
    </header>

    {#if $lockedVaultPubkey && !hasMembership}
      <!-- A cancelled unlock empties $userPublickey, so this comes before the sign-in gate. -->
      <div class="cheffy-gate">
        <CheffyAvatar size={72} expression="neutral" />
        <p>Unlock with your passkey to cook with Cheffy.</p>
        {#if $hasHeldCheffyMessage}
          <p role="status">Your message wasn’t sent. Unlock to send it.</p>
        {/if}
        <ContinueAsChip pubkey={$lockedVaultPubkey} />
      </div>
    {:else if showSignInGate}
      <!-- Sign-in gate -->
      <div class="cheffy-gate" data-testid={$cheffyPendingSignInRecipe ? 'cheffy-recipe-signin-gate' : 'cheffy-signin-gate'}>
        <CheffyAvatar size={72} expression="neutral" />
        {#if $cheffyPendingSignInRecipe}
          <h2>Sign in to ask about this recipe.</h2>
          <p>You get {CHEFFY_TRIAL_LIMIT} free messages with a free account.</p>
          <button
            type="button"
            class="primary-btn"
            disabled={recipeSignInBusy}
            on:click={signInForRecipe}
            data-testid="cheffy-recipe-signin-btn"
          >
            Sign in
          </button>
        {:else}
          <h2>Sign in to cook with Cheffy</h2>
          <p>
            Try {CHEFFY_TRIAL_LIMIT} free messages with your free account. Sign in to get started.
          </p>
          {#if $hasHeldCheffyMessage}
            <p role="status" data-testid="cheffy-held-message">
              Your message wasn’t sent. Sign in to send it.
            </p>
          {/if}
          <button
            type="button"
            class="primary-btn"
            on:click={() => {
              closeCheffy();
              goto('/login?redirect=/cheffy');
            }}
          >
            Sign in
          </button>
        {/if}
      </div>
    {:else if showTrialLoading}
      <div class="cheffy-gate" role="status">
        <CheffyAvatar size={72} expression="neutral" />
        {#if $cheffyTrialStatus === 'error'}
          <h2>Your free messages could not be checked</h2>
          <p>Please try again. Your message allowance is kept with your account.</p>
          <button type="button" class="primary-btn" on:click={refreshCheffyTrial}>Try again</button>
        {:else}<p>Checking your free messages…</p>{/if}
      </div>
    {:else}
      <!-- Conversation -->
      <div class="cheffy-list" bind:this={listEl}>
        {#if $cheffyThread.length === 0 && !$cheffyConversion}
          <!-- Minimal welcome — the starter chips live above the
               composer (or inside this list on short viewports), not
               blocking typing. -->
          <div class="welcome">
            <CheffyAvatar size={64} expression="happy" />
            <p class="welcome-q">
              {recipeWillSend && attachedRecipe?.activeStep !== undefined
                ? 'What do you need for this step?'
                : 'What are we cooking?'}
            </p>
            <p class="welcome-sub">Ask anything, or pick a place to start.</p>
          </div>
        {:else}
          {#each $cheffyThread as m (m.id)}
            {#if m.kind === 'recipe-divider'}
              <div
                class="recipe-divider"
                role="separator"
                aria-label={m.content}
                data-testid="cheffy-recipe-divider"
              >
                <span>{m.content}</span>
              </div>
            {:else if m.role === 'user'}
              <div class="msg msg-user">
                <div class="bubble-user">
                  {#if m.imagePreview}
                    <!-- Display only. This never reaches /api/zappy —
                         see the imagePreview docs in cheffyChat.ts. -->
                    <img
                      class="bubble-photo"
                      src={m.imagePreview}
                      alt="What you asked Cheffy about"
                    />
                  {/if}
                  {#if m.content}<span class="bubble-text">{m.content}</span>{/if}
                </div>
              </div>
            {:else}
              <div class="msg msg-cheffy">
                <CheffyAvatar
                  size={28}
                  expression={m.expression ?? 'neutral'}
                  animate={m.kind === 'pending'}
                />
                <div class="cheffy-side">
                  {#if m.kind === 'pending'}
                    <div class="pending">
                      <span class="dots" aria-hidden="true"><i></i><i></i><i></i></span>
                      <span class="status">{m.statusLine}</span>
                    </div>
                  {:else if m.kind === 'error'}
                    <div class="err">
                      <!-- A photo turn that failed with a typed server code
                           carries no flavour line: the detail below already
                           names the cause, and a second narrator above it
                           would invent a different one. -->
                      {#if m.statusLine}<p class="err-line">{m.statusLine}</p>{/if}
                      <p class="err-detail">{m.content}</p>
                      <!-- No button where re-sending the same request is
                           guaranteed to fail (isPhotoAskRetryable). The
                           composer is the working control there, and the
                           detail line already points at it. -->
                      {#if m.retryable !== false}
                        <button
                          type="button"
                          class="retry"
                          on:click={handleRetry}
                          disabled={$cheffyLoading}
                        >
                          <RefreshIcon size={13} /> Try again
                        </button>
                      {/if}
                    </div>
                  {:else if m.kind === 'plan-draft' && m.ask}
                    <div class="cheffy-text">
                      <KetoDraftHandoffCard
                        ask={m.ask}
                        disabled={$cheffyLoading}
                        on:chat={() => chatInsteadOfPlanDraft(m.id)}
                        on:opened={() => closeCheffy()}
                      />
                    </div>
                  {:else if m.kind === 'recipe'}
                    <CheffyRecipeCard content={m.content} />
                  {:else}
                    <div class="cheffy-text prose dark:prose-invert max-w-none">
                      {#if m.fromRecipeContext}
                        <!-- Check 10 & Sous correction #4: recipe-grounded answers
                             (and follow-ups carrying one in history) never load images
                             or show clickable links. -->
                        <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                        {@html parseRecipeAnswerMarkdown(m.content)}
                      {:else}
                        <!-- Sanitized via parseMarkdown → sanitizeHTML. -->
                        <!-- $mentionNamesVersion re-renders when a queued
                             mention-name lookup lands. -->
                        <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                        {@html parseMarkdown(m.content, $mentionNamesVersion)}
                      {/if}
                    </div>
                  {/if}

                  <!-- Context-aware follow-ups: only under the latest
                       response, never while a turn is in flight, and not
                       during the non-member preview (the composer carries
                       the preview turns). -->
                  {#if m.id === lastMsgId && !$cheffyLoading && !inExperience && (m.kind === 'text' || m.kind === 'recipe')}
                    <div class="context-row">
                      <CheffySuggestionChips
                        compact
                        suggestions={m.kind === 'recipe' ? CONTEXT_RECIPE : CONTEXT_GENERAL}
                        ariaLabel="Follow-up suggestions"
                        onSelect={handleSuggestion}
                      />
                    </div>
                  {/if}
                </div>
              </div>
            {/if}
          {/each}
        {/if}

        <!-- Starter chips inside the scrolling chat when after an earlier chat
             (Check 16) or when visible height is < 480 px (Check 14). -->
        {#if showRecipeStarters && ($cheffyThread.length > 0 || isShortViewport)}
          <div class="in-list-starters" data-testid="cheffy-recipe-starters">
            <CheffySuggestionChips
              suggestions={recipeStarters}
              compact
              ariaLabel="Questions to ask about this recipe"
              onSelect={handleSuggestion}
            />
          </div>
        {:else if !hasAttachedRecipe && $cheffyThread.length === 0 && !$cheffyConversion && !attachedPhoto && isShortViewport}
          <div class="in-list-starters">
            <CheffySuggestionChips
              suggestions={STARTER_SUGGESTIONS}
              ariaLabel="Cheffy conversation suggestions"
              onSelect={handleSuggestion}
            />
          </div>
        {/if}

        <!-- On short viewports (< 480 px), keep the trial counter and
             recipe-attached memory notices inside the scrolling chat so the
             chip, disclosure, composer, and Send stay above the keyboard. -->
        {#if isShortViewport && !$cheffyConversion}
          {#if inExperience}
            <p class="text-xs text-caption" role="status" data-testid="cheffy-trial-counter-in-list">
              {CHEFFY_TRIAL_LIMIT - $cheffyExperienceCount} of {CHEFFY_TRIAL_LIMIT} free messages left
            </p>
          {/if}
          {#if hasAttachedRecipe}
            <CheffyMemoryNotice compact change={$cheffyMemoryChange} />
            <CheffyRememberCard
              message={lastUserMessage}
              skipFields={$cheffyMemoryChange?.entries.map((e) => e.field) ?? []}
            />
          {/if}
        {/if}

        {#if inExperience && $cheffyConversion}
          <!-- Keep the conversation visible after the three free replies. -->
          <div class="conversion" role="group" aria-label="Keep cooking with Cheffy">
            <CheffyAvatar size={44} expression="happy" />
            {#if $cheffyConversion === 'used'}
              <h3 class="conv-title">Cheffy already helped you get started</h3>
              <p class="conv-body">
                You have used your {CHEFFY_TRIAL_LIMIT} free messages. Join Cook+ to keep cooking with
                Cheffy.
              </p>
            {:else}
              <h3 class="conv-title">Keep cooking with Cheffy</h3>
              <p class="conv-body">
                You have used your {CHEFFY_TRIAL_LIMIT} free messages. Cook+ includes Cheffy, Sous Chef,
                and Nourish.
              </p>
            {/if}
            <div class="conv-actions">
              <button type="button" class="conv-primary" on:click={convUnlockKitchenPlus}>
                Unlock Cook+
              </button>
              <button type="button" class="conv-ghost" on:click={convKeepExploring}>
                Keep exploring
              </button>
            </div>
          </div>
        {/if}
      </div>

      <!-- Starter suggestions above the composer on standard viewports.
           Hidden on short viewports (< 480 px), after an earlier chat (rendered
           in-list above), when a recipe is too long, or when a photo is attached. -->
      {#if !isShortViewport && $cheffyThread.length === 0 && !$cheffyConversion && !attachedPhoto}
        {#if showRecipeStarters}
          <div class="starter-row" data-testid="cheffy-recipe-starters">
            <CheffySuggestionChips
              suggestions={recipeStarters}
              compact
              ariaLabel="Questions to ask about this recipe"
              onSelect={handleSuggestion}
            />
          </div>
        {:else if !hasAttachedRecipe}
          <div class="starter-row">
            <CheffySuggestionChips
              suggestions={STARTER_SUGGESTIONS}
              ariaLabel="Cheffy conversation suggestions"
              onSelect={handleSuggestion}
            />
          </div>
        {/if}
      {/if}

      <!-- Composer — usable during a member chat and during the preview
           turns; replaced by the conversion card once they're spent. -->
      {#if !$cheffyConversion}
        <!-- Fixed composer -->
        <div class="cheffy-composer">
          {#if inExperience && !isShortViewport}<p class="text-xs text-caption" role="status">
              {CHEFFY_TRIAL_LIMIT - $cheffyExperienceCount} of {CHEFFY_TRIAL_LIMIT} free messages left
            </p>{/if}
          {#if scanError}
            <p class="scan-error" role="alert">{scanError}</p>
          {/if}
          {#if !(hasAttachedRecipe && isShortViewport)}
            <!-- Cooking preferences beta (renders nothing while the flag is off). -->
            <CheffyMemoryNotice compact change={$cheffyMemoryChange} />
            <CheffyRememberCard
              message={lastUserMessage}
              skipFields={$cheffyMemoryChange?.entries.map((e) => e.field) ?? []}
            />
          {/if}
          {#if !attachedPhoto}
            <CheffyProfileControl
              compact
              prompt={$cheffyDraft}
              mode="chat"
              earlierMessages={earlierUserMessages}
              hasRecipeServings={recipeHasServings}
              collapsible={hasAttachedRecipe}
              shortViewport={isShortViewport}
            />
          {/if}
          {#if attachedRecipe}
            {#if attachedPhoto}
              <div
                class="recipe-chip recipe-chip--photo"
                role="region"
                aria-label="Recipe attached to Cheffy"
                data-testid="cheffy-recipe-chip"
              >
                <span id="cheffy-recipe-chip-summary" class="recipe-chip-photo-line">
                  <span class="recipe-chip-title-inline" title={attachedRecipe.title}
                    >{attachedRecipe.title}</span
                  ><span class="recipe-chip-photo-sep" aria-hidden="true">&nbsp;·&nbsp;</span><span
                    class="recipe-chip-photo-notice">Not sent with photos.</span
                  >
                </span>
                <button
                  type="button"
                  class="recipe-chip-remove"
                  aria-label={`Remove ${attachedRecipe.title} from Cheffy`}
                  on:click={removeAttachedRecipe}
                  data-testid="cheffy-recipe-chip-remove"
                >
                  <XIcon size={16} weight="bold" />
                </button>
              </div>
            {:else if attachedRecipe.tooLong}
              <div
                class="recipe-chip recipe-chip--too-long"
                role="status"
                aria-label="Recipe attached to Cheffy"
                data-testid="cheffy-recipe-chip"
              >
                <div id="cheffy-recipe-chip-summary" class="recipe-chip-warning-body">
                  <WarningIcon size={16} weight="bold" class="shrink-0 mt-0.5" />
                  <span>This recipe is too long to send. Paste the part you're asking about.</span>
                </div>
                <button
                  type="button"
                  class="recipe-chip-remove"
                  aria-label={`Remove ${attachedRecipe.title} from Cheffy`}
                  on:click={removeAttachedRecipe}
                  data-testid="cheffy-recipe-chip-remove"
                >
                  <XIcon size={16} weight="bold" />
                </button>
              </div>
            {:else}
              <div
                class="recipe-chip"
                role="region"
                aria-label="Recipe attached to Cheffy"
                data-testid="cheffy-recipe-chip"
              >
                <div id="cheffy-recipe-chip-summary" class="recipe-chip-body">
                  <p class="recipe-chip-line1" title={attachedRecipe.title}>
                    <span class="recipe-chip-prefix">Looking at:</span>
                    <strong class="recipe-chip-title">{attachedRecipe.title}</strong>
                  </p>
                  {#if recipeChipMeta || attachedRecipe.hasSwaps}
                    <p
                      class="recipe-chip-line2"
                      class:has-swaps={attachedRecipe.hasSwaps}
                      title={attachedRecipe.hasSwaps
                        ? `${recipeChipMeta ? recipeChipMeta + ' · ' : ''}Your swaps aren't included.`
                        : recipeChipMeta}
                    >
                      {#if recipeChipMeta}<span>{recipeChipMeta}</span>{/if}
                      {#if recipeChipMeta && attachedRecipe.hasSwaps}<span aria-hidden="true"> · </span>{/if}
                      {#if attachedRecipe.hasSwaps}<span class="recipe-chip-swaps" data-testid="cheffy-recipe-swaps-note">Your swaps aren't included.</span>{/if}
                    </p>
                  {/if}
                </div>
                <button
                  type="button"
                  class="recipe-chip-remove"
                  aria-label={`Remove ${attachedRecipe.title} from Cheffy`}
                  on:click={removeAttachedRecipe}
                  data-testid="cheffy-recipe-chip-remove"
                >
                  <XIcon size={16} weight="bold" />
                </button>
              </div>
              {#if recipeDisclosure}
                <p
                  id="cheffy-recipe-disclosure"
                  class="recipe-disclosure"
                  data-testid="cheffy-recipe-disclosure"
                >
                  {recipeDisclosure}
                </p>
              {/if}
            {/if}
          {/if}
          {#if attachedPhoto}
            <!-- Held photo: the question and the picture travel together
                 on send, so the member gets to say what they're asking. -->
            <div class="photo-chip">
              <img class="photo-chip-thumb" src={attachedPhotoUrl} alt="" />
              <span class="photo-chip-name">{attachedPhoto.name}</span>
              <button
                type="button"
                class="photo-chip-remove"
                aria-label="Remove photo"
                on:click={clearAttachedPhoto}
              >
                <XIcon size={14} weight="bold" />
              </button>
            </div>
            <div class="photo-chip-row">
              <CheffySuggestionChips
                compact
                suggestions={PHOTO_ASK_SUGGESTIONS}
                ariaLabel="Questions to ask about this photo"
                onSelect={handleSuggestion}
              />
            </div>
          {/if}
          <div class="composer-row">
            {#if !inExperience}
              <!-- Attach (scan / photo / paste) is a member-only tool. -->
              <button
                type="button"
                class="composer-icon"
                aria-label="Add ingredients, photo, or recipe"
                aria-haspopup="menu"
                aria-expanded={attachOpen}
                on:click|stopPropagation={() => (attachOpen = !attachOpen)}
                disabled={isScanning}
              >
                {#if isScanning}
                  <RefreshIcon size={20} class="animate-spin" />
                {:else}
                  <PaperclipIcon size={20} />
                {/if}
              </button>
            {/if}
            <label class="sr-only" for="cheffy-composer-input">Message Cheffy</label>
            <textarea
              id="cheffy-composer-input"
              bind:this={composerEl}
              maxlength={inExperience ? CHEFFY_TRIAL_PROMPT_CHARS : undefined}
              bind:value={$cheffyDraft}
              rows="1"
              class="composer-input"
              {placeholder}
              aria-describedby={composerDescribedBy}
              disabled={$cheffyLoading}
              on:keydown={onComposerKeydown}
            ></textarea>
            <button
              type="button"
              class="composer-send"
              aria-label="Send message"
              disabled={!canSend}
              on:click={submitComposer}
            >
              {#if $cheffyLoading}
                <RefreshIcon size={18} class="animate-spin" />
              {:else}
                <PaperPlaneIcon size={18} weight="fill" />
              {/if}
            </button>
          </div>
        </div>

        {#if !inExperience}
          <!-- Hidden file inputs. Camera/upload attach the photo to the
               composer; the third is the ingredient scanner.

               `accept` is deliberately WIDE. It is a hint to a picker we
               do not ship, so it cannot gate anything: a narrow value
               greys out rows in someone else's file dialog and still
               admits whatever arrives by another route. The format check
               that does bind is preparePhoto() in the change
               handlers, which reads the file's own bytes. Widening this
               costs nothing and avoids hiding a member's camera roll on
               a platform we have not tested. -->
          <input
            bind:this={cameraInput}
            type="file"
            accept="image/*"
            capture="environment"
            class="hidden"
            on:change={handleAttachPhoto}
          />
          <input
            bind:this={uploadInput}
            type="file"
            accept="image/*"
            class="hidden"
            on:change={handleAttachPhoto}
          />
          <input
            bind:this={scanInput}
            type="file"
            accept="image/*"
            class="hidden"
            on:change={handleScan}
          />

          <!-- Attachment action sheet. Every label here names what the
               code actually does: the two general photo entries ask
               Cheffy about the picture, and the scanner says it reads a
               fridge or pantry, which is the only thing it can do. -->
          {#if attachOpen}
            <button
              class="attach-scrim"
              aria-label="Close attachment menu"
              on:click={() => (attachOpen = false)}
            ></button>
            <div class="attach-sheet" role="menu" aria-label="Add to Cheffy">
              <button type="button" role="menuitem" class="attach-item" on:click={pickAskCamera}>
                <CameraIcon size={20} /> Take a photo
              </button>
              <button type="button" role="menuitem" class="attach-item" on:click={pickAskUpload}>
                <ImageIcon size={20} /> Upload an image
              </button>
              <button type="button" role="menuitem" class="attach-item" on:click={pickScan}>
                <ScanIcon size={20} /> Scan a fridge or pantry for ingredients
              </button>
              <button type="button" role="menuitem" class="attach-item" on:click={handoffSousChef}>
                <ClipboardIcon size={20} /> Paste a recipe
              </button>
              <button type="button" role="menuitem" class="attach-item" on:click={handoffSousChef}>
                <LinkIcon size={20} /> Import a link
              </button>
            </div>
          {/if}
        {/if}
      {/if}
    {/if}
  </div>
{/if}

<style>
  .cheffy-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.45);
    z-index: 9989;
    animation: cheffy-fade 160ms ease-out;
  }

  .cheffy-dialog {
    position: fixed;
    z-index: 9990;
    display: flex;
    flex-direction: column;
    background-color: var(--color-bg-primary);
    color: var(--color-text-primary);
    overflow: hidden;
    outline: none;

    /* Mobile (default): full-screen bottom sheet. Height tracks the
       visual viewport so the composer rides above the keyboard. */
    left: 0;
    right: 0;
    top: var(--cheffy-top, 0px);
    height: var(--cheffy-vh, 100dvh);
    width: 100%;
    border-radius: 18px 18px 0 0;
    animation: cheffy-slide-up 220ms ease-out;
  }

  /* Tablet: centered modal, capped width/height. */
  @media (min-width: 640px) {
    .cheffy-dialog {
      left: 50%;
      right: auto;
      top: 50%;
      transform: translate(-50%, -50%);
      width: min(640px, 92vw);
      height: min(var(--cheffy-vh, 86dvh), 720px);
      border-radius: 18px;
      animation: cheffy-pop 180ms ease-out;
    }
  }

  /* Desktop: bottom-right floating panel; page behind stays usable.
     Menu Cheffy keeps ≥1024px; recipe-attached Cheffy waits until ≥1280px
     (centered modal at 640–1279px; Check 13). */
  @media (min-width: 1024px) {
    .cheffy-backdrop:not(.has-recipe) {
      display: none;
    }
    .cheffy-dialog:not(.has-recipe) {
      left: auto;
      top: auto;
      transform: none;
      right: 1.5rem;
      bottom: 1.5rem;
      width: 400px;
      height: min(620px, 82vh);
      border-radius: 18px;
      box-shadow:
        0 18px 48px rgba(0, 0, 0, 0.3),
        0 4px 12px rgba(0, 0, 0, 0.18);
      animation: cheffy-pop 180ms ease-out;
    }
  }

  @media (min-width: 1280px) {
    .cheffy-backdrop.has-recipe {
      display: none;
    }
    .cheffy-dialog.has-recipe {
      left: auto;
      top: auto;
      transform: none;
      right: 1.5rem;
      bottom: 1.5rem;
      width: 400px;
      height: min(620px, 82vh);
      border-radius: 18px;
      box-shadow:
        0 18px 48px rgba(0, 0, 0, 0.3),
        0 4px 12px rgba(0, 0, 0, 0.18);
      animation: cheffy-pop 180ms ease-out;
    }
  }

  .drag-handle {
    display: flex;
    justify-content: center;
    padding-top: calc(env(safe-area-inset-top, 0px) + 8px);
    padding-bottom: 2px;
    flex-shrink: 0;
  }
  .drag-handle span {
    width: 38px;
    height: 4px;
    border-radius: 999px;
    background: var(--color-accent-gray);
  }
  /* The handle reads as a sheet affordance on mobile; on the centered
     modal / desktop panel it just disappears (no top safe-area inset). */
  @media (min-width: 640px) {
    .drag-handle {
      padding-top: 8px;
    }
    .drag-handle span {
      display: none;
    }
  }

  .cheffy-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 4px 12px 10px;
    border-bottom: 1px solid var(--color-input-border);
    flex-shrink: 0;
  }
  .head-id {
    display: flex;
    align-items: center;
    gap: 9px;
    min-width: 0;
  }
  .head-text {
    display: flex;
    flex-direction: column;
    line-height: 1.15;
    min-width: 0;
  }
  .head-title {
    font-size: 0.95rem;
    font-weight: 700;
  }
  .head-sub {
    font-size: 0.72rem;
    color: var(--color-text-secondary);
  }
  .head-actions {
    display: flex;
    align-items: center;
    gap: 2px;
  }
  .icon-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 44px;
    height: 44px;
    border-radius: 999px;
    background: transparent;
    border: 0;
    color: var(--color-text-primary);
    cursor: pointer;
    transition: background-color 140ms ease;
  }
  .icon-btn:hover {
    background-color: var(--color-input-bg);
  }
  .icon-btn:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 2px;
  }
  /* Phones hide ⌄ because it duplicates ✕; tablet/desktop keep it. */
  .minimize-btn {
    display: none;
  }
  @media (min-width: 640px) {
    .minimize-btn {
      display: inline-flex;
    }
  }
  .cheffy-dialog.short-vh .cheffy-head {
    padding: 4px 10px 4px;
  }
  .menu-wrap {
    position: relative;
  }
  .menu-scrim {
    position: fixed;
    inset: 0;
    z-index: 4;
    background: transparent;
    border: 0;
    cursor: default;
  }
  .menu {
    position: absolute;
    top: calc(100% + 4px);
    right: 0;
    min-width: 168px;
    padding: 5px;
    border-radius: 12px;
    background: var(--color-bg-secondary);
    border: 1px solid var(--color-input-border);
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.3);
    z-index: 5;
  }
  .menu-item {
    display: block;
    width: 100%;
    text-align: left;
    padding: 9px 10px;
    border-radius: 8px;
    background: transparent;
    border: 0;
    color: var(--color-text-primary);
    font-size: 0.875rem;
    cursor: pointer;
  }
  .menu-item:hover:not(:disabled) {
    background-color: var(--color-input-bg);
  }
  .menu-item:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  /* ── Gates ─────────────────────────────────────────────────── */
  .cheffy-gate {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 12px;
    text-align: center;
    padding: 24px;
  }
  .cheffy-gate h2 {
    font-size: 1.1rem;
    font-weight: 700;
    margin: 0;
  }
  .cheffy-gate p {
    font-size: 0.9rem;
    color: var(--color-text-secondary);
    margin: 0;
    max-width: 30ch;
  }

  /* ── Message list (the only scroll area) ───────────────────── */
  .cheffy-list {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    overflow-x: hidden;
    overscroll-behavior: contain;
    -webkit-overflow-scrolling: touch;
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 16px;
  }

  .welcome {
    margin: auto;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 14px;
    text-align: center;
    padding: 8px 0;
  }
  .welcome-q {
    font-size: 1.25rem;
    font-weight: 700;
    margin: 0;
  }
  .welcome-sub {
    font-size: 0.9rem;
    color: var(--color-text-secondary);
    margin: 0;
    max-width: 28ch;
  }

  /* Starter chip row — sits directly above the composer, secondary to
     it. The chips component handles the horizontal scroll + edge fade. */
  .starter-row {
    flex-shrink: 0;
    padding: 6px 0 2px;
  }
  /* Contextual follow-ups under the latest response. Negative inset
     lets the row use the message column's full width for scrolling. */
  .context-row {
    margin: 8px -4px 0;
  }

  .msg {
    display: flex;
    min-width: 0;
  }
  .msg-user {
    justify-content: flex-end;
  }
  .bubble-user {
    max-width: 85%;
    padding: 9px 13px;
    border-radius: 15px 15px 4px 15px;
    background-color: var(--color-action);
    color: var(--color-on-action);
    font-size: 0.92rem;
    line-height: 1.4;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  /* Attached photo inside the member's own bubble. Capped so a portrait
     shot can't push the answer off-screen. */
  .bubble-photo {
    display: block;
    max-width: 100%;
    max-height: 200px;
    border-radius: 10px;
    object-fit: cover;
  }
  .bubble-photo + .bubble-text {
    display: block;
    margin-top: 7px;
  }
  .msg-cheffy {
    gap: 8px;
    align-items: flex-start;
  }
  .cheffy-side {
    min-width: 0;
    flex: 1;
  }
  .pending {
    display: inline-flex;
    align-items: center;
    gap: 9px;
    padding: 9px 13px;
    border-radius: 15px 15px 15px 4px;
    background-color: var(--color-bg-secondary);
    border: 1px solid var(--color-input-border);
    color: var(--color-text-secondary);
    font-size: 0.88rem;
  }
  .dots {
    display: inline-flex;
    gap: 3px;
  }
  .dots i {
    width: 5px;
    height: 5px;
    border-radius: 999px;
    background-color: var(--color-primary);
    animation: cheffy-typing 1.2s ease-in-out infinite;
  }
  .dots i:nth-child(2) {
    animation-delay: 0.2s;
  }
  .dots i:nth-child(3) {
    animation-delay: 0.4s;
  }
  .cheffy-text {
    padding: 9px 13px;
    border-radius: 15px 15px 15px 4px;
    background-color: var(--color-bg-secondary);
    border: 1px solid var(--color-input-border);
    color: var(--color-text-primary);
    font-size: 0.92rem;
    line-height: 1.5;
    overflow-wrap: anywhere;
    word-break: break-word;
  }
  .cheffy-text :global(p) {
    margin: 0.3rem 0;
  }
  .cheffy-text :global(p:first-child) {
    margin-top: 0;
  }
  .cheffy-text :global(p:last-child) {
    margin-bottom: 0;
  }
  .cheffy-text :global(ul),
  .cheffy-text :global(ol) {
    margin: 0.3rem 0;
    padding-left: 1.2rem;
  }
  .cheffy-text :global(pre) {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .err {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 11px 13px;
    border-radius: 15px 15px 15px 4px;
    background-color: color-mix(in srgb, #ef4444 8%, var(--color-bg-secondary));
    border: 1px solid color-mix(in srgb, #ef4444 30%, transparent);
  }
  .err-line {
    font-size: 0.9rem;
    font-weight: 600;
    margin: 0;
  }
  .err-detail {
    font-size: 0.78rem;
    color: var(--color-text-secondary);
    margin: 0;
    overflow-wrap: anywhere;
  }
  .retry {
    align-self: flex-start;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    margin-top: 2px;
    min-height: 44px;
    padding: 0 14px;
    border-radius: 999px;
    border: 1.5px solid var(--color-caption);
    background: transparent;
    color: var(--color-primary);
    font-size: 0.82rem;
    font-weight: 600;
    cursor: pointer;
  }
  .retry:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 2px;
  }
  .retry:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  /* ── Quiet recipe divider (earlier chat, Check 16) ────────── */
  .recipe-divider {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 2px 0;
    color: var(--color-caption);
    font-size: 0.75rem;
    line-height: 1.25;
  }
  .recipe-divider::before,
  .recipe-divider::after {
    content: '';
    flex: 1;
    height: 1px;
    background-color: var(--color-input-border);
  }
  .recipe-divider span {
    max-width: 75%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .in-list-starters {
    margin: 0 -16px;
  }

  /* ── Recipe chip & disclosure ──────────────────────────────── */
  .recipe-chip {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    margin-bottom: 4px;
    padding: 4px 4px 4px 10px;
    border-radius: 12px;
    background-color: var(--color-bg-secondary);
    border: 1px solid var(--color-accent-gray);
    color: var(--color-text-primary);
  }
  .recipe-chip--photo {
    padding: 2px 4px 2px 10px;
    color: var(--color-caption);
  }
  .recipe-chip--too-long {
    border-color: color-mix(in srgb, var(--color-warning) 55%, var(--color-accent-gray));
    color: var(--color-warning);
  }
  .recipe-chip-body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .recipe-chip-line1 {
    margin: 0;
    font-size: 0.78rem;
    line-height: 1.25;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .recipe-chip-prefix {
    color: var(--color-caption);
    font-weight: 500;
  }
  .recipe-chip-title {
    color: var(--color-text-primary);
    font-weight: 600;
  }
  .recipe-chip-line2 {
    margin: 0;
    font-size: 0.72rem;
    line-height: 1.2;
    color: var(--color-caption);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .recipe-chip-line2.has-swaps {
    white-space: normal;
  }
  .recipe-chip-swaps {
    color: var(--color-warning);
    font-weight: 500;
    white-space: nowrap;
  }
  .recipe-chip-photo-line {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    font-size: 0.75rem;
    line-height: 1.25;
  }
  .recipe-chip-title-inline {
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--color-text-primary);
    font-weight: 500;
  }
  .recipe-chip-photo-sep,
  .recipe-chip-photo-notice {
    flex-shrink: 0;
    white-space: nowrap;
  }
  .recipe-chip-warning-body {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: flex-start;
    gap: 6px;
    font-size: 0.76rem;
    line-height: 1.3;
    color: var(--color-warning);
  }
  .recipe-chip-remove {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 44px;
    height: 44px;
    flex-shrink: 0;
    border-radius: 999px;
    border: 0;
    background: transparent;
    color: var(--color-caption);
    cursor: pointer;
    transition:
      background-color 140ms ease,
      color 140ms ease;
  }
  .recipe-chip-remove:hover {
    background-color: var(--color-hover-bg);
    color: var(--color-text-primary);
  }
  .recipe-chip-remove:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: -2px;
  }
  .recipe-disclosure {
    margin: 0 2px 6px;
    font-size: 0.7rem;
    line-height: 1.25;
    color: var(--color-caption);
  }

  /* ── Composer (fixed above the keyboard) ───────────────────── */
  .cheffy-composer {
    flex-shrink: 0;
    border-top: 1px solid var(--color-input-border);
    padding: 10px 12px calc(10px + env(safe-area-inset-bottom, 0px));
    background-color: var(--color-bg-primary);
  }
  .cheffy-dialog.short-vh .cheffy-composer {
    padding: 3px 10px calc(5px + env(safe-area-inset-bottom, 0px));
  }
  .cheffy-dialog.short-vh .recipe-chip {
    margin-bottom: 3px;
    padding: 1px 2px 1px 8px;
  }
  .cheffy-dialog.short-vh .recipe-chip-line1 {
    font-size: 0.74rem;
    line-height: 1.2;
  }
  .cheffy-dialog.short-vh .recipe-chip-line2 {
    font-size: 0.68rem;
    line-height: 1.15;
  }
  .cheffy-dialog.short-vh .recipe-disclosure {
    margin: 0 2px 4px;
    font-size: 0.65rem;
    line-height: 1.2;
  }
  .cheffy-dialog.short-vh .composer-input {
    max-height: 64px;
  }
  .scan-error {
    margin: 0 0 8px;
    font-size: 0.8rem;
    color: var(--color-danger);
  }
  /* Held-photo chip above the composer row. */
  .photo-chip {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 8px;
    padding: 5px 6px;
    border: 1px solid var(--color-input-border);
    border-radius: 12px;
  }
  .photo-chip-thumb {
    width: 38px;
    height: 38px;
    flex-shrink: 0;
    border-radius: 8px;
    object-fit: cover;
  }
  .photo-chip-name {
    flex: 1;
    min-width: 0;
    font-size: 0.8rem;
    color: var(--color-text-secondary);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .photo-chip-remove {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    flex-shrink: 0;
    border-radius: 999px;
    color: var(--color-text-secondary);
  }
  .photo-chip-remove:hover {
    background-color: var(--color-bg-secondary);
  }
  .photo-chip-row {
    margin: 0 -4px 8px;
  }
  .composer-row {
    display: flex;
    align-items: flex-end;
    gap: 6px;
  }
  .composer-icon,
  .composer-send {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 44px;
    height: 44px;
    flex-shrink: 0;
    border-radius: 999px;
    border: 0;
    cursor: pointer;
  }
  .composer-icon {
    background: transparent;
    color: var(--color-text-secondary);
  }
  .composer-icon:hover:not(:disabled) {
    background-color: var(--color-input-bg);
  }
  .composer-send {
    background-color: var(--color-action);
    color: var(--color-on-action);
    transition: filter 140ms ease;
  }
  .composer-send:hover:not(:disabled) {
    filter: brightness(1.06);
  }
  .composer-icon:disabled,
  .composer-send:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .composer-input {
    flex: 1;
    min-width: 0;
    min-height: 44px;
    max-height: 132px;
    padding: 10px 14px;
    border-radius: 18px;
    border: 1px solid var(--color-input-border);
    background-color: var(--color-input-bg);
    color: var(--color-text-primary);
    font-size: 16px; /* ≥16px stops iOS zoom-on-focus */
    line-height: 1.35;
    resize: none;
    overflow-y: hidden;
  }
  .composer-input:focus {
    outline: none;
    border-color: var(--color-primary);
  }

  /* ── Attachment action sheet ───────────────────────────────── */
  .attach-scrim {
    position: absolute;
    inset: 0;
    background: rgba(0, 0, 0, 0.25);
    border: 0;
    z-index: 6;
    cursor: default;
  }
  .attach-sheet {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: 7;
    display: flex;
    flex-direction: column;
    padding: 8px 8px calc(12px + env(safe-area-inset-bottom, 0px));
    background-color: var(--color-bg-secondary);
    border-top: 1px solid var(--color-input-border);
    border-radius: 16px 16px 0 0;
    box-shadow: 0 -8px 28px rgba(0, 0, 0, 0.25);
    animation: cheffy-slide-up 180ms ease-out;
  }
  .attach-item {
    display: flex;
    align-items: center;
    gap: 12px;
    width: 100%;
    min-height: 48px;
    padding: 0 14px;
    border-radius: 12px;
    background: transparent;
    border: 0;
    color: var(--color-text-primary);
    font-size: 0.95rem;
    font-weight: 500;
    cursor: pointer;
    text-align: left;
  }
  .attach-item:hover {
    background-color: var(--color-input-bg);
  }

  .primary-btn {
    min-height: 44px;
    padding: 0 20px;
    border-radius: 999px;
    border: 0;
    background-color: var(--color-action);
    color: var(--color-on-action);
    font-weight: 600;
    font-size: 0.95rem;
    cursor: pointer;
  }

  /* ── Soft conversion card (post-experience) ────────────────── */
  .conversion {
    margin: 6px auto 4px;
    width: 100%;
    max-width: 30ch;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 10px;
    text-align: center;
    padding: 18px 16px;
    border-radius: 16px;
    background-color: var(--color-bg-secondary);
    border: 1px solid var(--color-input-border);
  }
  .conv-title {
    font-size: 1.05rem;
    font-weight: 700;
    margin: 0;
    color: var(--color-text-primary);
  }
  .conv-body {
    font-size: 0.88rem;
    line-height: 1.45;
    color: var(--color-text-secondary);
    margin: 0;
  }
  .conv-actions {
    display: flex;
    flex-direction: column;
    gap: 8px;
    width: 100%;
    margin-top: 4px;
  }
  .conv-primary,
  .conv-ghost {
    min-height: 44px;
    padding: 0 18px;
    border-radius: 999px;
    font-weight: 600;
    font-size: 0.9rem;
    cursor: pointer;
  }
  .conv-primary {
    border: 0;
    background-color: var(--color-action);
    color: var(--color-on-action);
    transition: filter 140ms ease;
  }
  .conv-primary:hover {
    filter: brightness(1.06);
  }
  .conv-ghost {
    background: transparent;
    border: 0;
    color: var(--color-text-secondary);
  }
  .conv-ghost:hover {
    color: var(--color-text-primary);
  }

  @keyframes cheffy-fade {
    from {
      opacity: 0;
    }
    to {
      opacity: 1;
    }
  }
  @keyframes cheffy-slide-up {
    from {
      transform: translateY(100%);
    }
    to {
      transform: translateY(0);
    }
  }
  @keyframes cheffy-pop {
    from {
      opacity: 0;
    }
    to {
      opacity: 1;
    }
  }
  @keyframes cheffy-typing {
    0%,
    60%,
    100% {
      opacity: 0.3;
      transform: translateY(0);
    }
    30% {
      opacity: 1;
      transform: translateY(-3px);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .cheffy-dialog,
    .cheffy-backdrop,
    .attach-sheet {
      animation: none;
    }
    .dots i {
      animation: none;
      opacity: 0.6;
    }
  }
</style>
