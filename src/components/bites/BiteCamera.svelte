<script lang="ts">
  /**
   * The Bites recorder. Hold to record, let go to pause; a quick tap records
   * hands-free until the next tap. The camera is on only while this is mounted
   * and the page is in view.
   */
  import { createEventDispatcher, onDestroy, onMount } from 'svelte';
  import CameraRotateIcon from 'phosphor-svelte/lib/CameraRotate';
  import BackspaceIcon from 'phosphor-svelte/lib/Backspace';
  import FilmStripIcon from 'phosphor-svelte/lib/FilmStrip';
  import XIcon from 'phosphor-svelte/lib/X';
  import {
    BiteCamera,
    FULL_SECONDS,
    HEIGHT,
    MAX_RECORDED_SECONDS,
    WIDTH,
    recordingFormat,
    type CameraView
  } from '$lib/bites/camera';
  import type { Shot } from '$lib/bites/media';

  export let shots: Shot[] = [];
  /** There's a video to go on with, recorded or not. */
  export let hasClip = false;
  export let checking = false;
  /** What the person should know, from the composer. */
  export let notes: string[] = [];
  export let error = '';

  const dispatch = createEventDispatcher<{
    shot: { blob: Blob; seconds: number };
    noShot: void;
    deleteLast: void;
    next: void;
    close: void;
    choose: File;
  }>();

  const TAP_MS = 300;
  const MIN_SECONDS = 1;
  const CONFIRM_MS = 4000;

  let canvas: HTMLCanvasElement;
  let video: HTMLVideoElement;
  let camera: BiteCamera | null = null;
  let view: CameraView = { state: 'opening', silent: false, front: false, canFlip: false };
  let left = false;
  let elapsed = 0;
  let frame = 0;
  let confirming = false;
  let confirmTimer: ReturnType<typeof setTimeout>;
  /** On a phone, its own camera app can take over. */
  let phone = false;

  $: recorded = shots.reduce((sum, shot) => sum + shot.seconds, 0);
  $: recording = view.state === 'recording';
  $: full = recorded >= FULL_SECONDS;
  $: total = Math.min(recorded + (recording ? elapsed : 0), MAX_RECORDED_SECONDS);
  $: canNext =
    !recording &&
    view.state !== 'stopping' &&
    (recorded >= MIN_SECONDS || (hasClip && !shots.length));
  $: problem = {
    refused:
      "Zap Cooking can't use your camera. Allow it in your browser settings, or choose a video.",
    busy: 'Another app is using your camera. Close it and try again.',
    none: phone
      ? "You can't record a Bite here. Use your camera app or choose a video."
      : "You can't record a Bite here. Choose a video instead.",
    lost: '',
    opening: '',
    ready: '',
    recording: '',
    stopping: ''
  }[view.state];
  $: working = !problem && view.state !== 'lost';
  $: if (recording) confirming = false;
  $: length = (seconds: number) => `${(seconds / MAX_RECORDED_SECONDS) * 100}%`;

  function watchTime() {
    elapsed = camera?.elapsed ?? 0;
    frame = requestAnimationFrame(watchTime);
  }

  function start() {
    if (full || checking) return;
    camera?.start(MAX_RECORDED_SECONDS - recorded);
  }

  /** Ends a shot that's being recorded, and waits until it's been handed over. */
  export const finishShot = () => camera?.stop() ?? Promise.resolve();

  // ── The record button ──────────────────────────────────────────
  /** When it was pressed, not when that was handled: starting the recorder can take a while. */
  let pressedAt = 0;
  function press(event: PointerEvent) {
    if (event.button) return;
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
    if (recording) return void camera?.stop();
    pressedAt = event.timeStamp;
    start();
  }
  function letGo(event: PointerEvent) {
    if (!pressedAt) return;
    const tapped = event.type === 'pointerup' && event.timeStamp - pressedAt < TAP_MS;
    pressedAt = 0;
    if (!tapped) void camera?.stop();
  }
  /** Keyboards and screen readers click without a pointer. */
  function click(event: MouseEvent) {
    if (event.detail) return;
    if (recording) void camera?.stop();
    else start();
  }

  function deleteLast() {
    clearTimeout(confirmTimer);
    if (confirming) dispatch('deleteLast');
    else confirmTimer = setTimeout(() => (confirming = false), CONFIRM_MS);
    confirming = !confirming;
  }

  function choose(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (file) dispatch('choose', file);
  }

  function seen() {
    if (document.hidden) void camera?.pause();
    else if (!left && view.state === 'opening') void camera?.open();
  }

  onMount(async () => {
    phone = window.matchMedia('(pointer: coarse)').matches;
    const format = await recordingFormat();
    if (left) return;
    if (!format) {
      view = { ...view, state: 'none' };
      return;
    }
    camera = new BiteCamera(format, canvas, video, {
      onChange: (next) => (view = next),
      onShot: (blob, seconds) => dispatch('shot', { blob, seconds }),
      onNoShot: () => dispatch('noShot')
    });
    watchTime();
    if (!document.hidden) await camera.open();
  });
  onDestroy(() => {
    left = true;
    if (typeof window === 'undefined') return;
    cancelAnimationFrame(frame);
    clearTimeout(confirmTimer);
    void camera?.close();
  });
</script>

<svelte:document on:visibilitychange={seen} />
<svelte:window on:pagehide={() => camera?.pause()} on:pageshow={seen} />

<div class="camera" data-state={view.state}>
  <div class="frame">
    <canvas bind:this={canvas} width={WIDTH} height={HEIGHT} class:mirrored={view.front}></canvas>
    <!-- svelte-ignore a11y-media-has-caption -->
    <video bind:this={video} class="source" muted playsinline aria-hidden="true" tabindex="-1"
    ></video>

    {#if problem || view.state === 'lost'}
      <div class="cover">
        {#if view.state === 'lost'}
          <button type="button" class="pill" on:click={() => camera?.open()}>
            Tap to turn the camera back on.
          </button>
        {:else}
          <p role="alert">{problem}</p>
          {#if view.state !== 'none'}
            <button type="button" class="pill" on:click={() => camera?.open()}>Try again</button>
          {/if}
          {#if view.state === 'none' && phone}
            <label class="pill">
              Use your camera app
              <input
                type="file"
                accept="video/*"
                capture="environment"
                class="sr-only"
                on:change={choose}
                disabled={checking}
              />
            </label>
          {/if}
        {/if}
      </div>
    {/if}
  </div>

  <div class="top">
    <button type="button" class="round" aria-label="Close" on:click={() => dispatch('close')}>
      <XIcon size={24} weight="bold" />
    </button>
    <div
      class="time"
      role="progressbar"
      aria-label="Recorded"
      aria-valuemin="0"
      aria-valuemax={MAX_RECORDED_SECONDS}
      aria-valuenow={Math.floor(total)}
    >
      {#each shots as shot, i (shot.id)}
        <span
          class="part"
          class:doomed={confirming && i === shots.length - 1}
          style:width={length(shot.seconds)}
        ></span>
      {/each}
      {#if recording}<span class="part now" style:width={length(total - recorded)}></span>{/if}
    </div>
    <span class="seconds" aria-hidden="true">{Math.floor(total)}s</span>
  </div>

  <div class="notes" aria-live="polite">
    {#if working && view.silent && view.state !== 'opening'}<p>
        No sound: the microphone is off.
      </p>{/if}
    {#each notes as note}<p>{note}</p>{/each}
    {#if error}<p role="alert">{error}</p>{/if}
    {#if checking}<p>Checking your video...</p>{/if}
  </div>

  <div class="controls">
    <div class="side">
      <label class="tool" class:away={recording}>
        <FilmStripIcon size={24} weight="bold" />
        Choose a video
        <input
          type="file"
          accept="video/mp4,video/quicktime,.mp4,.m4v,.mov"
          class="sr-only"
          aria-label="Choose a video"
          on:change={choose}
          disabled={checking || recording}
        />
      </label>
      {#if shots.length && !recording}
        <button type="button" class="tool" class:confirming on:click={deleteLast}>
          <BackspaceIcon size={24} weight="bold" />
          {confirming ? 'Tap again to delete' : 'Delete last shot'}
        </button>
      {/if}
    </div>

    {#if working}
      <button
        type="button"
        class="record"
        class:recording
        aria-label={recording ? 'Stop recording' : 'Record'}
        disabled={!recording && (full || checking || view.state === 'opening')}
        on:pointerdown={press}
        on:pointerup={letGo}
        on:pointercancel={letGo}
        on:click={click}
        on:contextmenu|preventDefault
      >
        <span></span>
      </button>
    {/if}

    <div class="side end">
      {#if view.canFlip && working}
        <button
          type="button"
          class="tool"
          disabled={view.state !== 'ready'}
          on:click={() => camera?.open(!view.front)}
        >
          <CameraRotateIcon size={24} weight="bold" />
          Flip camera
        </button>
      {/if}
      {#if canNext}
        <button type="button" class="pill next" on:click={() => dispatch('next')}>Next</button>
      {/if}
    </div>
  </div>
</div>

<style>
  .camera {
    position: absolute;
    inset: 0;
    user-select: none;
    -webkit-user-select: none;
    -webkit-touch-callout: none;
  }
  .frame {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  canvas {
    /* All of it: what's shown is what's recorded. */
    width: 100%;
    height: 100%;
    object-fit: contain;
    object-position: top;
  }
  canvas.mirrored {
    transform: scaleX(-1);
  }
  /* Not display: none, which stops it on an iPhone. */
  .source {
    position: absolute;
    width: 1px;
    height: 1px;
    opacity: 0.01;
    pointer-events: none;
  }
  .cover {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 1rem;
    padding: 2rem;
    text-align: center;
    background: rgba(0, 0, 0, 0.75);
  }
  .cover p {
    max-width: 22rem;
  }
  .top {
    position: absolute;
    inset: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: calc(env(safe-area-inset-top, 0px) + 0.75rem)
      calc(env(safe-area-inset-right, 0px) + 0.875rem) 0
      calc(env(safe-area-inset-left, 0px) + 0.875rem);
  }
  .time {
    flex: 1;
    display: flex;
    height: 0.5rem;
    overflow: hidden;
    border-radius: 9999px;
    background: rgba(0, 0, 0, 0.6);
    box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.5);
  }
  .part {
    flex-shrink: 0;
    border-right: 2px solid #000;
    background: #fff;
  }
  .part.now {
    border: 0;
    background: var(--color-action);
  }
  .part.doomed {
    background: #ef4444;
  }
  .seconds {
    min-width: 2.25rem;
    text-align: right;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    text-shadow: 0 1px 3px #000;
  }
  .notes {
    position: absolute;
    top: calc(env(safe-area-inset-top, 0px) + 4.25rem);
    left: 50%;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.5rem;
    width: max-content;
    max-width: calc(100% - 1.75rem);
    transform: translateX(-50%);
  }
  .notes p {
    padding: 0.5rem 0.875rem;
    border-radius: 0.75rem;
    font-size: 0.875rem;
    text-align: center;
    background: rgba(0, 0, 0, 0.75);
  }
  .controls {
    position: absolute;
    inset: auto 0 0;
    display: grid;
    grid-template-columns: 1fr auto 1fr;
    align-items: center;
    gap: 0.5rem;
    padding: 3rem calc(env(safe-area-inset-right, 0px) + 0.75rem)
      calc(env(safe-area-inset-bottom, 0px) + 1.25rem)
      calc(env(safe-area-inset-left, 0px) + 0.75rem);
    background: linear-gradient(transparent, rgba(0, 0, 0, 0.7) 3rem);
  }
  .side {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.25rem;
  }
  .side.end {
    grid-column: 3;
    align-items: flex-end;
  }
  .tool {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.125rem;
    min-width: 2.75rem;
    min-height: 2.75rem;
    padding: 0.25rem 0.5rem;
    border-radius: 0.75rem;
    font-size: 0.75rem;
    font-weight: 600;
    text-align: center;
    cursor: pointer;
    text-shadow: 0 1px 3px #000;
  }
  .tool.away {
    visibility: hidden;
  }
  .tool:disabled {
    opacity: 0.5;
  }
  .tool.confirming {
    background: #b91c1c;
  }
  label:focus-within {
    outline: 2px solid #fff;
    outline-offset: 2px;
  }
  .round {
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    width: 2.75rem;
    height: 2.75rem;
    border-radius: 9999px;
    background: rgba(0, 0, 0, 0.6);
  }
  .pill {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 2.75rem;
    padding: 0.5rem 1.25rem;
    border-radius: 9999px;
    font-weight: 600;
    cursor: pointer;
    color: #000;
    background: #fff;
  }
  .record {
    grid-column: 2;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 5rem;
    height: 5rem;
    border: 4px solid #fff;
    border-radius: 9999px;
    /* The hold is ours: no scrolling, zooming or long-press menu. */
    touch-action: none;
  }
  .record span {
    width: 3.75rem;
    height: 3.75rem;
    border-radius: 9999px;
    background: #dc2626;
    transition:
      border-radius 0.15s,
      transform 0.15s;
  }
  .record.recording span {
    border-radius: 0.75rem;
    transform: scale(0.55);
  }
  .record:disabled {
    opacity: 0.4;
  }
  @media (prefers-reduced-motion: reduce) {
    .record span {
      transition: none;
    }
  }
</style>
