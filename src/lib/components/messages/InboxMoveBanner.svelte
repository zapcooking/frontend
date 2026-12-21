<script lang="ts">
  import { userPublickey } from '$lib/nostr';
  import { watchAnotherInbox } from '$lib/stores/messages';
  import {
    INBOX_SHUTDOWN,
    OUR_INBOX_RELAY,
    checkInbox,
    copyOldMessages,
    hideInboxMove,
    inboxMove,
    moveInbox,
    type CopyReport,
    type MoveProblem
  } from '$lib/inboxMove';

  $: if ($userPublickey) void checkInbox($userPublickey);

  const closed = Date.now() > INBOX_SHUTDOWN;

  const PROBLEMS: Record<MoveProblem, string> = {
    'list-unknown':
      "We couldn't load your current inbox settings, so nothing was changed. Check your connection and try again.",
    'relay-failed':
      "The new inbox didn't answer, so nothing was changed. Try again in a few minutes.",
    login:
      'The new inbox needs you to approve a login, so nothing was changed. Try again and approve it.',
    'not-signed':
      "Your new inbox setting wasn't approved, so nothing was changed. Try again and approve it.",
    'not-saved': "We couldn't confirm that your new inbox setting was saved. Try again."
  };

  const count = (n: number, one: string, many: string) =>
    `${n.toLocaleString()} ${n === 1 ? one : many}`;

  function outcome(r: CopyReport, moved: boolean): string {
    return moved ? `Your inbox has moved. ${copied(r)}` : copied(r);
  }

  function copied(r: CopyReport): string {
    if (r.copied === 0 && r.finished && r.failed === 0 && r.tooLarge === 0) {
      return 'There were no old messages to copy.';
    }
    if (r.copied === 0) return 'No old messages were copied.';
    return `Copied ${count(r.copied, 'old message', 'old messages')}.`;
  }

  function stoppedBecause(r: CopyReport): string {
    switch (r.stopped) {
      case 'old-relay':
        return closed
          ? 'The old inbox is gone, so any messages left there can no longer be copied.'
          : 'The old inbox stopped answering, so some messages may be missing. Try again before it closes.';
      case 'new-relay':
        return 'The new inbox stopped answering, so some messages may be missing. Try again in a few minutes.';
      case 'login':
        return 'Some messages may be missing, because an inbox needs you to approve a login. Try again and approve it.';
      case 'full':
        return closed
          ? "The new inbox can't take any more right now, so some messages weren't copied."
          : "The new inbox can't take any more right now, so some messages weren't copied. Save anything important before auth.nostr1.com shuts down, and try again later today.";
      default:
        return '';
    }
  }

  const start = () => moveInbox($userPublickey, () => watchAnotherInbox(OUR_INBOX_RELAY));
  const copy = () => copyOldMessages($userPublickey);
  $: canRetry =
    $inboxMove.step === 'done' &&
    (!$inboxMove.report.finished || $inboxMove.report.failed > 0) &&
    !(closed && $inboxMove.report.stopped === 'old-relay');
</script>

{#if $inboxMove.step !== 'hidden'}
  <section
    class="mt-[13px] rounded-xl border px-4 py-3"
    style="border-color: var(--color-input-border); background-color: var(--color-bg-secondary);"
    aria-label="Message inbox"
    aria-live="polite"
  >
    {#if $inboxMove.step === 'offer'}
      <h2 class="text-sm font-semibold" style="font-size: 1rem; color: var(--color-text-primary);">
        {$inboxMove.others ? 'One of your message inboxes' : 'Your message inbox'}
        {closed ? 'has closed' : 'is closing'}
      </h2>
      <p class="mt-1 text-sm" style="color: var(--color-caption);">
        {#if closed}
          auth.nostr1.com has shut down, so private messages sent there won't reach you. Move to the
          Zap Cooking inbox to keep getting them.
        {:else}
          auth.nostr1.com holds your private messages and is shutting down. Move to the Zap Cooking
          inbox before 7 PM US Eastern on December 22 to keep getting messages and save your old
          ones.
        {/if}
        Your messages stay encrypted, so Zap Cooking can't read them.
        {#if $inboxMove.others}Your other inboxes stay as they are.{/if}
      </p>
      {#if $inboxMove.problem}
        <p class="mt-2 text-sm" style="color: var(--color-text-primary);" role="alert">
          {PROBLEMS[$inboxMove.problem]}
        </p>
      {/if}
      <div class="mt-3 flex gap-2">
        <button class="primary" on:click={start}>
          {$inboxMove.problem ? 'Try again' : 'Move my inbox'}
        </button>
        <button class="plain" on:click={hideInboxMove}>Not now</button>
      </div>
    {:else if $inboxMove.step === 'offer-copy'}
      <h2 class="text-sm font-semibold" style="font-size: 1rem; color: var(--color-text-primary);">
        Save your old messages
      </h2>
      <p class="mt-1 text-sm" style="color: var(--color-caption);">
        Your Zap Cooking inbox is set up. If you used auth.nostr1.com before, copy your old messages
        before 7 PM US Eastern on December 22.
      </p>
      <div class="mt-3 flex gap-2">
        <button class="primary" on:click={copy}>Copy old messages</button>
        <button class="plain" on:click={hideInboxMove}>Not now</button>
      </div>
    {:else if $inboxMove.step === 'changed'}
      <p class="text-sm" style="color: var(--color-text-primary);">
        Your inbox setting has changed, so nothing was moved or copied.
      </p>
      <div class="mt-3 flex gap-2">
        <button class="plain" on:click={hideInboxMove}>Close</button>
      </div>
    {:else if $inboxMove.step === 'testing'}
      <p class="text-sm" style="color: var(--color-text-primary);">Testing the new inbox…</p>
    {:else if $inboxMove.step === 'saving'}
      <p class="text-sm" style="color: var(--color-text-primary);">Saving your new inbox…</p>
    {:else if $inboxMove.step === 'copying'}
      <p class="text-sm" style="color: var(--color-text-primary);">
        {$inboxMove.moved ? 'Your inbox has moved. ' : ''}Copying old messages… {$inboxMove.report.copied.toLocaleString()}
        so far.
      </p>
      <p class="mt-1 text-sm" style="color: var(--color-caption);">
        Keep Zap Cooking open until this finishes.
      </p>
    {:else}
      <p class="text-sm font-semibold" style="color: var(--color-text-primary);">
        {outcome($inboxMove.report, $inboxMove.moved)}
      </p>
      {#if $inboxMove.report.tooLarge > 0}
        <p class="mt-1 text-sm" style="color: var(--color-caption);">
          {count($inboxMove.report.tooLarge, 'very long message was', 'very long messages were')} too
          large to copy.
          {#if !closed}
            {$inboxMove.report.tooLarge === 1 ? 'It' : 'They'} will be gone once auth.nostr1.com shuts
            down, so save anything you need from {$inboxMove.report.tooLarge === 1 ? 'it' : 'them'} first.
          {/if}
        </p>
      {/if}
      {#if $inboxMove.report.failed > 0}
        <p class="mt-1 text-sm" style="color: var(--color-caption);">
          {count($inboxMove.report.failed, 'message', 'messages')} couldn't be copied.
        </p>
      {/if}
      {#if $inboxMove.report.stopped}
        <p class="mt-1 text-sm" style="color: var(--color-caption);">
          {stoppedBecause($inboxMove.report)}
        </p>
      {/if}
      <div class="mt-3 flex gap-2">
        {#if canRetry}<button class="primary" on:click={copy}>Try again</button>{/if}
        <button class="plain" on:click={hideInboxMove}>{canRetry ? 'Close' : 'Done'}</button>
      </div>
    {/if}
  </section>
{/if}

<style>
  button {
    border-radius: 0.75rem;
    padding: 0.5rem 1rem;
    font-size: 0.875rem;
    font-weight: 500;
  }
  .primary {
    background-color: var(--color-action);
    color: var(--color-on-action);
  }
  .plain {
    color: var(--color-text-primary);
    border: 1px solid var(--color-input-border);
  }
</style>
