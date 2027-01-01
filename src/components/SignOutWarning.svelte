<script lang="ts">
  /** Asked before signing out deletes unsent items. Mounted once, in the root layout. */
  import { onDestroy, tick } from 'svelte';
  import Modal from './Modal.svelte';
  import { signOutWarning } from '$lib/signOutWarning';
  import { saveButton, signOutButton, signOutText } from '$lib/signOutCopy';

  $: question = $signOutWarning;
  $: saveLabel = question && saveButton(question);
  $: leaveLabel = question && signOutButton(question);
  $: step = question?.step;
  const stay = () => question?.answer(false);

  // The buttons move when the question changes. For a moment after that, the one that
  // signs out takes no taps, so a second tap meant for "Save" can't delete anything.
  // Nor does a press that began before that: a finger can rest on "Stay signed in" while
  // the question changes, and lift off where the other button is now.
  const SETTLE_MS = 600;
  let settled = false;
  let pressedLeave = false;
  let leaveButton: HTMLButtonElement;
  let settling: ReturnType<typeof setTimeout>;
  $: settle(step);
  function settle(_step: typeof step) {
    clearTimeout(settling);
    settled = false;
    pressedLeave = false;
    settling = setTimeout(() => (settled = true), SETTLE_MS);
  }
  onDestroy(() => clearTimeout(settling));

  let stayButton: HTMLButtonElement;
  async function save() {
    question?.save();
    // The button that was tapped is gone. Never move on to the one that deletes.
    await tick();
    stayButton?.focus();
  }
  const pressed = (e: PointerEvent) =>
    (pressedLeave = settled && !!leaveButton?.contains(e.target as Node));
  async function leave(e: MouseEvent) {
    // `detail` is 0 for the keyboard and screen readers, which press nothing.
    if (e.detail && !pressedLeave) return;
    question?.answer(true);
    // There may be one more question, about the wallet.
    await tick();
    stayButton?.focus();
  }
</script>

<svelte:window on:pointerdown|capture={pressed} />

<Modal open={!!question} cleanup={stay} compact={true}>
  <h1 slot="title">Sign out?</h1>
  {#if question}
    <p role="status" style="color: var(--color-text-primary)">{signOutText(question)}</p>
    <div class="buttons" class:three={step !== 'posts' && step !== 'saved'}>
      {#if saveLabel}
        <button type="button" class="filled" on:click={save}>{saveLabel}</button>
      {:else if step === 'wallet'}
        <button type="button" class="filled" on:click={() => question?.backUp()}>
          Back up first
        </button>
      {/if}
      <button
        type="button"
        class={saveLabel || step === 'saving' || step === 'wallet' ? 'plain' : 'filled'}
        bind:this={stayButton}
        on:click={stay}
      >
        Stay signed in
      </button>
      {#if leaveLabel}
        <button
          type="button"
          class="leave"
          disabled={!settled}
          bind:this={leaveButton}
          on:click={leave}
        >
          {leaveLabel}
        </button>
      {/if}
    </div>
  {/if}
</Modal>

<style>
  .buttons {
    display: flex;
    gap: 0.5rem;
    padding-top: 0.75rem;
  }
  button {
    flex: 1;
    padding: 0.625rem 1rem;
    font-size: 0.9375rem;
    font-weight: 600;
    border-radius: 0.75rem;
  }
  .filled {
    color: var(--color-on-action, #fff);
    background: var(--color-action);
  }
  .filled:hover {
    background: var(--color-action-hover);
  }
  .plain {
    color: var(--color-text-primary);
    border: 1px solid var(--color-input-border);
  }
  .plain:hover {
    background: var(--color-input-bg);
  }
  .leave {
    color: #ef4444;
    border: 1px solid var(--color-input-border);
  }
  .leave:hover {
    background: rgba(239, 68, 68, 0.1);
  }
  @media (max-width: 767.98px) {
    .three {
      flex-direction: column;
      /* Kept at the bottom, so shorter text doesn't move them under a finger. */
      margin-top: auto;
    }
    .three button {
      min-height: 44px;
    }
  }
</style>
