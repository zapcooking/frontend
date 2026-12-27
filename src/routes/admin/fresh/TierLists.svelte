<script lang="ts">
  /**
   * Everyone in Fresh by tier, and everyone blocked, with every reason. The relay answers this
   * for its admins only. T1 shows who is a member, so nothing here is kept, logged or sent on.
   */
  import { onDestroy, onMount } from 'svelte';
  import {
    TIER_LISTS,
    askTier,
    type SignRequest,
    type TierList,
    type TierPage,
    type TierPerson
  } from '$lib/freshAdmin';
  import PersonRow from './PersonRow.svelte';
  import { TIER_NAMES, reasonText } from './words';

  export let sign: SignRequest;

  let totals: TierPage['totals'] | null = null;
  let open: TierList | null = null;
  let people: TierPerson[] = [];
  let found = 0;
  let search = '';
  let searched = '';
  let loading = false;
  let failed = false;
  let retry = () => {};

  // Only the newest request may change what's on screen.
  let turn = 0;
  onDestroy(() => (turn = -1));

  async function ask(work: () => Promise<TierPage>, use: (page: TierPage) => void) {
    const mine = ++turn;
    loading = true;
    failed = false;
    retry = () => void ask(work, use);
    try {
      const page = await work();
      if (mine !== turn) return;
      totals = page.totals;
      use(page);
    } catch {
      if (mine !== turn) return;
      failed = true;
    }
    loading = false;
  }

  const loadTotals = () =>
    ask(
      () => askTier(sign, 'blocked', { limit: 1 }),
      () => {}
    );
  onMount(loadTotals);

  function show(list: TierList, words = '') {
    open = list;
    search = searched = words;
    people = [];
    found = 0;
    return ask(
      () => askTier(sign, list, { search: words }),
      (page) => ({ people, found } = page)
    );
  }

  function more() {
    const [list, words, offset] = [open, searched, people.length];
    if (!list) return;
    return ask(
      () => askTier(sign, list, { search: words, offset }),
      (page) => {
        // The list can shift between two pages.
        const have = new Set(people.map((p) => p.pubkey));
        const next = page.people.filter((p) => !have.has(p.pubkey));
        people = [...people, ...next];
        found = next.length ? page.found : people.length;
      }
    );
  }

  /** After a change on the page. */
  export const refresh = () => (open ? show(open, searched) : loadTotals());
</script>

<section aria-labelledby="fresh-tiers">
  <h2 id="fresh-tiers" class="mb-3 text-lg font-semibold">Everyone in Fresh</h2>

  <div class="mb-2 grid gap-2 sm:grid-cols-2">
    {#each TIER_LISTS as list}
      {@const { name, tier } = TIER_NAMES[list]}
      <button
        type="button"
        class="total"
        aria-pressed={open === list}
        disabled={!totals}
        on:click={() => show(list)}
      >
        <span
          >{name}{#if tier}<span class="text-caption">{` (${tier})`}</span>{/if}</span
        >
        <strong>{totals ? totals[list] : '–'}</strong>
      </button>
    {/each}
  </div>
  <p class="mb-4 text-sm text-caption">
    A picked cook who is also a member, or who has posted from Zap Cooking, is listed under T1.
  </p>

  {#if open}
    <form class="mb-3" on:submit|preventDefault={() => open && show(open, search.trim())}>
      <label class="mb-1 block text-sm" for="fresh-tier-search">
        Search this list by {open === 'blocked' ? 'npub' : 'name or npub'}
      </label>
      <div class="flex flex-wrap gap-2">
        <input
          id="fresh-tier-search"
          class="input min-w-0 flex-1"
          type="search"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          bind:value={search}
        />
        <button class="pill" type="submit" disabled={loading}>Search</button>
      </div>
    </form>

    <ul class="flex flex-col gap-3">
      {#each people as person (person.pubkey)}
        <li class="rounded-xl border p-3" style="border-color: var(--color-input-border)">
          <PersonRow
            pubkey={person.pubkey}
            profile={person.list === 'blocked'
              ? undefined
              : { name: person.name ?? '', picture: person.picture ?? null }}
          />
          {#each person.reasons as reason}
            <p class="mt-1 break-words text-sm text-caption">{reasonText(reason)}</p>
          {/each}
        </li>
      {/each}
    </ul>
  {/if}

  <div role="status" class="mt-3">
    {#if loading}
      <p>Loading…</p>
    {:else if open && !failed && people.length === 0}
      <p class="text-sm text-caption">{searched ? 'No match.' : 'Nobody.'}</p>
    {/if}
  </div>
  {#if failed}
    <p class="text-danger" role="alert">
      Couldn’t reach the relay, or this account isn’t allowed.
      {totals ? 'The list couldn’t be loaded.' : 'The lists by tier aren’t available right now.'}
    </p>
    <button class="pill mt-2" type="button" on:click={() => retry()}>Load again</button>
  {:else if !loading && people.length < found}
    <button class="pill" type="button" on:click={more}>
      Show more ({found - people.length} left)
    </button>
  {/if}
</section>

<style>
  .total {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    min-height: 2.75rem;
    padding: 0.5rem 1rem;
    border: 1px solid var(--color-input-border);
    border-radius: 0.75rem;
    text-align: left;
    font-size: 0.875rem;
  }
  .total[aria-pressed='true'] {
    border-color: var(--color-primary);
  }
  .pill {
    min-height: 2.75rem;
    padding: 0.375rem 1rem;
    border: 1px solid var(--color-input-border);
    border-radius: 9999px;
    font-size: 0.875rem;
  }
  .pill:disabled {
    opacity: 0.5;
  }
</style>
