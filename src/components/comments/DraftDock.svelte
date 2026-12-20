<script lang="ts">
  /**
   * DraftDock — minimized reply drafts docked along the bottom edge.
   * Note drafts now live inside Monocomposer's Saved Drafts drawer; this dock
   * handles remaining inline reply drafts until replies migrate in PR 3.
   */
  import { goto } from '$app/navigation';
  import { eventIdPath } from '$lib/utils/eventUrl';
  import ChatIcon from 'phosphor-svelte/lib/Chat';
  import {
    replyDraftsStore,
    deleteReplyDraft,
    replyDraftResumeTarget,
    draftDockVisible
  } from '$lib/replyDraftStore';
  import { draftOwner } from '$lib/draftOwner';

  $: replyDrafts = $replyDraftsStore.filter((d) => d.pubkey === $draftOwner);
  $: tabCount = replyDrafts.length;
  // The back-to-top button shares this bottom zone — it lifts above the
  // docked tabs while any draft waits.
  $: draftDockVisible.set(tabCount > 0);

  function resumeReply(targetId: string) {
    replyDraftResumeTarget.set(targetId);
    try {
      goto(eventIdPath(targetId));
    } catch {
      // Not an event id — leave the draft in place rather than navigate.
    }
  }

  function discardReply(targetId: string) {
    if (!confirm('Discard this reply draft? This cannot be undone.')) return;
    deleteReplyDraft(targetId);
  }
</script>

{#if tabCount > 0}
  <div
    class="fixed z-30 flex items-end gap-1 overflow-x-auto"
    style="left: 0.75rem; right: 0.75rem; bottom: calc(var(--bottom-nav-height, 56px) + env(safe-area-inset-bottom, 0px));"
  >
    {#each replyDrafts as draft (draft.targetId)}
      <div
        class="flex items-center gap-1.5 pl-2.5 pr-1 py-2 rounded-t-xl cursor-pointer shrink-0 max-w-[11rem]"
        style="background: var(--color-input-bg); border: 1px solid var(--color-input-border); border-bottom: none; box-shadow: 0 -4px 12px rgba(0, 0, 0, 0.25);"
        on:click={() => resumeReply(draft.targetId)}
        on:keydown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            resumeReply(draft.targetId);
          }
        }}
        role="button"
        tabindex="0"
        aria-label="Continue reply draft"
      >
        <ChatIcon size={13} class="text-caption shrink-0" weight="fill" />
        <span class="text-xs truncate min-w-0" style="color: var(--color-text-primary)">
          {draft.preview || 'Reply'}
        </span>
        <button
          type="button"
          on:click|stopPropagation={() => discardReply(draft.targetId)}
          class="p-0.5 text-caption hover:text-primary shrink-0"
          aria-label="Discard reply draft"
        >
          <svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>
    {/each}
  </div>
{/if}
