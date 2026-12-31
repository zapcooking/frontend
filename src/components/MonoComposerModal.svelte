<script context="module" lang="ts">
  let draftsAnswered = 0;
</script>

<script lang="ts">
  /**
   * The monocomposer over the page: the app's Modal (the dark, translucent
   * backdrop, Escape to close; full screen on phones) with the
   * composer mounted inside. The modal is the sheet — the composer drops
   * its own card. Drafts save as you type, so closing loses nothing.
   */
  import Modal from './Modal.svelte';
  import ArrowLeftIcon from 'phosphor-svelte/lib/ArrowLeft';
  import { onDestroy } from 'svelte';
  import { get } from 'svelte/store';
  import { page } from '$app/stores';
  import {
    monoComposerTab,
    closeMonoComposer,
    openMonoComposer,
    openMonoComposerDrafts,
    openMonoNoteDraft,
    openMonoRead,
    openMonoRecipe,
    openMonoReply,
    monoComposerDraftsRequest,
    monoQuotedNote,
    monoPrefillText,
    monoRestore,
    monoSchedulePreset,
    monoRelayMode,
    monoReplyContext,
    monoRecipeDraftId,
    monoComposerDraftId,
    monoSwitch,
    switchMonoReplyQuote,
    clearMonoQuotedNote,
    type MonoReplyContext
  } from '$lib/monoComposerStore';
  import { composerExpanded } from '$lib/composerSize';
  import { showToast } from '$lib/toast';
  import { requireAuth } from '$lib/auth/requireAuth';
  import type { MonoTab, SavedDraft } from '$lib/sidecar/mount';

  type Handle = {
    destroy(): void;
    setTab(tab: MonoTab): void;
    showDrafts(): void;
    openRecipeDraft?(draftId: string | null): void;
    openComposerDraft?(draftId: string): void;
  };

  let open = false;
  let container: HTMLDivElement | null = null;
  let handle: Handle | null = null;
  let mounting = false;
  let mountError = '';
  let modalSuspended = false;
  let posting = false;
  let mountSeq = 0;
  let mountAbort: AbortController | null = null;
  let mountedReplyContext: MonoReplyContext | null = null;

  $: open = $monoComposerTab !== null;
  // `?dry=1` keeps a post off the relays, as on /compose.
  $: live = !$page.url.searchParams.has('dry');

  $: if (open && container && handle && $monoReplyContext !== mountedReplyContext) {
    unmount();
  }
  $: if (open && container && !handle && !mounting && !mountError) void mount();
  $: if (!open) unmount();
  $: if (handle && $monoComposerTab) handle.setTab($monoComposerTab);
  $: if (handle && $monoRecipeDraftId) {
    const req = $monoRecipeDraftId;
    monoRecipeDraftId.set(null);
    handle.openRecipeDraft?.(req === '__new__' ? null : req);
  }
  $: if (handle && $monoComposerDraftId) {
    const req = $monoComposerDraftId;
    monoComposerDraftId.set(null);
    handle.openComposerDraft?.(req);
  }

  // "Open on drafts" (the + menu's Drafts): answered once the composer is
  // up, and again for each new ask while it stays open. `draftsAnswered` is
  // the module's: the first ask is what loads this component.
  $: if (handle && $monoComposerDraftsRequest !== draftsAnswered) {
    draftsAnswered = $monoComposerDraftsRequest;
    handle.showDrafts();
  }

  function isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === 'AbortError';
  }

  function handleClose() {
    // Closed before it could show the drafts it was asked for: that ask is over.
    draftsAnswered = get(monoComposerDraftsRequest);
    clearMonoQuotedNote();
    monoPrefillText.set(null);
    monoRestore.set(null);
    monoSchedulePreset.set(null);
    monoRelayMode.set(null);
    monoReplyContext.set(null);
    monoRecipeDraftId.set(null);
    monoComposerDraftId.set(null);
    closeMonoComposer();
  }

  /** Back to the draft that closing just saved. */
  function reopen(saved: SavedDraft) {
    if (posting) {
      showToast('info', 'Still posting. Try again in a moment.');
      return;
    }
    if (saved.reply) openMonoReply(saved.reply);
    else if (!saved.id) openMonoComposerDrafts();
    else if (saved.tab === 'recipes') openMonoRecipe(saved.id);
    else if (saved.tab === 'reads') openMonoRead(saved.id);
    else openMonoNoteDraft(saved.id, saved.tab === 'polls' ? 'poll' : 'note');
  }

  async function handleRequestSignIn() {
    const returnTab = $monoComposerTab ?? 'notes';
    const returnReply = get(monoReplyContext);
    // Step the composer modal aside so the sign-in dialog sits cleanly above
    // the page, then reopen if signed in.
    closeMonoComposer();
    const ok = await requireAuth({
      kind: returnReply ? 'reply' : 'post',
      reason: returnReply ? 'Sign in to reply' : 'Sign in to post'
    });
    if (ok) {
      if (returnReply) openMonoReply(returnReply);
      else openMonoComposer(returnTab);
    }
  }

  async function mount() {
    if (!container || !$monoComposerTab) return;
    mountAbort?.abort();
    const controller = new AbortController();
    mountAbort = controller;
    const seq = ++mountSeq;
    mounting = true;
    mountError = '';
    try {
      const { mountMonoComposer } = await import('$lib/sidecar/mount');
      if (seq !== mountSeq || controller.signal.aborted || !container || !$monoComposerTab) return;
      const initialQuote = get(monoQuotedNote);
      const initialText = get(monoPrefillText);
      const initialRestore = get(monoRestore);
      const initialSchedulePreset = get(monoSchedulePreset);
      const initialRelayMode = get(monoRelayMode);
      const replyContext = get(monoReplyContext);
      const switched = get(monoSwitch);
      const initialRecipeDraftReq = get(monoRecipeDraftId);
      const initialComposerDraftReq = get(monoComposerDraftId);
      mountedReplyContext = replyContext;
      // Consume one-shot payloads on mount so reopening does not replay them.
      if (initialText !== null) monoPrefillText.set(null);
      if (initialRestore !== null) monoRestore.set(null);
      if (initialSchedulePreset !== null) monoSchedulePreset.set(null);
      if (initialRelayMode !== null) monoRelayMode.set(null);
      if (initialRecipeDraftReq !== null) monoRecipeDraftId.set(null);
      if (initialComposerDraftReq !== null) monoComposerDraftId.set(null);

      const mounted = await mountMonoComposer(container, {
        tab: $monoComposerTab,
        live,
        inModal: true,
        signal: controller.signal,
        initialQuote,
        initialText,
        initialRestore,
        initialSchedulePreset,
        initialRelayMode,
        replyContext,
        initialRecipeDraftId: initialRecipeDraftReq,
        initialComposerDraftId: initialComposerDraftReq,
        initialSend: switched?.send,
        initialPow: switched?.pow,
        quoteWasReply: switched && 'from' in switched ? switched.from : null,
        onSwitch: switchMonoReplyQuote,
        expanded: get(composerExpanded),
        onExpandedChange: (on) => composerExpanded.set(on),
        onClose: handleClose,
        onReopen: reopen,
        onRequestSignIn: () => void handleRequestSignIn(),
        onModalSuspend: (suspended) => {
          if (seq === mountSeq) modalSuspended = suspended;
        },
        onPostingChange: (on) => {
          if (seq === mountSeq) posting = on;
        },
        // Switching tabs inside the composer keeps the store in step, so
        // reopening lands where you left it.
        onTabChange: (tab) => {
          if (seq === mountSeq && $monoComposerTab !== null && $monoComposerTab !== tab) {
            monoComposerTab.set(tab);
          }
        }
      });
      if (seq !== mountSeq || controller.signal.aborted || !$monoComposerTab) {
        mounted.destroy();
        return;
      }
      handle = mounted;
    } catch (e) {
      if (seq !== mountSeq || controller.signal.aborted || isAbortError(e)) return;
      mountError = String((e as Error)?.message || e);
      console.error('[compose] mount failed', e);
    } finally {
      if (seq === mountSeq) {
        mounting = false;
        if (mountAbort === controller) mountAbort = null;
      }
    }
  }

  function retryMount() {
    mountError = '';
    if (open && container && !handle && !mounting) void mount();
  }

  function unmount() {
    mountSeq++;
    mountAbort?.abort();
    mountAbort = null;
    mounting = false;
    mountError = '';
    modalSuspended = false;
    posting = false;
    mountedReplyContext = null;
    handle?.destroy();
    handle = null;
  }

  onDestroy(unmount);
</script>

<!-- No Modal close button: the composer draws its own at the end of its
     head row, in the content column beside the drafts folder. Escape still
     closes through Modal; a click on the background does not. -->
<Modal bind:open cleanup={handleClose} dismissOnBackdrop={false} suspended={modalSuspended} locked={posting} noHeader wide fullScreenMobile reachBottom expanded={$composerExpanded}>
  <!-- Expanded, the way out is here, in place of the composer's own close button. -->
  <svelte:fragment slot="bar">
    <button
      type="button"
      class="composer-back"
      title="Save draft and go back"
      aria-label="Save draft and go back"
      disabled={posting}
      on:click={handleClose}
    >
      <span class="composer-back-arrow"><ArrowLeftIcon size={16} weight="bold" /></span>
      <img src="/zapcooking-text-light.svg" class="h-[22px] w-auto dark:hidden" alt="" />
      <img src="/zapcooking-text-dark.svg" class="h-[22px] w-auto hidden dark:block" alt="" />
    </button>
  </svelte:fragment>
  <h2 id="title" class="sr-only">Composer</h2>
  {#if mountError}
    <div class="mount-error-box" role="alert">
      <p class="mount-error">The composer failed to load: {mountError}</p>
      <button type="button" class="mount-retry" on:click={retryMount}>Retry</button>
    </div>
  {/if}
  <div bind:this={container} class="mono-modal-mount"></div>
</Modal>

<style>
  /* The arrow and the logo are one button: both save the draft and go back. */
  .composer-back {
    display: inline-flex;
    align-items: center;
    height: 44px;
    padding: 0;
    border-radius: 9999px;
    color: var(--color-text-primary);
    cursor: pointer;
  }
  .composer-back-arrow {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 44px;
    height: 44px;
    position: relative;
  }
  /* As tall as the logo beside it, inside the 44px target. */
  .composer-back-arrow::before {
    content: '';
    position: absolute;
    inset: 10px;
    border-radius: 9999px;
    transition: background-color 0.15s ease-out;
  }
  .composer-back:disabled {
    cursor: default;
  }
  .composer-back:disabled .composer-back-arrow {
    opacity: 0.4;
  }
  .composer-back:hover:not(:disabled) .composer-back-arrow::before {
    background-color: color-mix(in srgb, var(--color-text-primary) 8%, transparent);
  }
  .mono-modal-mount {
    min-height: 300px;
    /* Fills the dialog, so on a phone the composer can put Post at the
       bottom of the screen. */
    flex: 1 1 auto;
    display: flex;
    flex-direction: column;
  }
  .mount-error-box {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 12px;
  }
  .mount-error {
    color: var(--color-danger, #f66);
    font-size: 13px;
    margin: 0;
  }
  .mount-retry {
    border: 1px solid currentColor;
    border-radius: 6px;
    padding: 4px 10px;
    font-size: 12px;
    background: transparent;
    color: var(--color-text-primary);
    cursor: pointer;
    flex-shrink: 0;
  }
</style>
