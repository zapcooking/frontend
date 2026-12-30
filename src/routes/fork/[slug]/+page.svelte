<script lang="ts">
  import { browser } from '$app/environment';
  import { goto } from '$app/navigation';
  import { page } from '$app/stores';
  import { onDestroy, onMount, tick } from 'svelte';
  import { NDKEvent } from '@nostr-dev-kit/ndk';
  import { nip19 } from 'nostr-tools';
  import { signInPath } from '$lib/auth/signInReturn';
  import { isHiddenRecipeEvent } from '$lib/consts';
  import { onDraftOwnerChange } from '$lib/draftOwner';
  import { ndk, userPublickey } from '$lib/nostr';
  import { openRecipe } from '$lib/openRecipe';
  import { isTombstone, ownRelayAddressOf } from '$lib/ownRelayRecipe';
  import { formatCoordinate } from '$lib/coordinate';
  import { beforeEditing } from '$lib/recipeVersions';
  import RecipeEditDialog from '../../../components/RecipeEditDialog.svelte';
  import { recipeStateFromEvent, type RecipeEditorState } from '$lib/sidecar/recipeBridge';
  import type { MonoTab } from '$lib/sidecar/mount';

  type Handle = {
    destroy(): void;
    setTab(tab: MonoTab): void;
    showDrafts(): void;
  };

  let currentSlug = '';
  let loading = true;
  let errorMessage = '';
  /** Deleted somewhere else, so the editor doesn't open. */
  let deleted = false;
  let container: HTMLDivElement | null = null;
  let handle: Handle | null = null;
  let destroyed = false;
  let loadSeq = 0;

  $: live = !$page.url.searchParams.has('dry');

  function teardown() {
    handle?.destroy();
    handle = null;
  }

  const stopOwnerWatch = onDraftOwnerChange((from, to) => {
    if (!from) return;
    loadSeq++;
    teardown();
    syncDraftUrl(null);
    if (!to) {
      void goto(signInPath());
      return;
    }
    if (currentSlug) void loadData(currentSlug);
  });

  /** Once there are changes they are a draft, so a reload has to open that instead. */
  let atDraft = false;
  function syncDraftUrl(draftId: string | null) {
    const path = (draft: boolean) => (draft ? '/create' : `/fork/${currentSlug}`);
    const url = new URL(window.location.href);
    // Going back changes the address before this page is gone.
    if (url.pathname !== path(atDraft)) return;
    atDraft = !!draftId;
    url.pathname = path(atDraft);
    if (draftId) url.searchParams.set('draft', draftId);
    else if (url.searchParams.has('draft')) url.searchParams.delete('draft');
    if (url.href !== window.location.href) {
      window.history.replaceState(window.history.state, '', url.toString());
    }
  }

  async function mountEditor(initialRecipeState: RecipeEditorState, seq: number) {
    await tick();
    if (destroyed || seq !== loadSeq || !container) return;
    teardown();
    const { mountMonoComposer } = await import('$lib/sidecar/mount');
    if (destroyed || seq !== loadSeq || !container) return;
    const nextHandle = await mountMonoComposer(container, {
      tab: 'recipes',
      lockedTab: 'recipes',
      live,
      initialRecipeState,
      onRecipeDraftChange: (draftId) => {
        // Leaving saves the draft, and by then the address is the next page's.
        if (!destroyed && seq === loadSeq) syncDraftUrl(draftId);
      },
      onRecipePublished: ({ naddr, queued }) => {
        if (!queued && !destroyed && seq === loadSeq) {
          void goto(`/recipe/${naddr}`);
        }
      }
    });
    if (destroyed || seq !== loadSeq) {
      nextHandle.destroy();
      return;
    }
    handle = nextHandle;
  }

  async function loadData(slug: string) {
    const seq = ++loadSeq;
    loading = true;
    errorMessage = '';
    deleted = false;
    teardown();
    atDraft = false;

    try {
      let event: NDKEvent | undefined;
      let unchecked = false;
      if (slug.startsWith('naddr1')) {
        const decoded = nip19.decode(slug);
        if (decoded.type !== 'naddr') {
          errorMessage = 'Invalid recipe address.';
          loading = false;
          return;
        }
        const b = decoded.data;
        const publicCopy = $ndk.fetchEvent({
          '#d': [b.identifier],
          authors: [b.pubkey],
          kinds: [30023]
        });
        const e = await openRecipe(
          $ndk,
          { kind: 30023, pubkey: b.pubkey, identifier: b.identifier },
          publicCopy
        );
        if (seq !== loadSeq || destroyed) return;
        if (e) event = e;
        // The cook's own: publishing replaces it, so start from the newest version.
        if (b.pubkey === $userPublickey && !(event && isHiddenRecipeEvent(event))) {
          const shown = event && !isTombstone(event) ? event : null;
          const address = formatCoordinate({ kind: 30023, pubkey: b.pubkey, identifier: b.identifier });
          const found = await beforeEditing($ndk, address, shown);
          if (seq !== loadSeq || destroyed) return;
          if (found.status === 'deleted' || (event && !shown && found.status !== 'newer')) {
            deleted = true;
            loading = false;
            return;
          }
          if (found.status === 'newer') event = new NDKEvent($ndk, found.event);
          unchecked = found.status === 'not-checked';
        }
      } else {
        const e = await $ndk.fetchEvent(slug);
        if (seq !== loadSeq || destroyed) return;
        if (e) {
          event = e;
          const foundIdentifier = e.tags.find((z) => z[0] === 'd')?.[1];
          if (foundIdentifier && e.kind) {
            const c = nip19.naddrEncode({
              identifier: foundIdentifier,
              kind: e.kind,
              pubkey: e.author.hexpubkey
            });
            await goto(`/fork/${c}`, { replaceState: true });
            return;
          }
        } else {
          const ownAddr = await ownRelayAddressOf(slug, [30023]);
          if (seq !== loadSeq || destroyed) return;
          if (ownAddr) {
            await goto(`/fork/${nip19.naddrEncode(ownAddr)}`, { replaceState: true });
            return;
          }
        }
      }

      if (!event || isHiddenRecipeEvent(event)) {
        errorMessage = 'Recipe not found.';
        loading = false;
        return;
      }

      const parsed = recipeStateFromEvent(event, $userPublickey);
      if ('error' in parsed) {
        errorMessage = `Error loading recipe to fork: ${parsed.error}`;
        loading = false;
        return;
      }

      loading = false;
      await mountEditor({ ...parsed, unchecked }, seq);
    } catch (e) {
      if (seq !== loadSeq || destroyed) return;
      errorMessage = e instanceof Error ? e.message : 'Failed to load recipe.';
      loading = false;
    }
  }

  onMount(() => {
    if ($userPublickey === '') {
      void goto(signInPath());
      return;
    }
    if ($page.params.slug) {
      currentSlug = $page.params.slug;
      void loadData(currentSlug);
    } else {
      loading = false;
      errorMessage = 'Recipe not found.';
    }
  });

  $: if (browser && $userPublickey !== '' && $page.params.slug && $page.params.slug !== currentSlug) {
    currentSlug = $page.params.slug;
    void loadData(currentSlug);
  }

  onDestroy(() => {
    destroyed = true;
    stopOwnerWatch();
    teardown();
  });
</script>

<svelte:head>
  <title>fork recipe - zap.cooking</title>
</svelte:head>

<div class="fork-mono-page">
  {#if loading}
    <p class="fork-mono-status" role="status">Loading recipe…</p>
  {:else if deleted}
    <RecipeEditDialog
      found={{ status: 'deleted', at: 0 }}
      opening
      onClose={() => void goto('/recent')}
    />
  {:else if errorMessage}
    <div class="fork-mono-error" role="alert">
      <p>{errorMessage}</p>
      <a href="/recent" class="fork-mono-back">Back to recipes</a>
    </div>
  {:else}
    <div class="fork-mono-host" bind:this={container}></div>
  {/if}
</div>

<style>
  .fork-mono-page {
    max-width: 760px;
    margin: 0 auto;
    padding: 8px 0 64px;
  }

  .fork-mono-host {
    min-height: 420px;
  }

  .fork-mono-status {
    text-align: center;
    padding: 48px 16px;
    color: var(--color-caption, #888);
    font-size: 0.95rem;
  }

  .fork-mono-error {
    max-width: 520px;
    margin: 32px auto;
    padding: 20px;
    border-radius: 12px;
    border: 1px solid var(--color-input-border, rgba(255, 255, 255, 0.14));
    text-align: center;
    color: var(--color-danger, #ef4444);
  }

  .fork-mono-back {
    display: inline-block;
    margin-top: 12px;
    color: var(--color-primary, #f97316);
    text-decoration: underline;
    font-size: 0.9rem;
  }
</style>
