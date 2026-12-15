<script lang="ts">
  import { onMount } from 'svelte';
  import { ndk, userPublickey } from '$lib/nostr';
  import {
    fetchHighlightsForAddress,
    publishHighlight,
    type HighlightItem
  } from '$lib/highlights';
  import CustomAvatar from './CustomAvatar.svelte';
  import CustomName from './CustomName.svelte';
  import HighlighterIcon from 'phosphor-svelte/lib/HighlighterCircle';
  import { formatCompactTime } from '$lib/utils';

  export let addressTag: string;
  export let eventId: string | undefined = undefined;
  export let authorPubkey: string | undefined = undefined;
  export let sourceUrl: string | undefined = undefined;

  let highlights: HighlightItem[] = [];
  let loading = false;
  let expanded = false;
  let showComposer = false;
  let excerptText = '';
  let commentText = '';
  let publishing = false;
  let feedback = '';
  let errorMessage = '';
  let loadedAddress = '';

  async function loadHighlights(addr: string) {
    if (!addr || !$ndk) return;
    loadedAddress = addr;
    loading = true;
    try {
      highlights = await fetchHighlightsForAddress($ndk, addr);
    } finally {
      loading = false;
    }
  }

  $: if (addressTag && addressTag !== loadedAddress && $ndk) {
    void loadHighlights(addressTag);
  }

  onMount(() => {
    if (addressTag && !loadedAddress && $ndk) {
      void loadHighlights(addressTag);
    }
  });

  function captureSelection() {
    if (typeof window === 'undefined') return;
    const selected = window.getSelection()?.toString()?.trim();
    if (selected) {
      excerptText = selected;
      showComposer = true;
      expanded = true;
    } else {
      showComposer = !showComposer;
      if (showComposer) expanded = true;
    }
  }

  async function handlePublish() {
    if (!excerptText.trim() || publishing) return;
    publishing = true;
    errorMessage = '';
    feedback = '';
    try {
      const ev = await publishHighlight($ndk, {
        text: excerptText.trim(),
        comment: commentText.trim() || undefined,
        addressTag,
        eventId,
        authorPubkey,
        sourceUrl
      });
      highlights = [
        {
          id: ev.id,
          pubkey: $userPublickey || ev.pubkey,
          content: excerptText.trim(),
          comment: commentText.trim() || undefined,
          addressTag,
          eventId,
          authorPubkey,
          sourceUrl,
          createdAt: ev.created_at || Math.floor(Date.now() / 1000),
          event: ev
        },
        ...highlights
      ];
      excerptText = '';
      commentText = '';
      showComposer = false;
      feedback = 'Highlight published (NIP-84).';
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : 'Failed to publish highlight.';
    } finally {
      publishing = false;
    }
  }
</script>

<section
  class="rounded-xl p-4 my-4"
  style="background-color: var(--color-input-bg); border: 1px solid var(--color-input-border);"
>
  <div class="flex flex-wrap items-center justify-between gap-2">
    <button
      type="button"
      on:click={() => (expanded = !expanded)}
      class="flex items-center gap-2 text-sm font-semibold cursor-pointer"
      style="color: var(--color-text-primary);"
    >
      <HighlighterIcon size={18} class="text-amber-500" />
      <span>Highlights</span>
      <span
        class="text-xs px-2 py-0.5 rounded-full"
        style="background-color: var(--color-bg-secondary); color: var(--color-caption);"
      >
        {highlights.length}
      </span>
    </button>

    <button
      type="button"
      on:click={captureSelection}
      class="text-xs font-medium px-3 py-1.5 rounded-lg transition-colors cursor-pointer"
      style="background-color: var(--color-primary); color: #ffffff;"
      title="Select any passage on the page, then click Highlight"
    >
      + Highlight passage
    </button>
  </div>

  {#if feedback}
    <p class="text-xs text-green-600 dark:text-green-400 mt-2">{feedback}</p>
  {/if}
  {#if errorMessage}
    <p class="text-xs text-red-500 mt-2">{errorMessage}</p>
  {/if}

  {#if showComposer}
    <div class="mt-3 flex flex-col gap-2 pt-3" style="border-top: 1px solid var(--color-input-border);">
      <textarea
        bind:value={excerptText}
        rows="3"
        placeholder="Paste or select a favorite passage or cooking tip to highlight..."
        class="w-full rounded-lg p-2.5 text-sm resize-y"
        style="background-color: var(--color-bg-primary); color: var(--color-text-primary); border: 1px solid var(--color-input-border);"
      ></textarea>
      <input
        type="text"
        bind:value={commentText}
        placeholder="Optional note or quote comment..."
        class="w-full rounded-lg px-2.5 py-2 text-sm"
        style="background-color: var(--color-bg-primary); color: var(--color-text-primary); border: 1px solid var(--color-input-border);"
      />
      <div class="flex items-center justify-end gap-2">
        <button
          type="button"
          on:click={() => (showComposer = false)}
          class="text-xs px-3 py-1.5 rounded-lg cursor-pointer"
          style="color: var(--color-caption);"
        >
          Cancel
        </button>
        <button
          type="button"
          on:click={handlePublish}
          disabled={publishing || !excerptText.trim() || !$userPublickey}
          class="text-xs font-medium px-3 py-1.5 rounded-lg disabled:opacity-50 cursor-pointer"
          style="background-color: var(--color-primary); color: #ffffff;"
        >
          {#if !$userPublickey}
            Sign in to highlight
          {:else if publishing}
            Publishing...
          {:else}
            Publish Highlight
          {/if}
        </button>
      </div>
    </div>
  {/if}

  {#if expanded}
    <div class="mt-3 flex flex-col gap-3">
      {#if loading && highlights.length === 0}
        <p class="text-xs" style="color: var(--color-caption);">Loading highlights...</p>
      {:else if highlights.length === 0}
        <p class="text-xs" style="color: var(--color-caption);">
          No highlights yet. Select a line above and click "+ Highlight passage" to save and share it via NIP-84.
        </p>
      {:else}
        {#each highlights as item (item.id)}
          <article
            class="rounded-lg p-3"
            style="background-color: var(--color-bg-primary); border-left: 3px solid #f59e0b;"
          >
            <blockquote class="text-sm italic leading-relaxed" style="color: var(--color-text-primary);">
              “{item.content}”
            </blockquote>
            {#if item.comment}
              <p class="text-xs mt-1.5" style="color: var(--color-text-secondary);">
                {item.comment}
              </p>
            {/if}
            <div class="flex items-center gap-2 mt-2 text-xs" style="color: var(--color-caption);">
              <CustomAvatar pubkey={item.pubkey} size={18} />
              <CustomName pubkey={item.pubkey} className="font-medium text-xs" />
              {#if item.createdAt}
                <span>· {formatCompactTime(item.createdAt)}</span>
              {/if}
            </div>
          </article>
        {/each}
      {/if}
    </div>
  {/if}
</section>
