<script lang="ts">
  /**
   * Reports as ids and counts. Never load, link to or preview the post here. A note is only
   * the reporter's words, but it could describe or link to the post, so it opens on a click.
   */
  import { createEventDispatcher } from 'svelte';
  import { ADMIN_PUBKEY, BACKUP_ADMIN_PUBKEY } from '$lib/adminAuth';
  import { REPORT_APPS, REPORT_APP_NAMES } from '$lib/reads/reportApp';
  import type { ReportedItem } from '$lib/reads/reportQueue';

  export let items: ReportedItem[];
  export let total: number;
  export let busy: boolean;

  const dispatch = createEventDispatcher<{
    handle: ReportedItem;
    reopen: ReportedItem;
    block: ReportedItem;
    hidePost: ReportedItem;
    hideAccount: ReportedItem;
    notes: ReportedItem;
  }>();

  const REASONS: Record<string, string> = {
    child_safety: 'Child safety',
    illegal: 'Illegal content',
    harassment: 'Harassment or hate',
    nsfw: 'Nudity or sexual content',
    spam: 'Spam',
    profanity: 'Hateful or abusive',
    impersonation: 'Impersonation',
    malware: 'Malware or scam link',
    other: 'Something else'
  };
  const label = (reason: string) => REASONS[reason] ?? reason;
  const reasonsOf = (item: ReportedItem) =>
    Object.entries(item.reasons)
      .map(([reason, count]) => (count > 1 ? `${label(reason)} (${count})` : label(reason)))
      .join(', ');
  const appsOf = ({ apps }: ReportedItem) =>
    REPORT_APPS.flatMap((app) => {
      const count = apps[app] ?? 0;
      return count > 1 ? `${REPORT_APP_NAMES[app]} (${count})` : count ? REPORT_APP_NAMES[app] : [];
    }).join(', ');
  const when = (iso: string) => new Date(iso).toLocaleString();
  const who = (pubkey: string) =>
    pubkey === ADMIN_PUBKEY
      ? 'the main admin'
      : pubkey === BACKUP_ADMIN_PUBKEY
        ? 'the backup admin'
        : pubkey;
</script>

{#if items.length === 0}
  <p class="muted">None.</p>
{:else}
  {#if total > items.length}
    <p class="muted">Showing {items.length} of {total}.</p>
  {/if}
  <ul>
    {#each items as item (item.id)}
      {@const notes = item.notes.length + item.moreNotes}
      <li class:urgent={item.urgent}>
        <div class="head">
          <strong>{reasonsOf(item)}</strong>
          <span>{item.count} {item.count === 1 ? 'report' : 'reports'}</span>
        </div>
        <div class="muted">
          {#if item.count > 1}First {when(item.first)}, last {when(item.last)}{:else}{when(
              item.last
            )}{/if}
        </div>
        {#if appsOf(item)}<div class="muted">Sent from: {appsOf(item)}</div>{/if}
        <div class="mono">Author: {item.pubkey}</div>
        {#if item.eventId}<div class="mono">Post: {item.eventId}</div>
        {/if}
        {#if item.naddr}
          <div class="mono">
            {item.addressChecked || !item.eventId ? 'Address' : 'Address, not checked'}: {item.naddr}
          </div>
        {/if}
        {#if !item.eventId && !item.naddr}<div>The person was reported, not a post.</div>{/if}
        {#if notes > 0}
          <details>
            <summary>{notes === 1 ? 'Show the note' : `Show the notes (${notes})`}</summary>
            {#each item.notes as note}
              <p class="note">{when(note.at)}, {label(note.reason)}: {note.text}</p>
            {/each}
            {#if item.moreNotes > 0}
              <button on:click={() => dispatch('notes', item)} disabled={busy}>
                Show older notes ({item.moreNotes})
              </button>
            {/if}
          </details>
        {/if}
        {#if item.handled}
          <div>
            {item.open ? 'Handled before, then reported again. Last handled' : 'Handled'} by {who(
              item.handled.by
            )}, {when(item.handled.at)}
          </div>
        {/if}
        <div class="actions">
          {#if item.open}
            <button on:click={() => dispatch('handle', item)} disabled={busy}>Mark handled</button>
          {:else}
            <button on:click={() => dispatch('reopen', item)} disabled={busy}>Reopen</button>
          {/if}
          <button on:click={() => dispatch('block', item)} disabled={busy}>Block pubkey</button>
          {#if item.eventId || item.naddr}
            <button on:click={() => dispatch('hidePost', item)} disabled={busy}>
              Hide post everywhere
            </button>
          {/if}
          <button on:click={() => dispatch('hideAccount', item)} disabled={busy}>
            Hide account everywhere
          </button>
        </div>
      </li>
    {/each}
  </ul>
{/if}

<style>
  ul {
    list-style: none;
    padding: 0;
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }
  li {
    border: 1px solid var(--color-input-border);
    border-radius: 0.5rem;
    padding: 0.75rem 1rem;
    background: var(--color-bg-secondary);
    font-size: 0.85rem;
  }
  li.urgent {
    border-color: var(--color-danger);
  }
  .head {
    display: flex;
    justify-content: space-between;
    gap: 1rem;
  }
  .muted {
    color: var(--color-text-secondary);
    font-size: 0.8rem;
  }
  .mono {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 0.75rem;
    word-break: break-all;
  }
  summary {
    cursor: pointer;
  }
  .note {
    margin: 0.25rem 0 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-top: 0.5rem;
  }
  button {
    font-size: 0.8rem;
    padding: 0.25rem 0.75rem;
    border-radius: 999px;
    border: 1px solid var(--color-input-border);
    background: transparent;
    cursor: pointer;
    color: inherit;
  }
  button:disabled {
    opacity: 0.6;
  }
</style>
