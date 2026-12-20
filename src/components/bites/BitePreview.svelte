<script lang="ts">
  /** The finished clip, looping, with Post. Nothing has been uploaded yet. */
  import { createEventDispatcher, onDestroy } from 'svelte';
  import ArrowLeftIcon from 'phosphor-svelte/lib/ArrowLeft';
  import ForkKnifeIcon from 'phosphor-svelte/lib/ForkKnife';
  import SpeakerHighIcon from 'phosphor-svelte/lib/SpeakerHigh';
  import SpeakerSlashIcon from 'phosphor-svelte/lib/SpeakerSlash';
  import TextAaIcon from 'phosphor-svelte/lib/TextAa';
  import XIcon from 'phosphor-svelte/lib/X';
  import { MAX_CAPTION, type BiteDraft } from '$lib/bites/draft';
  import Button from '../Button.svelte';

  export let draft: BiteDraft;
  /** Empty while the shots are being joined. */
  export let src = '';
  export let poster: string | undefined = undefined;
  export let notes: string[] = [];
  export let error = '';
  /** The shots couldn't be joined: there's nothing to post. */
  export let failed = false;
  /** A finger or button is down, wherever and whenever that began. */
  export let pressing = false;

  const dispatch = createEventDispatcher<{
    back: void;
    post: void;
    retry: void;
    caption: string;
    pickRecipe: void;
    removeRecipe: void;
  }>();

  /**
   * These buttons are where the camera's were, and work only once the clip has been
   * here this long. A tap made before then, however late it's let go, was meant for
   * the camera: it does nothing, and puts this off so that the next one can't either.
   */
  const SETTLE_MS = 700;
  const AGAIN_MS = 350;
  let settled = false;
  let pressed = false;
  let settlesAt = 0;
  let timer: ReturnType<typeof setTimeout>;

  $: ready = !!src;
  $: touch(pressing);
  $: arrive(ready);

  function arrive(here: boolean) {
    settled = false;
    clearTimeout(timer);
    settlesAt = performance.now() + SETTLE_MS;
    if (here && !pressed) settle(SETTLE_MS);
  }
  function settle(ms: number) {
    clearTimeout(timer);
    timer = setTimeout(() => (settled = true), ms);
  }
  function touch(down: boolean) {
    if (down) {
      if (settled) return;
      pressed = true;
      clearTimeout(timer);
    } else if (pressed) {
      pressed = false;
      if (ready) settle(Math.max(settlesAt - performance.now(), AGAIN_MS));
    }
  }

  /** Joining is taking a while. */
  const SLOW_MS = 5000;
  let slow = false;
  let slowTimer: ReturnType<typeof setTimeout>;
  $: waitFor(!src && !failed);
  function waitFor(joining: boolean) {
    slow = false;
    clearTimeout(slowTimer);
    if (joining) slowTimer = setTimeout(() => (slow = true), SLOW_MS);
  }
  onDestroy(() => {
    clearTimeout(timer);
    clearTimeout(slowTimer);
  });

  let video: HTMLVideoElement | null = null;
  let muted = false;
  let unplayable = false;
  let writing = !!draft.caption;

  $: if (video && src) void play(video);

  async function play(player: HTMLVideoElement) {
    unplayable = false;
    try {
      await player.play();
    } catch (problem) {
      if ((problem as Error)?.name !== 'NotAllowedError' || player.muted) return;
      // Sound needs a tap here: the button turns it on.
      player.muted = muted = true;
      await player.play().catch(() => {});
    }
  }

  function focusOnAdd(node: HTMLTextAreaElement) {
    if (!draft.caption) node.focus();
  }
</script>

<div class="preview">
  {#if src}
    {#if unplayable}
      <p class="middle">No preview in this browser.</p>
    {/if}
    <!-- svelte-ignore a11y-media-has-caption -->
    <video
      bind:this={video}
      {src}
      {poster}
      bind:muted
      loop
      playsinline
      autoplay
      on:error={() => (unplayable = true)}
    ></video>
  {:else if failed}
    <div class="middle">
      <p role="alert">We couldn't put your shots together. They're still here.</p>
      <Button on:click={() => dispatch('retry')}>Try again</Button>
    </div>
  {:else}
    <p class="middle" role="status">
      {slow ? 'Still getting your Bite ready. Keep this page open.' : 'Getting your Bite ready...'}
    </p>
  {/if}

  <div class="top">
    <button type="button" class="round" aria-label="Back" on:click={() => dispatch('back')}>
      <ArrowLeftIcon size={24} weight="bold" />
    </button>
    {#if src}
      <button
        type="button"
        class="round"
        aria-label={muted ? 'Turn sound on' : 'Turn sound off'}
        on:click={() => {
          muted = !muted;
          if (video?.paused) void video.play();
        }}
      >
        {#if muted}<SpeakerSlashIcon size={22} weight="bold" />
        {:else}<SpeakerHighIcon size={22} weight="bold" />{/if}
      </button>
    {/if}
  </div>

  <form class="bottom" on:submit|preventDefault={() => dispatch('post')}>
    {#each notes as note}<p class="note" role="status">{note}</p>{/each}
    {#if error}<p class="note" role="alert">{error}</p>{/if}
    {#if writing}
      <textarea
        rows="3"
        maxlength={MAX_CAPTION}
        aria-label="Caption"
        placeholder="Add a caption"
        value={draft.caption}
        on:input={(e) => dispatch('caption', e.currentTarget.value)}
        use:focusOnAdd
      ></textarea>
    {/if}
    <div class="row">
      {#if !writing}
        <button type="button" class="chip" disabled={!settled} on:click={() => (writing = true)}>
          <TextAaIcon size={18} weight="bold" /> Add a caption
        </button>
      {/if}
      {#if draft.recipe}
        <span class="chip linked">
          <ForkKnifeIcon size={18} weight="bold" />
          <span class="name">{draft.recipe.title}</span>
          <button
            type="button"
            aria-label="Remove recipe"
            disabled={!settled}
            on:click={() => dispatch('removeRecipe')}
          >
            <XIcon size={18} weight="bold" />
          </button>
        </span>
      {:else}
        <button
          type="button"
          class="chip"
          disabled={!settled}
          on:click={() => dispatch('pickRecipe')}
        >
          <ForkKnifeIcon size={18} weight="bold" /> Link a recipe
        </button>
      {/if}
    </div>
    <Button type="submit" disabled={!settled} class="w-full">Post</Button>
  </form>
</div>

<style>
  .preview {
    position: absolute;
    inset: 0;
  }
  video {
    width: 100%;
    height: 100%;
    object-fit: contain;
  }
  .middle {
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
  .top {
    position: absolute;
    inset: 0 0 auto;
    display: flex;
    justify-content: space-between;
    padding: calc(env(safe-area-inset-top, 0px) + 0.75rem)
      calc(env(safe-area-inset-right, 0px) + 0.875rem) 0
      calc(env(safe-area-inset-left, 0px) + 0.875rem);
    /* Its own layer, or iPhone Safari paints a playing video over it. */
    transform: translateZ(0);
  }
  .round {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 2.75rem;
    height: 2.75rem;
    border-radius: 9999px;
    background: rgba(0, 0, 0, 0.6);
  }
  .bottom {
    position: absolute;
    inset: auto 0 0;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    padding: 3rem calc(env(safe-area-inset-right, 0px) + 0.875rem)
      calc(env(safe-area-inset-bottom, 0px) + 1rem) calc(env(safe-area-inset-left, 0px) + 0.875rem);
    background: linear-gradient(transparent, rgba(0, 0, 0, 0.7) 3rem);
    transform: translateZ(0);
  }
  .note {
    align-self: center;
    padding: 0.5rem 0.875rem;
    border-radius: 0.75rem;
    font-size: 0.875rem;
    text-align: center;
    background: rgba(0, 0, 0, 0.75);
  }
  textarea {
    width: 100%;
    padding: 0.625rem 0.75rem;
    border: 1px solid rgba(255, 255, 255, 0.6);
    border-radius: 0.75rem;
    /* Smaller, and an iPhone zooms in on it. */
    font-size: 1rem;
    resize: none;
    color: #fff;
    background: rgba(0, 0, 0, 0.6);
  }
  textarea::placeholder {
    color: rgba(255, 255, 255, 0.75);
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
    max-width: 100%;
    min-height: 2.75rem;
    padding: 0.5rem 1rem;
    border-radius: 9999px;
    font-size: 0.9375rem;
    font-weight: 600;
    background: rgba(0, 0, 0, 0.6);
    box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.5);
  }
  .chip:disabled,
  .chip :disabled {
    opacity: 0.5;
  }
  .linked {
    padding-block: 0;
    padding-right: 0;
  }
  .name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .linked button {
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    width: 2.75rem;
    height: 2.75rem;
  }
</style>
