<script lang="ts">
  /**
   * Says that a meal plan, grocery or pantry change is saving, saved, or not saved, wherever
   * the cook is in My Kitchen. Other devices don't have it until a relay does.
   */
  import { tick } from 'svelte';
  import { goto } from '$app/navigation';
  import { page } from '$app/stores';
  import {
    nextBatch,
    NO_BATCH,
    statusLine,
    VIEW,
    type OnPage,
    type StatusLine
  } from '$lib/kitchenSaveStatus';
  import { groceryStore } from '$lib/stores/groceryStore';
  import { PANTRY as PANTRY_ID } from '$lib/pantry/keptPantry';
  import { pantryStore } from '$lib/stores/pantryStore';
  import { plannerCurrentWeekId, plannerStore } from '$lib/stores/plannerStore';
  import { NOTICE_ID, noticeOnScreen } from './saveNotice';

  const PLANNER = '/my-kitchen/planner';
  const GROCERY = '/my-kitchen/grocery';
  const PANTRY = '/my-kitchen/pantry';
  const { saveStatus: planner } = plannerStore;
  const { saveStatus: grocery } = groceryStore;
  const { saveStatus: pantry } = pantryStore;

  function onPage(path: string, listId: string | undefined, weekId: string): OnPage {
    if (path === PLANNER) return { kind: 'planner', id: weekId };
    if (path === PANTRY) return { kind: 'pantry', id: PANTRY_ID };
    if (path === GROCERY) return { kind: 'grocery', id: null };
    return path.startsWith(`${GROCERY}/`) && listId ? { kind: 'grocery', id: listId } : null;
  }
  $: path = $page.url.pathname.replace(/\/$/, '');
  $: here = onPage(path, $page.params.id, $plannerCurrentWeekId);

  let batch = NO_BATCH;
  $: all = { planner: $planner, grocery: $grocery, pantry: $pantry };
  $: batch = nextBatch(batch, all);
  $: line = statusLine(all, batch, here, $noticeOnScreen);

  async function view({ kind, id }: NonNullable<StatusLine['view']>) {
    if (kind === 'planner') void plannerStore.goToWeek(id);
    const target = { planner: PLANNER, grocery: `${GROCERY}/${id}`, pantry: PANTRY }[kind];
    if (path !== target) await goto(target);
    await tick();
    const notice = document.getElementById(NOTICE_ID);
    notice?.scrollIntoView({ block: 'nearest' });
    notice?.focus({ preventScroll: true });
  }
</script>

<!-- Always here, so each line is read out once when it changes. -->
<p class="sr-only" role="status">{line ? line.text : ''}</p>

{#if line?.view}
  {@const target = line.view}
  <button type="button" class="status failed" on:click={() => view(target)}>
    {line.text} <span class="view">{VIEW}</span>
  </button>
{:else if line}
  <div class="status" aria-hidden="true">{line.text}</div>
{/if}

<style>
  .status {
    /* Above the Back to top button, and clear of the + button on the right. */
    --content-left: 0px;
    position: fixed;
    left: calc(var(--content-left) + 1rem);
    bottom: calc(var(--bottom-nav-height, 0px) + 4.25rem + var(--timer-widget-offset, 0px));
    z-index: 40;
    max-width: calc(100vw - var(--content-left) - 6.5rem);
    padding: 0.5rem 0.875rem;
    border-radius: 1.25rem;
    background-color: var(--color-input-bg);
    border: 1px solid var(--color-input-border);
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.25);
    color: var(--color-text-primary);
    font-size: 0.8125rem;
    font-weight: 500;
    text-align: left;
    pointer-events: none;
  }
  .failed {
    min-height: 44px;
    border-color: var(--color-danger);
    pointer-events: auto;
  }
  .view {
    font-weight: 700;
    text-decoration: underline;
  }
  /* The sidebar's width, as ScrollToTopButton has it. No bottom nav here. */
  @media (min-width: 1024px) {
    .status {
      --content-left: calc(14rem + 5px);
      bottom: calc(4.5rem + var(--timer-widget-offset, 0px));
    }
  }
  @media (min-width: 1280px) {
    .status {
      --content-left: calc(20rem + 5px);
    }
  }
</style>
