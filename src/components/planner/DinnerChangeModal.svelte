<script lang="ts">
  /**
   * Change one planned dinner: pick a replacement, review what it does to
   * the week and the grocery list, then approve. Nothing is saved before the
   * cook approves. The checks and saves are in `$lib/mealplan/dinnerChange`.
   */
  import { createEventDispatcher, onDestroy, onMount, tick } from 'svelte';
  import { get } from 'svelte/store';
  import { ndk, userPublickey } from '$lib/nostr';
  import {
    findSuggestions,
    isSameRecipe,
    loadNewDinner,
    parseDinnerRequest,
    sousChefServings
  } from '$lib/mealplan/dinnerChange/suggest';
  import { dinnerChangeDeps } from '$lib/mealplan/dinnerChange/deps';
  import {
    carryChoices,
    rowsOnAtStart,
    sameDinner,
    type DinnerReview,
    type RowGroup
  } from '$lib/mealplan/dinnerChange/review';
  import {
    approve,
    openReview,
    type ApprovalResult,
    type DinnerChoice
  } from '$lib/mealplan/dinnerChange/save';
  import {
    COULDNT_CHECK,
    DAY_NAMES,
    GROUP_NAMES,
    NO_LIST,
    REVIEW_CHANGED,
    UNREADABLE,
    dinnerName,
    groceryCount,
    progressAfter,
    resultText,
    rowLabel,
    rowText,
    stayingText,
    type Progress
  } from '$lib/mealplan/dinnerChange/copy';
  import { scalingMessage } from '$lib/mealplan/ketoDraft/approval';
  import type { MealPlanDayKey, MealSlot } from '$lib/mealplan/schema';
  import { keeperDeps, type FoundRecipe, type KeeperLookup } from '$lib/keepers/find';
  import { describeKeeperRequest, type KeeperRequest } from '$lib/keepers/request';
  import { minutesText } from '$lib/keepers/time';
  import { keepersFlag, refreshKeepers } from '$lib/stores/keepers';
  import {
    activeKitchenProfile,
    recordDeliberateDinnerPick,
    withdrawDeliberateDinnerPick
  } from '$lib/stores/kitchenProfile';
  import { groceryStore } from '$lib/stores/groceryStore';
  import { REVIEW_LOCKED } from '$lib/grocery/lockedCopy';
  import { plannerStore } from '$lib/stores/plannerStore';
  import { sousChefCookFlag } from '$lib/souschef/cook/flag';
  import { askAgain, type AskAgain } from '$lib/askAgain';
  import GroceryLockedNotice from '../grocery/GroceryLockedNotice.svelte';
  import Button from '../Button.svelte';
  import Modal from '../Modal.svelte';
  import RecipePickerModal from '../RecipePickerModal.svelte';

  export let weekId: string;
  export let day: MealPlanDayKey;

  const dispatch = createEventDispatcher<{ close: void }>();
  const deps = dinnerChangeDeps();
  const account = get(userPublickey);
  const dayName = DAY_NAMES[day];
  const week = get(plannerStore).weeks[weekId];
  const plan = week?.status === 'ok' ? week.plan : null;
  const currentDinner: MealSlot | null = plan?.days[day]?.slots?.dinner ?? null;

  type Pick = {
    a: string;
    title: string;
    /** Chosen in the recipe picker, so it may count toward a weeknight limit. */
    own: boolean;
    minutes: number | null;
  };

  let step: 'choose' | 'checking' | 'review' | 'done' = 'choose';
  let closed = false;
  let pickerOpen = false;

  // ── Step 1 ──
  let ask = '';
  let request: KeeperRequest | null = null;
  let anyKeepers = false;
  let savedKeepers = 0;
  let mine: KeeperLookup | null = null;
  let others: FoundRecipe[] | null = null;
  let chooseNotice = '';
  let searchNumber = 0;

  function search() {
    if (!plan) return;
    const number = ++searchNumber;
    const current = () => !closed && number === searchNumber;
    chooseNotice = '';
    mine = null;
    others = null;
    request = parseDinnerRequest(ask, get(activeKitchenProfile), day);
    const keepers = $keepersFlag ? refreshKeepers() : [];
    anyKeepers = keepers.length > 0;
    const found = findSuggestions(keepers, request, plan, keeperDeps(get(ndk), account));
    savedKeepers = found.saved;
    void found.keepers.then((r) => current() && (mine = r));
    void found.others
      .catch((err) => {
        console.warn('[Dinner changes] Community recipes failed', err);
        return [] as FoundRecipe[];
      })
      .then((r) => current() && (others = r));
  }

  function keepersHeading(r: KeeperLookup, total: number): string {
    if (!total) {
      return anyKeepers ? 'No other Keepers to suggest.' : 'You haven’t saved any Keepers yet.';
    }
    if (r.matches.length) return 'Your Keepers';
    return r.notLoaded === total
      ? 'Couldn’t load your Keepers right now.'
      : 'None of your Keepers fit this request.';
  }

  const timeText = (minutes: number | null) =>
    minutes === null ? 'Its total time isn’t clear.' : `It takes ${minutesText(minutes)}.`;

  // ── Step 2 ──
  let pick: Pick | null = null;
  let choice: DinnerChoice | null = null;
  let review: DinnerReview | null = null;
  let on = new Set<string>();
  let notice = '';
  let saving = false;
  /** The last attempt didn't finish; `Try again` repeats it. */
  let failure = '';
  /** A list that couldn't be unlocked may be this week's. */
  let listLocked = false;
  let lastOn: ReadonlySet<string> = new Set();
  /** What earlier attempts saved, or may have. */
  let progress: Progress = 'none';
  $: dinnerSaved = progress === 'dinner-saved' || progress === 'groceries-unsure';
  let doneText = '';
  let doneListId: string | null = null;
  let headingEl: HTMLElement | null = null;

  const GROUPS: RowGroup[] = ['remove', 'change', 'add', 'more'];
  $: groups = GROUPS.map((group) => ({
    group,
    rows: review?.rows.filter((r) => r.group === group) ?? []
  })).filter((g) => g.rows.length);
  $: servingsLine = review
    ? sousChefServings(review, $activeKitchenProfile.householdServings ?? null, $sousChefCookFlag)
    : null;
  $: scaling = review?.scaling ?? null;
  $: groceriesFor =
    scaling && (scaling.status === 'scaled' || scaling.status === 'same') ? scaling.planned : null;
  $: scalingNote =
    scaling &&
    (scaling.unscaledLines.length || (scaling.status !== 'scaled' && scaling.status !== 'same'))
      ? scalingMessage(scaling)
      : '';

  /** Moves focus to the new content, so it's read out and Tab carries on from there. */
  async function focusHeading() {
    await tick();
    headingEl?.focus();
  }

  async function choose(next: Pick) {
    if (currentDinner?.type === 'recipe' && isSameRecipe(currentDinner.a, next.a)) {
      chooseNotice = `That’s already ${dayName}’s dinner.`;
      return;
    }
    pick = next;
    await prepareReview();
  }

  /** `again`: the cook tapped Try again, so their signer may be asked again. */
  async function prepareReview(again?: AskAgain) {
    if (!pick || !request) return;
    step = 'checking';
    failure = '';
    listLocked = false;
    void focusHeading();
    try {
      const next = await loadNewDinner(get(ndk), pick);
      choice = { weekId, day, next, planned: request.servings?.value ?? null };
      const opened = await openReview(again ? dinnerChangeDeps(again) : deps, choice);
      // Without a store load to back it up, it's only "couldn't check".
      listLocked = opened === 'locked' && $groceryStore.lockedWhy !== null;
      review = opened === 'locked' ? null : opened;
    } catch (err) {
      console.error('[Dinner changes] Preparing the review failed', err);
      review = null;
    }
    if (closed) return;
    if (!review) {
      if (!listLocked) failure = COULDNT_CHECK;
      return;
    }
    notice = sameDinner(review.replaced, currentDinner) ? '' : REVIEW_CHANGED;
    progress = review.dinnerSaved ? 'dinner-saved' : 'none';
    on = rowsOnAtStart(review);
    step = 'review';
    void focusHeading();
  }

  function toggle(key: string) {
    const next = new Set(on);
    if (!next.delete(key)) next.add(key);
    on = next;
    failure = '';
  }

  async function save(rows: ReadonlySet<string>, again?: AskAgain) {
    if (saving || !choice || !review) return;
    saving = true;
    failure = '';
    notice = '';
    lastOn = new Set(rows);
    const reviewed = review;
    let result: ApprovalResult;
    try {
      result = await approve(again ? dinnerChangeDeps(again) : deps, {
        account,
        choice,
        review: reviewed,
        on: lastOn,
        onDinnerSaved: () => {
          if (progress !== 'groceries-unsure') progress = 'dinner-saved';
          updatePicks();
        }
      });
    } catch (err) {
      console.error('[Dinner changes] Approval failed', err);
      // It may have stopped after a save.
      result = {
        status:
          progress === 'dinner-saved' || progress === 'groceries-unsure'
            ? 'groceries-unconfirmed'
            : 'dinner-unconfirmed'
      };
    }
    saving = false;
    if (closed) return;
    switch (result.status) {
      case 'account-changed':
        return close();
      case 'changed':
        on = carryChoices(reviewed, on, result.review);
        review = result.review;
        progress = review.dinnerSaved ? 'dinner-saved' : 'none';
        notice = REVIEW_CHANGED;
        return focusHeading();
      case 'saved':
        doneText = resultText(reviewed, result);
        doneListId = result.groceries ? result.listId : null;
        step = 'done';
        return focusHeading();
      default:
        failure = resultText(reviewed, result, progress);
        progress = progressAfter(progress, result.status);
    }
  }

  /** Only a recipe the cook found themselves counts; anything else takes an earlier pick back. */
  function updatePicks() {
    const at = { weekId, day, slot: 'dinner' };
    withdrawDeliberateDinnerPick(at);
    if (pick?.own) recordDeliberateDinnerPick({ ...at, minutes: pick.minutes });
  }

  function close() {
    if (closed) return;
    closed = true;
    dispatch('close');
  }

  const unsubscribe = userPublickey.subscribe((pubkey) => {
    // Not while mounting: the parent isn't listening yet, and nothing has changed.
    if (pubkey !== account) close();
  });
  onMount(search);
  onDestroy(() => {
    closed = true;
    unsubscribe();
  });
</script>

<Modal open={!pickerOpen} cleanup={close} locked={saving} autoHeight fullScreenMobile compact>
  <span slot="title">Change {dayName}’s dinner</span>

  <div class="flex flex-col gap-4 text-sm" data-testid="dinner-change">
    {#if step === 'choose'}
      <p>
        Now: <span class="font-semibold break-words">{dinnerName(currentDinner)}</span>
      </p>

      <form class="flex flex-col gap-1.5" on:submit|preventDefault={search}>
        <label for="dinner-change-ask" class="font-medium">Anything in mind?</label>
        <div class="flex gap-2">
          <input
            id="dinner-change-ask"
            type="text"
            bind:value={ask}
            maxlength="300"
            placeholder="Under 25 minutes, for two"
            class="input min-w-0 flex-1"
          />
          <button type="submit" class="plain-btn flex-shrink-0">Search</button>
        </div>
      </form>

      {#if request}
        <p class="text-xs text-caption" data-testid="dinner-change-limits">
          Looking for: {describeKeeperRequest(request).join(' · ')}
        </p>
      {/if}
      {#if chooseNotice}<p role="alert">{chooseNotice}</p>{/if}

      {#if $keepersFlag}
        <section
          class="flex flex-col gap-2"
          aria-label="Your Keepers"
          data-testid="dinner-change-keepers"
        >
          {#if !mine}
            <p role="status">Checking your Keepers…</p>
          {:else}
            <h3 class="text-base font-semibold">{keepersHeading(mine, savedKeepers)}</h3>
            <ul class="flex flex-col gap-2">
              {#each mine.matches as match (match.a)}
                <li class="card">
                  <span class="font-semibold break-words">{match.title}</span>
                  <span>You marked this as a Keeper. {timeText(match.minutes)}</span>
                  {#if match.changed}
                    <span>Changed since you saved it. Check it before you cook.</span>
                  {/if}
                  <button
                    type="button"
                    class="plain-btn"
                    aria-label={`Choose ${match.title}`}
                    on:click={() => choose({ ...match, own: false })}>Choose</button
                  >
                </li>
              {/each}
            </ul>
            {#if mine.unclearTime > 0}
              <p class="text-xs text-caption">
                {mine.unclearTime === 1
                  ? '1 Keeper left out because its total time isn’t clear.'
                  : `${mine.unclearTime} Keepers left out because their total times aren’t clear.`}
              </p>
            {/if}
            {#if mine.notLoaded > 0 && mine.notLoaded < savedKeepers}
              <p class="text-xs text-caption">
                {mine.notLoaded}
                {mine.notLoaded === 1 ? 'Keeper' : 'Keepers'} couldn’t be loaded right now.
              </p>
            {/if}
          {/if}
        </section>
      {/if}

      <section
        class="flex flex-col gap-2"
        aria-label="Other recipes"
        data-testid="dinner-change-others"
      >
        <h3 class="text-base font-semibold">Other recipes</h3>
        {#if !others}
          <p role="status">Looking through community recipes…</p>
        {:else if others.length === 0}
          <p>No other recipes found for this request.</p>
        {:else}
          <ul class="flex flex-col gap-2">
            {#each others as recipe (recipe.a)}
              <li class="card">
                <span class="font-semibold break-words">{recipe.title}</span>
                <span>{timeText(recipe.minutes)}</span>
                <button
                  type="button"
                  class="plain-btn"
                  aria-label={`Choose ${recipe.title}`}
                  on:click={() => choose({ ...recipe, own: false })}>Choose</button
                >
              </li>
            {/each}
          </ul>
        {/if}
      </section>

      <p class="text-xs text-caption">
        I checked time and meal only, not ingredients, allergies or diet.
      </p>
      <div class="flex flex-wrap justify-end gap-2">
        <Button primary={false} on:click={close}>Cancel</Button>
        <button type="button" class="plain-btn" on:click={() => (pickerOpen = true)}>
          Choose my own
        </button>
      </div>
    {:else if step === 'checking'}
      <div bind:this={headingEl} tabindex="-1" class="outline-none">
        {#if listLocked}
          <GroceryLockedNotice {weekId} action="dinner" on:continue={() => prepareReview()} />
        {:else if failure}
          <p role="alert">{failure}</p>
        {:else}
          <p role="status">Checking your plan and grocery list…</p>
        {/if}
      </div>
      <div class="flex flex-wrap justify-end gap-2">
        <Button primary={false} on:click={close}>Cancel</Button>
        {#if failure || listLocked}<Button primary on:click={() => prepareReview(askAgain())}
            >Try again</Button
          >{/if}
      </div>
    {:else if step === 'review' && review}
      <div bind:this={headingEl} tabindex="-1" class="flex flex-col gap-1 outline-none">
        {#if notice}<p role="alert" class="font-semibold">{notice}</p>{/if}
        {#if progress === 'none'}<p>Nothing changes until you approve it.</p>{/if}
      </div>

      <section
        class="flex flex-col gap-1"
        aria-labelledby="dinner-change-dinner"
        data-testid="dinner-change-dinner-section"
      >
        <h3 id="dinner-change-dinner" class="text-base font-semibold">Dinner</h3>
        {#if dinnerSaved}
          <p>{dayName}’s dinner is already changed to {review.next.title}.</p>
        {:else}
          <p class="break-words">
            {dayName}: {dinnerName(review.replaced)}
            <span aria-hidden="true">→</span><span class="sr-only">changes to</span>
            {review.next.title}. Your other days stay the same.
          </p>
          {#if review.hasNote}<p>{dayName}’s note stays as it is.</p>{/if}
        {/if}
      </section>

      <section
        class="flex flex-col gap-3"
        aria-labelledby="dinner-change-groceries"
        data-testid="dinner-change-groceries-section"
      >
        <h3 id="dinner-change-groceries" class="text-base font-semibold">
          {groceriesFor && review.groceries === 'ready'
            ? `Groceries for ${groceriesFor}`
            : 'Groceries'}
        </h3>
        {#if review.groceries === 'no-list'}
          <p>{NO_LIST}</p>
        {:else if review.groceries === 'locked'}
          <p>{REVIEW_LOCKED}</p>
        {:else if review.groceries === 'unreadable'}
          <p>{UNREADABLE}</p>
        {:else}
          {#if scalingNote}<p class="text-xs text-caption">{scalingNote}</p>{/if}
          {#each groups as { group, rows } (group)}
            <fieldset class="flex flex-col" disabled={saving}>
              <legend class="font-medium">{GROUP_NAMES[group]}</legend>
              {#each rows as row (row.key)}
                <label class="row">
                  <input
                    type="checkbox"
                    class="mt-0.5 h-5 w-5 flex-shrink-0"
                    checked={on.has(row.key)}
                    aria-label={rowLabel(row)}
                    on:change={() => toggle(row.key)}
                  />
                  <span class="min-w-0 break-words">{rowText(row)}</span>
                </label>
              {/each}
            </fieldset>
          {/each}
          {#if review.inKitchen.length}
            <div>
              <h4 class="font-medium">Already in your kitchen</h4>
              <ul class="list-disc pl-5">
                {#each review.inKitchen as item}
                  <li class="break-words">
                    {item.quantity ? `${item.name}: ${item.quantity}` : item.name}
                  </li>
                {/each}
              </ul>
            </div>
          {/if}
          {#if review.staying.length}
            <div>
              <h4 class="font-medium">Staying as is</h4>
              <ul class="list-disc pl-5">
                {#each review.staying as item}<li class="break-words">
                    {stayingText(item)}
                  </li>{/each}
              </ul>
            </div>
          {/if}
        {/if}
        {#if servingsLine !== null}
          <p data-testid="dinner-change-sous-chef">
            Sous Chef will still open this dinner for {servingsLine}. You can change that when you
            cook.
          </p>
        {/if}
      </section>

      <div role="status">
        {#if saving}Checking for newer changes and saving…{/if}
      </div>
      {#if failure}<p role="alert" class="font-semibold">{failure}</p>{/if}
      <div class="flex flex-wrap justify-end gap-2" data-testid="dinner-change-actions">
        <Button primary={false} disabled={saving} on:click={close}
          >{progress === 'none' ? 'Cancel' : 'Close'}</Button
        >
        {#if failure}
          <Button primary disabled={saving} on:click={() => save(lastOn, askAgain())}
            >Try again</Button
          >
        {:else}
          <button
            type="button"
            class="plain-btn"
            disabled={saving}
            on:click={() => save(new Set())}
          >
            {dinnerSaved ? 'Keep groceries as they are' : 'Change dinner only'}
          </button>
          {#if on.size}
            <Button primary disabled={saving} on:click={() => save(on)}>
              {dinnerSaved ? 'Update' : 'Change dinner and update'}
              {groceryCount(on.size)}
            </Button>
          {/if}
        {/if}
      </div>
    {:else if step === 'done'}
      <p bind:this={headingEl} tabindex="-1" role="status" class="outline-none">{doneText}</p>
      <div class="flex flex-wrap items-center justify-end gap-2">
        {#if doneListId}
          <a href="/my-kitchen/grocery/{doneListId}" class="plain-btn">See grocery list</a>
        {/if}
        <Button primary on:click={close}>Done</Button>
      </div>
    {/if}
  </div>
</Modal>

<RecipePickerModal
  open={pickerOpen}
  selectLabel="Choose"
  on:close={() => (pickerOpen = false)}
  on:select={(e) => {
    pickerOpen = false;
    void choose({ ...e.detail, own: true });
  }}
/>

<style>
  .card {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    padding: 0.75rem;
    border-radius: 0.75rem;
    border: 1px solid var(--color-input-border);
    background-color: var(--color-input-bg);
    color: var(--color-text-primary);
  }
  .plain-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: fit-content;
    min-height: 2.75rem;
    padding: 0.375rem 1rem;
    border-radius: 9999px;
    font-weight: 500;
    border: 1px solid var(--color-input-border);
    color: var(--color-text-primary);
  }
  .plain-btn:disabled {
    opacity: 0.5;
  }
  .row {
    display: flex;
    gap: 0.625rem;
    min-height: 2.75rem;
    padding: 0.625rem 0;
    cursor: pointer;
  }
</style>
