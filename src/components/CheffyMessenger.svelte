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
  import { browser } from '$app/environment';
  import { goto } from '$app/navigation';
  import { ndk, userPublickey } from '$lib/nostr';
  import {
    membershipStatusMap,
    queueMembershipLookup,
    type MembershipStatus
  } from '$lib/stores/membershipStatus';
  import { parseMarkdown, mentionNamesVersion } from '$lib/parser';
  import { PROMPT_PLACEHOLDERS, SCAN_ERROR_LINE, photoFormatLine } from '$lib/cheffy';
  import { fileToBase64, identifyPhotoFile, PHOTO_MAX_BYTES } from '$lib/photoAsk';
  import { scanFridgePhoto } from '$lib/photoScan';
  import {
    cheffyOpen,
    cheffyThread,
    cheffyMemoryChange,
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
    closeCheffy
  } from '$lib/stores/cheffyChat';
  import { CHEFFY_TRIAL_LIMIT, CHEFFY_TRIAL_PROMPT_CHARS } from '$lib/cheffyTrial';
  import CheffyAvatar from './CheffyAvatar.svelte';
  import CheffyRecipeCard from './CheffyRecipeCard.svelte';
  import CheffySuggestionChips, {
    STARTER_SUGGESTIONS,
    CONTEXT_RECIPE,
    CONTEXT_GENERAL,
    PHOTO_ASK_SUGGESTIONS,
    type CheffySuggestion
  } from './CheffySuggestionChips.svelte';
  import XIcon from 'phosphor-svelte/lib/X';
  import CaretDownIcon from 'phosphor-svelte/lib/CaretDown';
  import DotsThreeIcon from 'phosphor-svelte/lib/DotsThreeOutline';
  import PaperclipIcon from 'phosphor-svelte/lib/Paperclip';
  import PaperPlaneIcon from 'phosphor-svelte/lib/PaperPlaneTilt';
  import ArrowsClockwiseIcon from 'phosphor-svelte/lib/ArrowsClockwise';
  import CameraIcon from 'phosphor-svelte/lib/Camera';
  import ImageIcon from 'phosphor-svelte/lib/Image';
  import LinkIcon from 'phosphor-svelte/lib/LinkSimple';
  import ClipboardIcon from 'phosphor-svelte/lib/ClipboardText';
  import ScanIcon from 'phosphor-svelte/lib/Scan';
  import CheffyProfileControl from './kitchenProfile/CheffyProfileControl.svelte';
  import CheffyRememberCard from './kitchenProfile/CheffyRememberCard.svelte';
  import CheffyMemoryNotice from './kitchenProfile/CheffyMemoryNotice.svelte';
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

  // ── Layout mode ────────────────────────────────────────────────
  let isDesktop = false; // ≥1024px → non-modal floating panel
  $: isModal = !isDesktop;

  let dialogEl: HTMLDivElement;
  let listEl: HTMLDivElement;
  let composerEl: HTMLTextAreaElement;

  // ── Composer ───────────────────────────────────────────────────
  let placeholderIndex = 0;
  let placeholderTimer: ReturnType<typeof setInterval>;
  // With a photo attached the composer is asking about it, so the
  // rotating cooking placeholders would be misleading.
  $: placeholder = attachedPhoto ? 'Ask about this photo…' : PROMPT_PLACEHOLDERS[placeholderIndex];
  // A photo alone is a valid send — the server fills in the question.
  $: canSend = ($cheffyDraft.trim().length > 0 || attachedPhoto !== null) && !$cheffyLoading;

  async function autoSize() {
    await tick();
    if (!composerEl) return;
    composerEl.style.height = 'auto';
    composerEl.style.height = `${Math.min(composerEl.scrollHeight, 132)}px`;
  }
  $: if (browser) {
    $cheffyDraft;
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
  // `send` chips fire immediately; `populate` chips drop text into the
  // composer for the user to finish (without clobbering an existing
  // draft). Contextual chips attach only to the latest response.
  $: lastMsgId = $cheffyThread[$cheffyThread.length - 1]?.id;

  async function handleSuggestion(s: CheffySuggestion) {
    // While a photo is held, even a 'send' chip only seeds the composer:
    // sendCheffy would fire a text-only turn and strand the attachment.
    // The send button is what carries the file.
    if (s.behavior === 'send' && !attachedPhoto) {
      sendCheffy(s.prompt);
      return;
    }
    // populate: only seed the composer when it's empty so we never
    // overwrite what the user already typed.
    if ($cheffyDraft.trim().length === 0) {
      cheffyDraft.set(s.prompt);
    }
    await tick();
    if (composerEl) {
      composerEl.focus();
      const end = composerEl.value.length;
      composerEl.setSelectionRange(end, end);
    }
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
    [...$cheffyThread].reverse().find((m) => m.role === 'user' && m.kind === 'text')?.content ??
    '';
  // The cook's earlier messages in this chat: a one-time request there keeps
  // winning over saved preferences until Start over.
  $: earlierUserMessages = $cheffyThread
    .filter((m) => m.role === 'user' && m.kind === 'text' && m.content.trim())
    .map((m) => m.content);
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
    const file = inputEl.files?.[0];
    // Reset immediately so re-picking the same file still fires change.
    if (inputEl) inputEl.value = '';
    if (!file) return;
    if (!(await identifyPhotoFile(file))) {
      scanError = photoFormatLine(file.type);
      return;
    }
    if (file.size > PHOTO_MAX_BYTES) {
      scanError = 'That image is a little big — try one under 10MB.';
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
    const file = inputEl.files?.[0];
    if (!file) return;
    if (!(await identifyPhotoFile(file))) {
      scanError = photoFormatLine(file.type);
      return;
    }
    if (file.size > PHOTO_MAX_BYTES) {
      scanError = 'That image is a little big — try one under 10MB.';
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

  function lockScroll() {
    appScroll = document.getElementById('app-scroll');
    if (appScroll) {
      savedOverflow = appScroll.style.overflow;
      // Lock the actual scroll container — scrollTop is retained, so the
      // homepage position is preserved and restored on close.
      appScroll.style.overflow = 'hidden';
    }
  }
  function unlockScroll() {
    if (appScroll) appScroll.style.overflow = savedOverflow;
    appScroll = null;
  }

  function syncViewport() {
    if (!browser || !dialogEl) return;
    const vv = window.visualViewport;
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
    await tick();
    syncViewport();
    // Focus the dialog (not the composer) so screen-reader users land
    // inside without forcing the mobile keyboard open immediately.
    dialogEl?.focus();
    scheduleScroll();
  }

  function onClose() {
    unlockScroll();
    window.visualViewport?.removeEventListener('resize', syncViewport);
    window.visualViewport?.removeEventListener('scroll', syncViewport);
    menuOpen = false;
    attachOpen = false;
    // Return focus to whatever opened the messenger. The header
    // IntelligenceMenu unmounts on selection, so its "Ask Cheffy" item
    // (the prevFocus at open time) is detached by now and .focus() would
    // no-op, dropping focus to <body>. Fall back to the header's stable
    // Intelligence trigger in that case so keyboard focus is never lost.
    // The trigger must be VISIBLE to take focus: below xl the sidebar's
    // copy sits earlier in the DOM but is display:none, so the first match
    // would no-op and drop focus to <body>.
    const target =
      prevFocus && prevFocus.isConnected
        ? prevFocus
        : [...document.querySelectorAll<HTMLElement>('.zh-intelligence-btn')].find(
            (el) => el.getClientRects().length > 0
          );
    target?.focus?.();
  }

  $: if (browser && $cheffyOpen !== wasOpen) {
    wasOpen = $cheffyOpen;
    if ($cheffyOpen) onOpen();
    else onClose();
  }

  // ── Focus trap (modal only) + Escape ───────────────────────────
  function onDialogKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault();
      if (attachOpen) attachOpen = false;
      else if (menuOpen) menuOpen = false;
      else closeCheffy();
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
    const mq = window.matchMedia('(min-width: 1024px)');
    isDesktop = mq.matches;
    const onMq = (e: MediaQueryListEvent) => {
      isDesktop = e.matches;
      syncViewport();
    };
    mq.addEventListener('change', onMq);

    placeholderTimer = setInterval(() => {
      placeholderIndex = (placeholderIndex + 1) % PROMPT_PLACEHOLDERS.length;
    }, 4000);

    return () => mq.removeEventListener('change', onMq);
  });

  onDestroy(() => {
    unsub();
    if (placeholderTimer) clearInterval(placeholderTimer);
    clearAttachedPhoto();
    if (browser && $cheffyOpen) onClose();
  });
</script>

{#if $cheffyOpen}
  <!-- Backdrop: modal only (hidden on desktop so the page stays usable) -->
  <button
    type="button"
    class="cheffy-backdrop"
    aria-label="Close Cheffy"
    tabindex="-1"
    on:click={() => closeCheffy()}
  ></button>

  <!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
  <!-- The dialog handles Escape + Tab focus-trap; keydown here is correct. -->
  <div
    class="cheffy-dialog"
    bind:this={dialogEl}
    role="dialog"
    aria-modal={isModal}
    aria-labelledby="cheffy-dialog-title"
    tabindex="-1"
    on:keydown={onDialogKeydown}
  >
    <!-- sr-only live region for status -->
    <div class="sr-only" aria-live="polite" aria-atomic="true">{$cheffyAnnounce}</div>

    <!-- Drag handle (visual affordance for the mobile sheet) -->
    <div class="drag-handle" aria-hidden="true"><span></span></div>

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
                  startOverCheffy();
                }}
                disabled={$cheffyLoading || $cheffyThread.length === 0}
              >
                Start over
              </button>
              <button type="button" role="menuitem" class="menu-item" on:click={openFullPage}>
                Open full Cheffy
              </button>
            </div>
          {/if}
        </div>
        <button
          type="button"
          class="icon-btn"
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
        <CheffyAvatar size={72} expression="neutral" variant="character" />
        <p>Unlock with your passkey to cook with Cheffy.</p>
        {#if $hasHeldCheffyMessage}
          <p role="status">Your message wasn’t sent. Unlock to send it.</p>
        {/if}
        <ContinueAsChip pubkey={$lockedVaultPubkey} />
      </div>
    {:else if showSignInGate}
      <!-- Sign-in gate -->
      <div class="cheffy-gate">
        <CheffyAvatar size={72} expression="neutral" variant="character" />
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
      </div>
    {:else if showTrialLoading}
      <div class="cheffy-gate" role="status">
        <CheffyAvatar size={72} expression="neutral" variant="character" />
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
               composer, not here, so users can also just start typing. -->
          <div class="welcome">
            <CheffyAvatar size={64} expression="happy" variant="character" />
            <p class="welcome-q">What are we cooking?</p>
            <p class="welcome-sub">Ask anything, or pick a place to start.</p>
          </div>
        {:else}
          {#each $cheffyThread as m (m.id)}
            {#if m.role === 'user'}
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
                          on:click={() => retryCheffy()}
                          disabled={$cheffyLoading}
                        >
                          <ArrowsClockwiseIcon size={13} /> Try again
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
                      <!-- Sanitized via parseMarkdown → sanitizeHTML. -->
                      <!-- $mentionNamesVersion re-renders when a queued
                           mention-name lookup lands. -->
                      <!-- eslint-disable-next-line svelte/no-at-html-tags -->
                      {@html parseMarkdown(m.content, $mentionNamesVersion)}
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

        {#if inExperience && $cheffyConversion}
          <!-- Keep the conversation visible after the three free replies. -->
          <div class="conversion" role="group" aria-label="Keep cooking with Cheffy">
            <CheffyAvatar size={44} expression="happy" variant="character" />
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

      <!-- Starter suggestions — a single scrollable row directly above
           the composer; removed once the conversation begins, the
           conversion card takes over, or a photo is attached (its own
           chips are the relevant ones then, and two rows read as one). -->
      {#if $cheffyThread.length === 0 && !$cheffyConversion && !attachedPhoto}
        <div class="starter-row">
          <CheffySuggestionChips
            suggestions={STARTER_SUGGESTIONS}
            ariaLabel="Cheffy conversation suggestions"
            onSelect={handleSuggestion}
          />
        </div>
      {/if}

      <!-- Composer — usable during a member chat and during the preview
           turns; replaced by the conversion card once they're spent. -->
      {#if !$cheffyConversion}
        <!-- Fixed composer -->
        <div class="cheffy-composer">
          {#if inExperience}<p class="text-xs text-caption" role="status">
              {CHEFFY_TRIAL_LIMIT - $cheffyExperienceCount} of {CHEFFY_TRIAL_LIMIT} free messages left
            </p>{/if}
          {#if scanError}
            <p class="scan-error" role="alert">{scanError}</p>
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
          <!-- Cooking preferences beta (renders nothing while the flag is off). -->
          <CheffyMemoryNotice compact change={$cheffyMemoryChange} />
          <CheffyRememberCard
            message={lastUserMessage}
            skipFields={$cheffyMemoryChange?.entries.map((e) => e.field) ?? []}
          />
          {#if !attachedPhoto}
            <CheffyProfileControl
              compact
              prompt={$cheffyDraft}
              mode="chat"
              earlierMessages={earlierUserMessages}
            />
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
                  <ArrowsClockwiseIcon size={20} class="animate-spin" />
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
                <ArrowsClockwiseIcon size={18} class="animate-spin" />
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
               that does bind is identifyPhotoFile() in the change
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

  /* Desktop: bottom-right floating panel; page behind stays usable. */
  @media (min-width: 1024px) {
    .cheffy-backdrop {
      display: none;
    }
    .cheffy-dialog {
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
    width: 40px;
    height: 40px;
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
    gap: 5px;
    margin-top: 2px;
    padding: 5px 11px;
    border-radius: 999px;
    border: 1px solid var(--color-input-border);
    background: transparent;
    color: var(--color-primary);
    font-size: 0.78rem;
    font-weight: 600;
    cursor: pointer;
  }
  .retry:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  /* ── Composer (fixed above the keyboard) ───────────────────── */
  .cheffy-composer {
    flex-shrink: 0;
    border-top: 1px solid var(--color-input-border);
    padding: 10px 12px calc(10px + env(safe-area-inset-bottom, 0px));
    background-color: var(--color-bg-primary);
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
    padding: 11px 14px;
    border-radius: 18px;
    border: 1px solid var(--color-input-border);
    background-color: var(--color-input-bg);
    color: var(--color-text-primary);
    font-size: 16px; /* ≥16px stops iOS zoom-on-focus */
    line-height: 1.35;
    resize: none;
    overflow-y: auto;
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
