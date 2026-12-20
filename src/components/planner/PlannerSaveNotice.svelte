<script lang="ts">
  /** Why this week's changes aren't saved, or what the cook has to choose. */
  import StickyNotices from '../StickyNotices.svelte';
  import { conflictText, NOT_SAVED, SIGNING_AGAIN } from '$lib/mealplan/saveCopy';
  import { plannerSaving, plannerStore } from '$lib/stores/plannerStore';
  import { NOTICE_ID, noticeOnScreen } from './noticeOnScreen';

  export let weekId: string;
  /** The page is showing the other version. */
  export let showOther = false;

  const { notices } = plannerStore;
  $: notice = $notices[weekId];
  $: newerApp = notice?.why === 'newer-app';

  /** Says whether the notice can be seen, so the short status isn't shown as well. */
  function watched(node: HTMLElement) {
    noticeOnScreen.set(true);
    const observer = new IntersectionObserver(([entry]) =>
      noticeOnScreen.set(entry.isIntersecting)
    );
    observer.observe(node);
    return {
      destroy() {
        observer.disconnect();
        noticeOnScreen.set(false);
      }
    };
  }

  const BOX = 'flex flex-wrap items-center justify-between gap-3 px-4 py-3 rounded-xl border';
  const BUTTON =
    'min-h-[44px] px-4 rounded-full text-sm font-medium transition-all disabled:opacity-50';
  const BUTTON_STYLE =
    'color: var(--color-text-primary); border: 1px solid var(--color-input-border);';
</script>

{#if notice}
  <StickyNotices>
    {#if notice.signingAgain}
      <div role="status" class="{BOX} bg-amber-500/10 border-amber-500/30">
        <p class="text-sm" style="color: var(--color-text-primary)">{SIGNING_AGAIN}</p>
      </div>
    {:else}
      <div
        id={NOTICE_ID}
        tabindex="-1"
        role="alert"
        use:watched
        class="{BOX} bg-red-500/10 border-red-500/30"
      >
        <div class="flex-1 min-w-[12rem] text-sm" style="color: var(--color-text-primary)">
          <p>
            {notice.conflicts
              ? conflictText(notice.conflicts)
              : notice.why && NOT_SAVED[notice.why]}
          </p>
          {#if notice.other}
            <p class="font-medium mt-1">
              {#if !showOther}
                Showing your version
              {:else if newerApp}
                Showing the newer version
              {:else}
                Showing the other version
              {/if}
            </p>
          {/if}
        </div>
        <div class="flex flex-wrap gap-2">
          {#if notice.other}
            <button
              type="button"
              on:click={() => (showOther = !showOther)}
              class={BUTTON}
              style={BUTTON_STYLE}
            >
              {showOther ? 'See mine' : newerApp ? 'See the newer one' : 'See the other version'}
            </button>
          {/if}
          {#if notice.conflicts}
            <button
              type="button"
              on:click={() => plannerStore.keepMine(weekId)}
              disabled={$plannerSaving}
              class={BUTTON}
              style={BUTTON_STYLE}
            >
              Keep mine
            </button>
          {/if}
          {#if notice.other}
            <button
              type="button"
              on:click={() => plannerStore.useOther(weekId)}
              disabled={$plannerSaving}
              class={BUTTON}
              style={BUTTON_STYLE}
            >
              {newerApp ? 'Use the newer one' : 'Use the other version'}
            </button>
          {:else}
            <button
              type="button"
              on:click={() => plannerStore.retrySave(weekId)}
              disabled={$plannerSaving}
              class={BUTTON}
              style={BUTTON_STYLE}
            >
              {$plannerSaving ? 'Saving…' : 'Retry'}
            </button>
          {/if}
        </div>
      </div>
    {/if}
  </StickyNotices>
{/if}
