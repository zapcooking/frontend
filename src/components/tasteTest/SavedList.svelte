<script lang="ts">
  /**
   * The grocery list a recipe was just added to. It says "saved" only once a relay has the
   * list, and only then is the Cook+ offer shown, below it.
   */
  import { createEventDispatcher } from 'svelte';
  import { goto } from '$app/navigation';
  import { onScreen } from '$lib/actions/onScreen';
  import { setBottomDockClaim } from '$lib/stores/bottomDock';
  import { groceryStore } from '$lib/stores/groceryStore';
  import { closeOffer, offerClosed } from '$lib/tasteTest/state';
  import { LIST, OFFER } from '$lib/tasteTest/copy';
  import { savedState, showOffer } from '$lib/tasteTest/savedList';
  import GrocerySaveNotices from '../grocery/GrocerySaveNotices.svelte';
  import Button from '../Button.svelte';

  export let listId: string;
  /** Only for an account we know isn't a member. */
  export let mayOffer = false;
  /** For the page: the offer is on screen, so no other Cook+ card should be. */
  export let offering = false;

  const dispatch = createEventDispatcher<{ offerClosed: void }>();
  const { notices, saveStatus } = groceryStore;

  $: list = $groceryStore.lists.find((l) => l.id === listId);
  // `$saveStatus` changes when a save finishes, so what's unsaved is asked again then.
  const isUnsaved = (id: string, _status: unknown) => groceryStore.hasUnsavedEdit(id);
  $: status = savedState(!!list, isUnsaved(listId, $saveStatus), !!$notices[listId]?.why);

  $: offering = showOffer(status, mayOffer, $offerClosed);

  /** The round "+" and "back to top" buttons would cover the offer's, so they step aside. */
  const clearFloatingButtons = (isOnScreen: boolean) =>
    setBottomDockClaim('taste-test-offer', isOnScreen);

  function notNow() {
    closeOffer();
    dispatch('offerClosed');
  }
</script>

{#if list}
  <section
    class="flex flex-col gap-3"
    aria-labelledby="saved-list-title"
    data-testid="saved-list"
    data-status={status}
  >
    <div class="card">
      <h2 id="saved-list-title" tabindex="-1" class="text-lg font-semibold break-words">
        {list.title}
      </h2>
      <p role="status" class="text-sm">
        {#if status === 'saved'}{LIST.saved}{:else if status === 'saving'}{LIST.saving}{/if}
      </p>
      <GrocerySaveNotices {listId} />
      <ul class="text-sm list-disc pl-5" data-testid="saved-list-items">
        {#each list.items as item (item.id)}
          <li class="break-words">{[item.quantity, item.name].filter(Boolean).join(' ')}</li>
        {/each}
      </ul>
      <div>
        <Button variant="outline" on:click={() => goto(`/my-kitchen/grocery/${listId}`)}>
          {LIST.open}
        </Button>
      </div>
    </div>

    {#if offering}
      <section
        class="card"
        aria-label="Cook+"
        data-testid="cook-plus-offer"
        use:onScreen={clearFloatingButtons}
      >
        <p>{OFFER.text}</p>
        <div class="flex flex-wrap gap-2">
          <Button on:click={() => goto('/membership')}>{OFFER.see}</Button>
          <Button variant="outline" on:click={notNow}>{OFFER.notNow}</Button>
        </div>
      </section>
    {/if}
  </section>
{/if}

<style>
  .card {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    padding: 1rem;
    border-radius: 0.75rem;
    border: 1px solid var(--color-input-border);
    color: var(--color-text-primary);
  }
</style>
