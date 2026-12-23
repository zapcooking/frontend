<script lang="ts">
  import XIcon from 'phosphor-svelte/lib/X';
  import StickyNotices from '../StickyNotices.svelte';
  import { NOTICE_ID, watchNotice } from '../saveNotice';
  import { askAgain } from '$lib/askAgain';
  import { nameList } from '$lib/nameList';
  import {
    pantryStore,
    pantryKept,
    pantryNotSaved,
    pantrySaving,
    pantrySigningAgain,
    type NotSaved
  } from '$lib/stores/pantryStore';

  const WHY: Record<NotSaved, string> = {
    locked:
      "A newer version of your pantry couldn't be unlocked, so your changes aren't saved. Check your signer and try again.",
    unconfirmed: "Your pantry changes aren't saved yet. Check your connection and try again.",
    'newer-app':
      "Your pantry was changed in a newer version of Zap Cooking, so your changes here can't be saved. If you use the newer one, your changes will be lost.",
    refused:
      "Your signer didn't approve this save, so your pantry changes aren't saved. Check your signer and try again.",
    changed:
      "Your pantry changed somewhere else while this was saving, so your changes aren't saved yet. Try again."
  };

  const BOX = 'flex items-center justify-between gap-3 px-4 py-3 rounded-xl border';
  const BUTTON =
    'min-h-[44px] px-4 rounded-full text-sm font-medium transition-all disabled:opacity-50';
</script>

{#if $pantrySigningAgain || $pantryNotSaved || $pantryKept.length > 0}
  <StickyNotices>
    {#if $pantrySigningAgain}
      <div role="status" class="{BOX} bg-amber-500/10 border-amber-500/30">
        <p class="text-sm" style="color: var(--color-text-primary)">
          Your pantry changed somewhere else, so your signer will ask you to approve this save
          again.
        </p>
      </div>
    {:else if $pantryNotSaved}
      <div
        id={NOTICE_ID}
        tabindex="-1"
        role="alert"
        use:watchNotice
        class="{BOX} flex-wrap bg-red-500/10 border-red-500/30"
      >
        <p class="text-sm flex-1 min-w-[12rem]" style="color: var(--color-text-primary)">
          {WHY[$pantryNotSaved]}
        </p>
        <button
          type="button"
          on:click={() =>
            $pantryNotSaved === 'newer-app'
              ? pantryStore.useNewer()
              : pantryStore.retrySave(askAgain())}
          disabled={$pantrySaving}
          class={BUTTON}
          style="color: var(--color-text-primary); border: 1px solid var(--color-input-border);"
        >
          {$pantryNotSaved === 'newer-app' ? 'Use the newer one' : 'Try again'}
        </button>
      </div>
    {:else if $pantryKept.length > 0}
      <div role="status" class="{BOX} bg-amber-500/10 border-amber-500/30">
        <p class="text-sm flex-1 min-w-0" style="color: var(--color-text-primary)">
          {#if $pantryKept.length === 1}
            {nameList($pantryKept)} is still in your pantry, because it was changed somewhere else. You
            can remove it again.
          {:else}
            {nameList($pantryKept)} are still in your pantry, because they were changed somewhere else.
            You can remove them again.
          {/if}
        </p>
        <button
          type="button"
          aria-label="Dismiss"
          on:click={() => pantryStore.dismissKept()}
          class="w-11 h-11 -my-2 -mr-3 flex-shrink-0 flex items-center justify-center rounded-full"
          style="color: var(--color-text-primary)"
        >
          <XIcon size={18} weight="bold" />
        </button>
      </div>
    {/if}
  </StickyNotices>
{/if}
