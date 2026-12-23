<script lang="ts">
  /**
   * One thing that hasn't been sent: a post, a poll vote or a pack deletion
   * still in this device's publish queue. Like ScheduledPostCard it owns no
   * behaviour: the page handles Remove and "Edit and post again".
   */
  import { createEventDispatcher } from 'svelte';
  import type { PendingPublish } from '$lib/publishQueue';
  import { formatScheduleTime } from '$lib/composerSchedule';
  import { previewOf, relayModeLabel } from '$lib/scheduledList';
  import { asScheduledItem, isWaiting, unsentExplanation, unsentLink, unsentType } from '$lib/unsentItems';

  export let item: PendingPublish;
  /** Unix seconds, for "Today" wording. */
  export let now: number;
  export let sending = false;
  export let busy = false;
  export let notice = '';

  const dispatch = createEventDispatcher<{ remove: PendingPublish; postAgain: PendingPublish }>();

  $: type = unsentType(item);
  $: waiting = isWaiting(item);
  $: preview = type === 'post' ? previewOf(asScheduledItem(item).event) : null;
  $: label =
    preview !== null
      ? `${preview.kind} · ${relayModeLabel(item.relayMode)}`
      : type === 'vote'
        ? 'Poll vote'
        : 'Recipe pack deletion';
  $: link = unsentLink(item);
</script>

<article class="card" data-unsent={type}>
  <div class="head">
    <span class="when">{formatScheduleTime(item.eventData.created_at, now)}</span>
    <span class="meta">{label}</span>
  </div>

  {#if preview && (preview.text || preview.image || preview.pollOptions.length > 0)}
    <div class="body">
      {#if preview.image}
        <img class="thumb" src={preview.image.url} alt={preview.image.alt} loading="lazy" />
      {/if}
      <div class="min-w-0 flex-1">
        {#if preview.text}<p class="text">{preview.text}</p>{/if}
        {#if preview.pollOptions.length > 0}
          <ul class="options">
            {#each preview.pollOptions as option}<li>{option}</li>{/each}
          </ul>
        {/if}
        {#if preview.moreMedia > 0}
          <p class="more">
            {preview.image ? '+' : ''}{preview.moreMedia}
            {preview.image ? 'more' : ''}
            {preview.moreMedia === 1 ? 'attachment' : 'attachments'}
          </p>
        {/if}
      </div>
    </div>
  {/if}

  <p class="explain">{sending ? 'Publishing now…' : unsentExplanation(item)}</p>
  {#if notice}<p class="notice" role="status">{notice}</p>{/if}

  <div class="actions">
    {#if !waiting && type === 'post'}
      <button type="button" class="primary" disabled={busy} on:click={() => dispatch('postAgain', item)}>
        {busy ? 'Working…' : 'Edit and post again'}
      </button>
    {:else if !waiting && link}
      <a class="primary" href={link}>{type === 'vote' ? 'Open poll' : 'Open pack'}</a>
    {/if}
    <button type="button" class="danger" disabled={busy || sending} on:click={() => dispatch('remove', item)}>
      Remove
    </button>
  </div>
</article>

<style>
  .card {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    padding: 1rem;
    border-radius: 0.75rem;
    background: var(--color-bg-secondary);
    border: 1px solid var(--color-input-border);
  }
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.25rem 0.75rem;
  }
  .when {
    font-weight: 600;
    color: var(--color-text-primary);
  }
  .meta,
  .more {
    font-size: 0.8125rem;
    color: var(--color-caption);
  }
  .body {
    display: flex;
    gap: 0.75rem;
  }
  .thumb {
    width: 4.5rem;
    height: 4.5rem;
    flex-shrink: 0;
    border-radius: 0.5rem;
    object-fit: cover;
    background: var(--color-input-bg);
  }
  .text {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-line-clamp: 4;
    line-clamp: 4;
    -webkit-box-orient: vertical;
    overflow: hidden;
    color: var(--color-text-primary);
  }
  .options {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    margin-top: 0.5rem;
  }
  .options li {
    padding: 0.25rem 0.625rem;
    font-size: 0.875rem;
    border-radius: 0.5rem;
    border: 1px solid var(--color-input-border);
    background: var(--color-input-bg);
    overflow-wrap: anywhere;
  }
  .explain {
    font-size: 0.9375rem;
    color: var(--color-text-primary);
  }
  .notice {
    padding: 0.5rem 0.75rem;
    font-size: 0.875rem;
    border-radius: 0.5rem;
    color: var(--color-text-primary);
    background: var(--color-input-bg);
    border: 1px solid var(--color-input-border);
  }
  .actions {
    display: flex;
    justify-content: flex-end;
    gap: 0.5rem;
    padding-top: 0.75rem;
    border-top: 1px solid var(--color-input-border);
  }
  .primary,
  .danger {
    padding: 0.5rem 0.875rem;
    font-size: 0.9375rem;
    font-weight: 600;
    border-radius: 0.5rem;
    text-align: center;
  }
  .primary {
    flex: 1;
    color: var(--color-on-action, #fff);
    background: var(--color-action);
  }
  .primary:hover:not(:disabled) {
    background: var(--color-action-hover);
  }
  .danger {
    color: #ef4444;
  }
  .danger:hover:not(:disabled) {
    background: rgba(239, 68, 68, 0.1);
  }
  .primary:disabled,
  .danger:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
</style>
