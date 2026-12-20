<script lang="ts">
  /**
   * Says that a meal plan change is saving, saved, or not saved, wherever the cook
   * has scrolled to in My Kitchen. Until a relay has it, closing the site loses it.
   */
  import { tick } from 'svelte';
  import { goto } from '$app/navigation';
  import { page } from '$app/stores';
  import { statusLine, VIEW } from '$lib/mealplan/saveCopy';
  import { plannerCurrentWeekId, plannerStore } from '$lib/stores/plannerStore';
  import { NOTICE_ID, noticeOnScreen } from './noticeOnScreen';

  const PLANNER = '/my-kitchen/planner';
  const { saveStatus } = plannerStore;
  $: onPlanner = $page.url.pathname.replace(/\/$/, '') === PLANNER;
  $: line = statusLine($saveStatus, onPlanner ? $plannerCurrentWeekId : null, $noticeOnScreen);

  async function view(weekId: string) {
    void plannerStore.goToWeek(weekId);
    if (!onPlanner) await goto(PLANNER);
    await tick();
    const notice = document.getElementById(NOTICE_ID);
    notice?.scrollIntoView({ block: 'nearest' });
    notice?.focus({ preventScroll: true });
  }
</script>

<!-- Always here, so each line is read out once when it changes. -->
<p class="sr-only" role="status">{line ? line.text : ''}</p>

{#if line?.view}
  {@const weekId = line.view}
  <button type="button" class="status failed" on:click={() => view(weekId)}>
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
