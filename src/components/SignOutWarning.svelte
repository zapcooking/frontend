<script lang="ts">
  /** Asked before signing out deletes unsent items. Mounted once, in the root layout. */
  import Modal from './Modal.svelte';
  import { signOutWarning } from '$lib/signOutWarning';
  import { signOutCopy } from '$lib/unsentItems';

  $: open = !!$signOutWarning;
  const stay = () => $signOutWarning?.answer(false);
</script>

<Modal {open} cleanup={stay} compact={true}>
  <h1 slot="title">Sign out?</h1>
  {#if $signOutWarning}
    <p style="color: var(--color-text-primary)">{signOutCopy($signOutWarning.count)}</p>
    <div class="flex gap-2 pt-3">
      <button type="button" class="stay" on:click={stay}>Stay signed in</button>
      <button type="button" class="leave" on:click={() => $signOutWarning?.answer(true)}>
        Sign out
      </button>
    </div>
  {/if}
</Modal>

<style>
  button {
    flex: 1;
    padding: 0.625rem 1rem;
    font-size: 0.9375rem;
    font-weight: 600;
    border-radius: 0.75rem;
  }
  .stay {
    color: var(--color-on-action, #fff);
    background: var(--color-action);
  }
  .stay:hover {
    background: var(--color-action-hover);
  }
  .leave {
    color: #ef4444;
    border: 1px solid var(--color-input-border);
  }
  .leave:hover {
    background: rgba(239, 68, 68, 0.1);
  }
</style>
