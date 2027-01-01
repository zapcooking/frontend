<script lang="ts">
  /** Shown with a message that was sent, when the sender's own copy of it wasn't saved. */
  import { retryOwnCopy, unsavedCopies } from '$lib/ownCopy';

  export let messageId: string;

  $: copy = $unsavedCopies.get(messageId);
</script>

{#if copy}
  <div role="status" class="text-xs text-right mb-2" style="color: var(--color-text-secondary);">
    <p>
      Your message was sent, but your own copy wasn't saved. Without it, you won't see this message
      after you reload.
    </p>
    <button
      type="button"
      class="underline py-1 cursor-pointer disabled:cursor-default disabled:no-underline"
      style="color: var(--color-text-primary);"
      disabled={copy.state === 'saving'}
      on:click={() => retryOwnCopy(messageId)}
    >
      {copy.state === 'saving' ? 'Saving…' : 'Save my copy'}
    </button>
  </div>
{/if}
