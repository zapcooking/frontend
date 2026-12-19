<script lang="ts">
  import { onMount, tick } from 'svelte';
  import XIcon from 'phosphor-svelte/lib/X';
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

  let notice: HTMLDivElement;
  let height = 0;

  /** Scrolls what's being typed in out from under the notice. */
  function uncover() {
    const input = document.activeElement;
    if (!notice || !input?.closest('#app-scroll input')) return;
    const under = notice.getBoundingClientRect();
    const typing = input.getBoundingClientRect();
    if (typing.top < under.bottom + 8 && typing.bottom > under.top) {
      document.getElementById('app-scroll')?.scrollBy({ top: typing.top - under.bottom - 8 });
    }
  }
  // It appeared or changed, an input was tapped, or the phone's keyboard opened.
  $: if (height) void tick().then(uncover);
  onMount(() => {
    const later = () => requestAnimationFrame(uncover);
    const view = window.visualViewport;
    document.addEventListener('focusin', later);
    view?.addEventListener('resize', later);
    return () => {
      document.removeEventListener('focusin', later);
      view?.removeEventListener('resize', later);
    };
  });

  const BOX = 'flex items-center justify-between gap-3 px-4 py-3 rounded-xl border';
  const BUTTON =
    'min-h-[44px] px-4 rounded-full text-sm font-medium transition-all disabled:opacity-50';
</script>

{#if $pantrySigningAgain || $pantryNotSaved || $pantryKept.length > 0}
  <!-- Stays below the site header, so it's seen from far down a long pantry. -->
  <div class="sticky z-20 notices" bind:this={notice} bind:clientHeight={height}>
    {#if $pantrySigningAgain}
      <div role="status" class="{BOX} bg-amber-500/10 border-amber-500/30">
        <p class="text-sm" style="color: var(--color-text-primary)">
          Your pantry changed somewhere else, so your signer will ask you to approve this save
          again.
        </p>
      </div>
    {:else if $pantryNotSaved}
      <div role="alert" class="{BOX} flex-wrap bg-red-500/10 border-red-500/30">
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
  </div>
{/if}

<style>
  .notices {
    /* The page's scroller is padded by the header's height, so this is just below it. */
    top: 0;
    background-color: var(--color-bg-primary);
    border-radius: 0.75rem;
  }
</style>
