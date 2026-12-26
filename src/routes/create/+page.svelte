<script lang="ts">
  import { browser } from '$app/environment';
  import { afterNavigate, goto } from '$app/navigation';
  import { page } from '$app/stores';
  import { onDestroy, onMount } from 'svelte';
  import { signInPath } from '$lib/auth/signInReturn';
  import { onDraftOwnerChange } from '$lib/draftOwner';
  import { initializeDraftStore } from '$lib/draftStore';
  import { userPublickey } from '$lib/nostr';
  import type { MonoTab } from '$lib/sidecar/mount';

  type Handle = {
    destroy(): void;
    setTab(tab: MonoTab): void;
    showDrafts(): void;
    openRecipeDraft?(draftId: string | null): void;
    saveRecipeDraftNow?(): boolean;
  };

  let container: HTMLDivElement | null = null;
  let handle: Handle | null = null;
  let mountError = '';
  let currentDraftId: string | null = null;
  let cancelListenerAttached = false;
  let destroyed = false;

  $: live = !$page.url.searchParams.has('dry');

  function syncDraftQuery(draftId: string | null) {
    // Leaving saves the draft, and by then the address is the next page's.
    if (destroyed) return;
    currentDraftId = draftId;
    if (!browser) return;
    const url = new URL(window.location.href);
    const prev = url.searchParams.get('draft');
    if (draftId) {
      if (prev === draftId) return;
      url.searchParams.set('draft', draftId);
    } else {
      if (!prev) return;
      url.searchParams.delete('draft');
    }
    window.history.replaceState(window.history.state, '', url.toString());
  }

  function handleCancelRequest(e: Event) {
    e.preventDefault();
    handle?.saveRecipeDraftNow?.();
    if (browser && window.history.length > 1) {
      window.history.back();
    } else {
      void goto('/recent');
    }
  }

  let mountSeq = 0;

  async function mountComposer(draftParam: string | null) {
    const seq = ++mountSeq;
    handle?.destroy();
    handle = null;
    mountError = '';
    currentDraftId = draftParam;

    try {
      const { mountMonoComposer } = await import('$lib/sidecar/mount');
      if (destroyed || seq !== mountSeq || !container) return;
      const nextHandle = await mountMonoComposer(container, {
        tab: 'recipes',
        live,
        initialRecipeDraftId: draftParam || '__new__',
        onRecipeDraftChange: (draftId) => {
          syncDraftQuery(draftId);
        }
      });
      if (destroyed || seq !== mountSeq) {
        nextHandle.destroy();
        return;
      }
      handle = nextHandle;
    } catch (e) {
      if (destroyed || seq !== mountSeq) return;
      mountError = e instanceof Error ? e.message : 'Could not load the recipe editor.';
    }
  }

  const stopOwnerWatch = onDraftOwnerChange((from, to) => {
    if (!from) return;
    if (!to) {
      mountSeq++;
      handle?.destroy();
      handle = null;
      void goto(signInPath());
      return;
    }
    syncDraftQuery(null);
    initializeDraftStore();
    void mountComposer(null);
  });

  onMount(async () => {
    if ($userPublickey === '') {
      await goto(signInPath());
      return;
    }

    initializeDraftStore();

    if (browser) {
      window.addEventListener('create-cancel-requested', handleCancelRequest);
      cancelListenerAttached = true;
    }

    const draftParam = $page.url.searchParams.get('draft');
    await mountComposer(draftParam);
  });

  afterNavigate(({ from, to }) => {
    if (!handle || from?.route.id !== to?.route.id) return;
    const nextDraft = to?.url.searchParams.get('draft') ?? null;
    if (nextDraft && nextDraft === currentDraftId) return;
    currentDraftId = nextDraft;
    handle.openRecipeDraft?.(nextDraft || null);
  });

  onDestroy(() => {
    destroyed = true;
    stopOwnerWatch();
    if (browser && cancelListenerAttached) {
      window.removeEventListener('create-cancel-requested', handleCancelRequest);
    }
    handle?.destroy();
    handle = null;
  });
</script>

<svelte:head>
  <title>create a recipe - zap.cooking</title>
</svelte:head>

<div class="create-mono-page">
  {#if mountError}
    <p class="create-mono-error" role="alert">{mountError}</p>
  {/if}
  <div class="create-mono-host" bind:this={container}></div>
</div>

<style>
  .create-mono-page {
    max-width: 760px;
    margin: 0 auto;
    padding: 8px 0 64px;
  }

  .create-mono-host {
    min-height: 420px;
  }

  .create-mono-error {
    color: var(--color-danger, #ef4444);
    font-size: 0.9rem;
    padding: 12px 16px;
  }
</style>
