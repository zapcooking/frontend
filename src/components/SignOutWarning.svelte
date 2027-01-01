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
  const SETTLE_MS = 600;
  let settled = false;
  let settling: ReturnType<typeof setTimeout>;
  $: settle(step);
  function settle(_step: typeof step) {
    clearTimeout(settling);
    settled = false;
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
  async function leave() {
    question?.answer(true);
    // There may be one more question, about the wallet.
    await tick();
    stayButton?.focus();
  }
</script>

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
        <button type="button" class="leave" disabled={!settled} on:click={leave}>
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
