<script lang="ts">
  /**
   * The monocomposer over the page: the app's Modal (the dark, translucent
   * backdrop, Escape and backdrop-click to close; full screen on phones) with the
   * composer mounted inside. The modal is the sheet — the composer drops
   * its own card. Drafts save as you type, so closing loses nothing.
   */
  import Modal from './Modal.svelte';
  import { onDestroy } from 'svelte';
  import { page } from '$app/stores';
  import { monoComposerTab, closeMonoComposer, monoComposerDraftsRequest } from '$lib/monoComposerStore';
  import type { MonoTab } from '$lib/sidecar/mount';

  type Handle = { destroy(): void; setTab(tab: MonoTab): void; showDrafts(): void };

  let open = false;
  let container: HTMLDivElement | null = null;
  let handle: Handle | null = null;
  let mounting = false;
  let mountError = '';
  let modalSuspended = false;
  let mountSeq = 0;
  let mountAbort: AbortController | null = null;

  $: open = $monoComposerTab !== null;
  // `?dry=1` keeps a post off the relays, as on /compose.
  $: live = !$page.url.searchParams.has('dry');

  $: if (open && container && !handle && !mounting && !mountError) void mount();
  $: if (!open) unmount();
  $: if (handle && $monoComposerTab) handle.setTab($monoComposerTab);

  // "Open on drafts" (the + menu's Drafts): answered once the composer is
  // up, and again for each new ask while it stays open.
  let draftsAnswered = $monoComposerDraftsRequest;
  $: if (handle && $monoComposerDraftsRequest !== draftsAnswered) {
    draftsAnswered = $monoComposerDraftsRequest;
    handle.showDrafts();
  }

  function isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === 'AbortError';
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
      const mounted = await mountMonoComposer(container, {
        tab: $monoComposerTab,
        live,
        inModal: true,
        signal: controller.signal,
        onClose: closeMonoComposer,
        onModalSuspend: (suspended) => {
          if (seq === mountSeq) modalSuspended = suspended;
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
    handle?.destroy();
    handle = null;
  }

  onDestroy(unmount);
</script>

<!-- No Modal close button: the composer draws its own at the end of its
     head row, in the content column beside the drafts folder. Escape and
     the backdrop still close through Modal. -->
<Modal bind:open cleanup={closeMonoComposer} suspended={modalSuspended} noHeader wide fullScreenMobile>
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
  .mono-modal-mount {
    min-height: 420px;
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
