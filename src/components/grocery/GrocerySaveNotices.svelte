<script lang="ts">
  /** What happened to this list's last save, when the cook needs to know. */
  import { goto } from '$app/navigation';
  import XIcon from 'phosphor-svelte/lib/X';
  import StickyNotices from '../StickyNotices.svelte';
  import { NOTICE_ID, watchNotice } from '../saveNotice';
  import { askAgain } from '$lib/askAgain';
  import { keptText, NOT_SAVED, SIGNING_AGAIN } from '$lib/grocery/saveCopy';
  import { groceryStore, grocerySaving } from '$lib/stores/groceryStore';

  export let listId: string;

  const { notices } = groceryStore;
  $: notice = $notices[listId];

  function remove() {
    groceryStore.removeDeleted(listId);
    goto('/my-kitchen/grocery');
  }

  const BOX = 'flex items-center justify-between gap-3 px-4 py-3 rounded-xl border';
  const BUTTON =
    'min-h-[44px] px-4 rounded-full text-sm font-medium transition-all disabled:opacity-50';
</script>

{#if notice}
  <StickyNotices>
    {#if notice.signingAgain}
      <div role="status" class="{BOX} bg-amber-500/10 border-amber-500/30">
        <p class="text-sm" style="color: var(--color-text-primary)">{SIGNING_AGAIN}</p>
      </div>
    {:else if notice.why}
      <div
        id={NOTICE_ID}
        tabindex="-1"
        role="alert"
        use:watchNotice
        class="{BOX} flex-wrap bg-red-500/10 border-red-500/30"
      >
        <p class="text-sm flex-1 min-w-[12rem]" style="color: var(--color-text-primary)">
          {NOT_SAVED[notice.why]}
        </p>
        <div class="flex flex-wrap gap-2">
          <button
            type="button"
            on:click={() =>
              notice.why === 'deleted'
                ? groceryStore.keepDeleted(listId, askAgain())
                : groceryStore.retrySave(listId, askAgain())}
            disabled={$grocerySaving}
            class={BUTTON}
            style="color: var(--color-text-primary); border: 1px solid var(--color-input-border);"
          >
            {notice.why === 'deleted' ? 'Keep this list' : 'Try again'}
          </button>
          {#if notice.why === 'deleted'}
            <button
              type="button"
              on:click={remove}
              disabled={$grocerySaving}
              class={BUTTON}
              style="color: var(--color-danger); border: 1px solid var(--color-input-border);"
            >
              Remove it
            </button>
          {/if}
        </div>
      </div>
    {:else if notice.kept}
      <div role="status" class="{BOX} bg-amber-500/10 border-amber-500/30">
        <p class="text-sm flex-1 min-w-0" style="color: var(--color-text-primary)">
          {keptText(notice.kept)}
        </p>
        <button
          type="button"
          aria-label="Dismiss"
          on:click={() => groceryStore.dismissKept(listId)}
          class="w-11 h-11 -my-2 -mr-3 flex-shrink-0 flex items-center justify-center rounded-full"
          style="color: var(--color-text-primary)"
        >
          <XIcon size={18} weight="bold" />
        </button>
      </div>
    {/if}
  </StickyNotices>
{/if}
