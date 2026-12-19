<script lang="ts">
  /**
   * Post a Bite. One button does the upload and the publish; what happens when
   * either fails is in $lib/bites/post. Everything typed is saved as it's typed,
   * for the account it was opened by.
   *
   * Mounted only while open: leaving it, or changing account, stops an upload.
   */
  import { onDestroy, onMount } from 'svelte';
  import { get } from 'svelte/store';
  import { goto } from '$app/navigation';
  import { getEventHash, verifyEvent } from 'nostr-tools';
  import FilmStripIcon from 'phosphor-svelte/lib/FilmStrip';
  import ForkKnifeIcon from 'phosphor-svelte/lib/ForkKnife';
  import XIcon from 'phosphor-svelte/lib/X';
  import { ndk } from '$lib/nostr';
  import { draftOwner } from '$lib/draftOwner';
  import { biteComposerOpen, savedBiteDraft } from '$lib/bites/composerStore';
  import {
    MAX_CAPTION,
    MAX_TITLE,
    isBlank,
    loadBiteDraft,
    newBiteDraft,
    saveBiteDraft,
    type BiteDraft
  } from '$lib/bites/draft';
  import { isUpToDate, type BiteTemplate } from '$lib/bites/event';
  import { biteHref } from '$lib/bites/links';
  import { BITE_PUBLISH_RELAYS, findBite, postBite } from '$lib/bites/post';
  import {
    VideoProblem,
    prepareVideo,
    uploadBite,
    uploadPoster,
    type ReadyVideo
  } from '$lib/bites/upload';
  import type { NostrEvent } from '$lib/relayCollect';
  import Button from '../Button.svelte';
  import Modal from '../Modal.svelte';
  import RecipePickerModal from '../RecipePickerModal.svelte';
  import BiteShareButton from './BiteShareButton.svelte';

  const SIGN_MS = 60_000;

  const owner = get(draftOwner);
  const saved = loadBiteDraft(owner);
  let draft: BiteDraft = saved ?? newBiteDraft();

  let ready: ReadyVideo | null = null;
  let previewUrl = '';
  let previewFailed = false;
  let checkingVideo = false;
  let phase: 'editing' | 'uploading' | 'publishing' | 'live' = 'editing';
  let progress = 0;
  let error = '';
  let live: { event: NostrEvent; saved: string[]; of: number } | null = null;
  let picking = false;
  let fileInput: HTMLInputElement;
  let stop = new AbortController();
  let closed = false;

  $: busy = phase === 'uploading' || phase === 'publishing';
  $: hasVideo = !!ready || !!draft.video;
  $: canPost = hasVideo && !!draft.title.trim() && !busy && !checkingVideo;
  // The time makes Safari show a frame instead of black.
  $: preview = hasVideo ? `${previewUrl || draft.video?.url}#t=0.001` : '';

  function change(changes: Partial<BiteDraft>) {
    draft = { ...draft, ...changes };
    keep(draft);
  }
  function keep(next: BiteDraft | null) {
    saveBiteDraft(owner, next);
    if (get(draftOwner) === owner) savedBiteDraft.set(!!next && !isBlank(next));
  }

  function dropPreview() {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = '';
    previewFailed = false;
  }

  async function chooseVideo(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    error = '';
    checkingVideo = true;
    try {
      const next = await prepareVideo(file);
      if (closed) return;
      dropPreview();
      ready = next;
      previewUrl = URL.createObjectURL(next.file);
      change({ video: null });
    } catch (problem) {
      // The video chosen before, if there was one, is still there.
      error = problem instanceof VideoProblem ? problem.message : String(problem);
    } finally {
      checkingVideo = false;
    }
  }

  /**
   * Straight to the signer. NDKEvent.sign() would turn hashtags and mentions in
   * the caption into tags, and a hashtag could then keep a Bite out of /bites.
   */
  async function sign(template: BiteTemplate): Promise<NostrEvent> {
    const { signer } = $ndk;
    if (!signer) throw new Error('not signed in');
    const unsigned = { ...template, pubkey: owner };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const sig = await Promise.race([
      signer.sign(unsigned),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('signing timed out')), SIGN_MS);
      })
    ]).finally(() => clearTimeout(timer));
    const event = { ...unsigned, id: getEventHash(unsigned), sig };
    if (!verifyEvent({ ...event })) throw new Error('signed by another account, or changed');
    return event;
  }

  function wentLive(result: { event: NostrEvent; saved: string[]; of: number }) {
    keep(null);
    live = result;
    phase = 'live';
  }

  async function post() {
    if (!canPost) return;
    error = '';
    progress = 0;
    stop = new AbortController();
    const { signal } = stop;
    phase = draft.video ? 'publishing' : 'uploading';
    const result = await postBite(draft, {
      upload: () => uploadBite($ndk, ready!, { signal, onProgress: (part) => (progress = part) }),
      poster: () => uploadPoster($ndk, ready!.file, signal),
      sign,
      save: (next) => {
        draft = next;
        keep(next);
      },
      stopped: () => signal.aborted || get(draftOwner) !== owner,
      onPublishing: () => (phase = 'publishing')
    });
    if (!result) return;
    if (result.status === 'live') return wentLive(result);
    phase = 'editing';
    if (result.status === 'upload-failed') error = "Your video didn't upload. Try again.";
    if (result.status === 'publish-failed')
      error = "Your video is uploaded, but your Bite wasn't published. Try again.";
  }

  function discard() {
    dropPreview();
    ready = null;
    draft = newBiteDraft();
    error = '';
    keep(null);
  }

  const close = () => biteComposerOpen.set(false);

  function view() {
    if (!live) return;
    close();
    void goto(biteHref(live.event, live.saved));
  }

  onMount(async () => {
    // Sent last time, with the answer lost or the app closed: look before asking.
    // If it was changed since, the change still has to be posted over it.
    const { signed } = draft;
    if (!signed || !isUpToDate(draft)) return;
    const found = await findBite(signed.id);
    const same = draft.signed?.id === signed.id && isUpToDate(draft);
    if (found.length && !closed && phase === 'editing' && same)
      wentLive({ event: signed, saved: found, of: BITE_PUBLISH_RELAYS.length });
  });
  onDestroy(() => {
    closed = true;
    stop.abort();
    dropPreview();
  });
</script>

<!-- Closing the page stops it, as leaving the composer does. -->
<svelte:window on:beforeunload={() => stop.abort()} on:pagehide={() => stop.abort()} />

<Modal open cleanup={close} locked={busy} suspended={picking} autoHeight fullScreenMobile>
  <span slot="title">{saved && phase !== 'live' ? 'Finish your Bite' : 'Post a Bite'}</span>

  {#if live}
    <div class="flex flex-col items-center gap-4 py-6 text-center" role="status">
      <p class="text-lg font-semibold">Your Bite is live.</p>
      <p class="text-sm text-caption">Saved on {live.saved.length} of {live.of} relays.</p>
      <div class="flex gap-3">
        <Button on:click={view}>View Bite</Button>
        <BiteShareButton
          path={biteHref(live.event, live.saved)}
          title={draft.title.trim()}
          class="rounded-full px-5 py-2.5 font-semibold border border-primary text-primary"
        >
          Share
        </BiteShareButton>
      </div>
    </div>
  {:else}
    <form class="flex flex-col gap-4" on:submit|preventDefault={post}>
      <input
        bind:this={fileInput}
        type="file"
        accept="video/mp4,video/quicktime,.mp4,.m4v,.mov"
        class="sr-only"
        tabindex="-1"
        aria-label="Video"
        on:change={chooseVideo}
        disabled={busy}
      />
      {#if hasVideo}
        <div class="preview">
          {#if previewFailed}
            <p class="p-4 text-sm">No preview in this browser.</p>
          {:else}
            <!-- svelte-ignore a11y-media-has-caption -->
            <video
              src={preview}
              poster={previewUrl ? undefined : draft.video?.poster}
              controls
              playsinline
              preload="metadata"
              on:error={() => (previewFailed = true)}
            ></video>
          {/if}
        </div>
        {#if !busy}
          <button
            type="button"
            class="self-start text-sm font-medium text-primary hover:underline"
            on:click={() => fileInput.click()}
          >
            Change video
          </button>
        {/if}
      {:else}
        <button
          type="button"
          class="choose"
          on:click={() => fileInput.click()}
          disabled={checkingVideo}
        >
          <FilmStripIcon size={28} />
          <span class="font-semibold">
            {checkingVideo
              ? 'Checking your video...'
              : saved
                ? 'Choose your video again.'
                : 'Choose a video'}
          </span>
          <span class="text-sm text-caption">MP4 or MOV, up to 60 seconds and 50 MB</span>
        </button>
      {/if}

      <label class="flex flex-col gap-1.5">
        <span class="text-sm font-medium">Title</span>
        <input
          class="input"
          type="text"
          maxlength={MAX_TITLE}
          value={draft.title}
          on:input={(e) => change({ title: e.currentTarget.value })}
          disabled={busy}
          required
        />
      </label>
      <label class="flex flex-col gap-1.5">
        <span class="text-sm font-medium">Caption (optional)</span>
        <textarea
          class="input"
          rows="3"
          maxlength={MAX_CAPTION}
          value={draft.caption}
          on:input={(e) => change({ caption: e.currentTarget.value })}
          disabled={busy}
        ></textarea>
      </label>

      {#if draft.recipe}
        <div class="recipe">
          <ForkKnifeIcon size={18} class="text-primary flex-shrink-0" />
          <span class="flex-1 min-w-0 truncate text-sm font-medium">{draft.recipe.title}</span>
          <button
            type="button"
            class="p-2"
            aria-label="Remove recipe"
            on:click={() => change({ recipe: null })}
            disabled={busy}
          >
            <XIcon size={18} />
          </button>
        </div>
      {:else}
        <button
          type="button"
          class="recipe text-sm font-medium"
          on:click={() => (picking = true)}
          disabled={busy}
        >
          <ForkKnifeIcon size={18} class="text-primary" /> Link a recipe (optional)
        </button>
      {/if}

      {#if error}<p class="text-sm text-red-500" role="alert">{error}</p>{/if}

      {#if phase === 'uploading'}
        <div class="flex flex-col gap-2">
          <progress class="w-full" max="1" value={progress} aria-label="Upload"></progress>
          <div class="flex items-center justify-between text-sm">
            <span role="status">Uploading {Math.floor(progress * 100)}%</span>
            <button
              type="button"
              class="font-medium text-primary hover:underline"
              on:click={() => stop.abort()}
            >
              Cancel
            </button>
          </div>
        </div>
      {:else if phase === 'publishing'}
        <p class="text-sm" role="status">Publishing...</p>
      {:else}
        <div class="flex items-center justify-end gap-3">
          {#if !isBlank(draft)}
            <button
              type="button"
              class="text-sm font-medium text-caption hover:underline"
              on:click={discard}
            >
              Discard draft
            </button>
          {/if}
          <Button type="submit" disabled={!canPost}>Post</Button>
        </div>
      {/if}
    </form>
  {/if}
</Modal>

<RecipePickerModal
  open={picking}
  overModal
  selectLabel="Link recipe"
  on:close={() => (picking = false)}
  on:select={(e) => {
    change({ recipe: { a: e.detail.a, title: e.detail.title } });
    picking = false;
  }}
/>

<style>
  .preview {
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
    border-radius: 0.75rem;
    background: #000;
    color: #fff;
  }
  .preview video {
    max-height: 40dvh;
    max-width: 100%;
  }
  .choose {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.5rem;
    padding: 2rem 1rem;
    border: 1px dashed var(--color-input-border);
    border-radius: 0.75rem;
  }
  .recipe {
    display: flex;
    align-items: center;
    gap: 0.625rem;
    min-height: 2.75rem;
    padding: 0.25rem 0.75rem;
    border: 1px solid var(--color-input-border);
    border-radius: 0.75rem;
  }
  progress {
    height: 0.5rem;
    overflow: hidden;
    appearance: none;
    border: 0;
    border-radius: 9999px;
    background: var(--color-input-border);
  }
  progress::-webkit-progress-bar {
    background: var(--color-input-border);
  }
  progress::-webkit-progress-value {
    background: var(--color-primary);
  }
  progress::-moz-progress-bar {
    background: var(--color-primary);
  }
</style>
