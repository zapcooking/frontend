<script lang="ts">
  /**
   * Make a Bite: the camera, then the preview with Post. Posting goes on after
   * this closes ($lib/bites/posting).
   *
   * Everything is saved as it's made, for the account that opened it: the words
   * in the draft, the shots and the finished video in $lib/bites/media.
   *
   * Mounted only while open. Leaving it, or changing account, turns the camera
   * off and leaves the draft to come back to.
   */
  import { onDestroy, onMount, tick } from 'svelte';
  import { get } from 'svelte/store';
  import { beforeNavigate, goto } from '$app/navigation';
  import { page } from '$app/stores';
  import { draftOwner } from '$lib/draftOwner';
  import { FULL_SECONDS } from '$lib/bites/camera';
  import { biteComposerOpen } from '$lib/bites/composerStore';
  import { isBlank, loadBiteDraft, newBiteDraft, randomId, type BiteDraft } from '$lib/bites/draft';
  import { biteTitle, isUpToDate } from '$lib/bites/event';
  import {
    loadMedia,
    nextShotId,
    removeClip,
    removeShot,
    saveClip,
    saveShot,
    type Clip,
    type Shot
  } from '$lib/bites/media';
  import { findBite } from '$lib/bites/post';
  import { keepDraft, releaseDraft, showLive, startPosting } from '$lib/bites/posting';
  import { VideoProblem, prepareVideo } from '$lib/bites/upload';
  import Button from '../Button.svelte';
  import { portal } from '../Modal.svelte';
  import RecipePickerModal from '../RecipePickerModal.svelte';
  import BiteCamera from './BiteCamera.svelte';
  import BitePreview from './BitePreview.svelte';

  const DOUBLE_TAP_MS = 350;

  const owner = get(draftOwner);
  const saved = loadBiteDraft(owner);
  let draft: BiteDraft = saved ?? newBiteDraft();
  let shots: Shot[] = [];
  let clip: Clip | null = null;

  let screen: 'loading' | 'unread' | 'camera' | 'preview' = 'loading';
  let camera: BiteCamera;
  let root: HTMLElement;
  let clipUrl = '';
  let checking = false;
  let joinFailed = false;
  let error = '';
  let picking = false;
  /**
   * What's down now. Followed here because a finger can go down on the camera and come up on the
   * preview: holding record until the time is up does that.
   */
  let down: number[] = [];
  let asking = false;
  /** Something isn't on this device's disk. */
  let unstored = !!saved && !keepDraft(owner, saved);
  /** There was a video, and it's gone from this device. */
  let missing = false;
  /** This device didn't give back what it kept. It may still be there. */
  let unread = false;
  let closed = false;
  let discarded = false;
  let posted = false;
  /** The latest join. One that was left is ignored when it ends. */
  let join = {};

  $: notes = [
    ...(unstored && (shots.length || clip)
      ? ["This Bite isn't saved on this device. Post it before you leave."]
      : []),
    ...(missing && !shots.length && !clip
      ? ["Your video isn't on this device anymore. Record or choose another one."]
      : [])
  ];
  // The time makes Safari show a frame instead of black.
  $: src = clipUrl ? `${clipUrl}#t=0.001` : (draft.video?.url ?? '');

  function change(changes: Partial<BiteDraft>) {
    if (discarded || posted) return;
    draft = { ...draft, ...changes };
    if (!keepDraft(owner, draft)) unstored = true;
  }
  function mediaId(): string {
    if (!draft.media) change({ media: randomId() });
    return draft.media!;
  }
  async function stored(saving: Promise<boolean>) {
    if (!(await saving)) unstored = true;
  }

  function setClip(next: Clip | null) {
    if (clipUrl) URL.revokeObjectURL(clipUrl);
    clip = next;
    clipUrl = next ? URL.createObjectURL(next.file) : '';
    joinFailed = false;
  }
  function newClip(next: Clip) {
    const media = mediaId();
    setClip(next);
    missing = false;
    if (draft.video) change({ video: null });
    void stored(saveClip(owner, media, next));
  }
  /** The shots changed, so a video made from them, or instead of them, is out of date. */
  function dropClip() {
    // It can be stored and not here: see joinAll.
    if (draft.media) void removeClip(owner, draft.media);
    setClip(null);
    if (draft.video) change({ video: null });
  }

  function addShot({ blob, seconds }: { blob: Blob; seconds: number }) {
    if (discarded) return;
    const media = mediaId();
    const shot = { id: nextShotId(shots), blob, seconds };
    error = '';
    dropClip();
    shots = [...shots, shot];
    void stored(saveShot(owner, media, shot));
    if (!closed && total() >= FULL_SECONDS) void next();
  }
  const total = () => shots.reduce((sum, shot) => sum + shot.seconds, 0);

  function deleteLast() {
    const shot = shots.at(-1);
    if (!shot || !draft.media) return;
    shots = shots.slice(0, -1);
    void removeShot(owner, draft.media, shot.id);
    dropClip();
    if (!shots.length) change({ media: null });
  }

  async function next() {
    error = '';
    screen = 'preview';
    if (shots.length && (!clip || clip.chosen)) await joinAll();
  }

  async function joinAll() {
    const mine = (join = {});
    dropClip();
    try {
      const { joinShots } = await import('$lib/bites/joinShots');
      const joined = await joinShots(shots.map((shot) => shot.blob));
      const ready = await prepareVideo(new File([joined], 'bite.mp4', { type: joined.type }));
      if (join === mine && !closed) newClip({ ...ready, chosen: false });
    } catch (problem) {
      console.error('[Bites] Shots not joined:', problem);
      if (join === mine) joinFailed = true;
    }
  }

  async function choose(file: File) {
    error = '';
    checking = true;
    try {
      const ready = await prepareVideo(file);
      if (closed) return;
      newClip({ ...ready, chosen: true });
      screen = 'preview';
    } catch (problem) {
      // What was there before still is.
      error = problem instanceof VideoProblem ? problem.message : String(problem);
    } finally {
      checking = false;
    }
  }

  function back() {
    join = {};
    error = '';
    if (unread) void load('camera');
    else screen = 'camera';
  }

  async function load(to?: 'camera') {
    if (draft.media) {
      screen = 'loading';
      try {
        const media = await loadMedia(owner, draft.media);
        if (closed) return;
        shots = media.shots;
        setClip(media.clip);
        unstored ||= media.unstored;
        unread = false;
        missing = !shots.length && !clip && !draft.video;
      } catch (problem) {
        if (closed) return;
        console.error('[Bites] Not read from this device:', problem);
        unread = true;
        // An uploaded video can still be posted. Nothing can be added to shots that
        // aren't known.
        if (to || !draft.video) return void (screen = 'unread');
      }
    }
    screen = to ?? (clip || draft.video ? 'preview' : 'camera');
  }

  const close = () => biteComposerOpen.set(false);

  async function askToClose() {
    await camera?.finishShot();
    if (closed) return;
    if (isBlank(draft)) return close();
    asking = true;
    await tick();
    root.querySelector<HTMLElement>('.ask button')?.focus();
  }
  function discard() {
    keepDraft(owner, null);
    discarded = true;
    close();
  }

  function post() {
    if (!src || posted || get(draftOwner) !== owner) return;
    posted = true;
    void startPosting(owner, draft, clip, biteTitle(draft));
    // A second tap on Post must not land on whatever is behind this.
    setTimeout(() => {
      if (closed) return;
      close();
      if ($page.url.pathname !== '/bites') void goto('/bites');
    }, DOUBLE_TAP_MS);
  }

  const lift = (event: PointerEvent) => (down = down.filter((id) => id !== event.pointerId));

  /** Nothing behind this can be reached by keyboard. */
  function keydown(event: KeyboardEvent) {
    if (picking) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (asking) asking = false;
      else if (screen === 'preview') back();
      else void askToClose();
    }
    if (event.key !== 'Tab') return;
    const within = root.querySelector('.ask') ?? root;
    const stops = [...within.querySelectorAll<HTMLElement>('button, input, textarea')].filter(
      (el) => !el.matches(':disabled') && el.getClientRects().length
    );
    const at = stops.indexOf(document.activeElement as HTMLElement);
    const last = stops.length - 1;
    if (at === -1 || (event.shiftKey ? at === 0 : at === last)) {
      event.preventDefault();
      stops[event.shiftKey ? last : 0]?.focus();
    }
  }

  // Going to another page leaves the draft, as closing does.
  beforeNavigate(({ willUnload }) => {
    if (!willUnload) close();
  });

  const before = document.activeElement as HTMLElement | null;
  onMount(async () => {
    releaseDraft();
    // +layout.svelte shows it. Here already, so a lost connection can't keep it away.
    void import('./BitePostingStrip.svelte').catch(() => {});
    document.documentElement.classList.add('bite-composer-open');
    root.focus();
    const { signed } = draft;
    await load();
    if (closed) return;

    // Sent last time, with the answer lost or the app closed: look before asking.
    // If it was changed since, the change still has to be posted over it.
    if (!signed || !isUpToDate(draft)) return;
    const found = await findBite(signed.id);
    if (!found.length || closed || draft.signed?.id !== signed.id || !isUpToDate(draft)) return;
    const title = biteTitle(draft);
    discard();
    showLive(signed, found, title);
  });
  onDestroy(() => {
    closed = true;
    setClip(null);
    document.documentElement.classList.remove('bite-composer-open');
    before?.focus?.();
  });
</script>

<svelte:window
  on:keydown={keydown}
  on:pointerdown|capture={(e) => (down = e.isPrimary ? [e.pointerId] : [...down, e.pointerId])}
  on:pointerup|capture={lift}
  on:pointercancel|capture={lift}
/>

<div
  use:portal={document.body}
  bind:this={root}
  class="studio"
  role="dialog"
  aria-modal="true"
  aria-label={saved ? 'Finish your Bite' : 'Post a Bite'}
  tabindex="-1"
>
  <div class="inner">
    {#if screen === 'camera'}
      <BiteCamera
        bind:this={camera}
        {shots}
        hasClip={!!clip || !!draft.video}
        {checking}
        {notes}
        {error}
        on:shot={(e) => addShot(e.detail)}
        on:noShot={() => (error = "That shot didn't record. Try again.")}
        on:deleteLast={deleteLast}
        on:next={next}
        on:choose={(e) => choose(e.detail)}
        on:close={askToClose}
      />
    {:else if screen === 'preview'}
      <BitePreview
        {draft}
        {src}
        poster={clipUrl ? undefined : draft.video?.poster}
        {notes}
        {error}
        failed={joinFailed}
        pressing={down.length > 0}
        on:back={back}
        on:retry={joinAll}
        on:post={post}
        on:caption={(e) => change({ caption: e.detail })}
        on:pickRecipe={() => (picking = true)}
        on:removeRecipe={() => change({ recipe: null })}
      />
    {:else if screen === 'unread'}
      <div class="unread">
        <p role="alert">We couldn't open your saved Bite. It may still be on this device.</p>
        <Button on:click={() => load(draft.video ? 'camera' : undefined)}>Try again</Button>
        <button type="button" class="leave" on:click={askToClose}>Close</button>
      </div>
    {/if}

    {#if asking}
      <div class="ask" role="alertdialog" aria-modal="true" aria-label="Keep this Bite?">
        <div>
          <p>Keep this Bite?</p>
          {#if unstored}
            <p class="warning">
              It isn't saved on this device. Closing or reloading this page will delete it.
            </p>
          {/if}
          <Button on:click={close}>{unstored ? 'Keep for now' : 'Save draft'}</Button>
          <button type="button" class="discard" on:click={discard}>Discard</button>
        </div>
      </div>
    {/if}
  </div>
</div>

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
  :global(html.bite-composer-open) {
    overflow: hidden;
    /* Clear of the record button and Post: "Mining..." takes taps. */
    --pill-bottom: calc(env(safe-area-inset-bottom, 0px) + 9rem);
  }
  .studio {
    position: fixed;
    inset: 0;
    z-index: 10000;
    outline: none;
    color: #fff;
    background: #000;
  }
  .inner {
    position: relative;
    height: 100dvh;
    max-width: 30rem;
    margin: 0 auto;
    overflow: hidden;
  }
  .ask {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 1.5rem;
    background: rgba(0, 0, 0, 0.7);
    transform: translateZ(0);
  }
  .ask > div {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    width: 100%;
    max-width: 20rem;
    padding: 1.5rem;
    border-radius: 1.25rem;
    text-align: center;
    color: var(--color-text-primary);
    background: var(--color-bg-secondary);
  }
  .ask p {
    font-size: 1.125rem;
    font-weight: 600;
  }
  .ask .warning {
    font-size: 0.9375rem;
    font-weight: 400;
  }
  .unread {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 1rem;
    padding: 2rem;
    text-align: center;
  }
  .leave {
    min-height: 2.75rem;
    padding: 0 1.25rem;
    font-weight: 600;
  }
  .discard {
    min-height: 2.75rem;
    font-weight: 600;
    color: #ef4444;
  }
</style>
