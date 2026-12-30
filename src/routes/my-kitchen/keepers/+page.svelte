<script lang="ts">
  /** My Kitchen → Keepers: the recipes this account marked "Make again" on this device. */
  import { onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import { nip19 } from 'nostr-tools';
  import { ndk, userPublickey } from '$lib/nostr';
  import { parseCoordinate } from '$lib/coordinate';
  import {
    fetchCurrentRecipes,
    keeperFallbackTitle,
    loadKeeperList,
    type FoundRecipe
  } from '$lib/keepers/find';
  import { cookingSyncOn, cookingSyncProblem } from '$lib/cookingSync/flag';
  import { minutesText } from '$lib/keepers/time';
  import type { Keeper } from '$lib/keepers/keepers';
  import { keepers, keepersFlag, removeAllKeepers, removeKeeper } from '$lib/stores/keepers';

  /** By address: the recipe, null when it couldn't be loaded, absent while loading. */
  let loaded: Record<string, FoundRecipe | null> = {};
  const requested = new Set<string>();
  let confirmingAll = false;
  let status: string | null = null;

  onMount(() => {
    if (!$userPublickey) {
      goto('/login?redirect=' + encodeURIComponent('/my-kitchen/keepers'));
    }
  });

  $: if ($keepersFlag) void loadMissing($keepers);
  $: if ($keepers.length === 0) confirmingAll = false;
  // The question is about the account that asked it.
  $: closeConfirm($userPublickey);
  function closeConfirm(_account: string) {
    confirmingAll = false;
  }

  async function loadMissing(list: Keeper[]) {
    const missing = list.filter((k) => !requested.has(k.a));
    if (!missing.length) return;
    for (const k of missing) requested.add(k.a);
    const items = await loadKeeperList(missing, {
      fetchCurrent: (addresses) => fetchCurrentRecipes($ndk, addresses)
    });
    loaded = { ...loaded, ...Object.fromEntries(items.map((i) => [i.keeper.a, i.recipe])) };
  }

  function href(a: string): string {
    const c = parseCoordinate(a);
    return c
      ? `/recipe/${nip19.naddrEncode({ kind: c.kind, pubkey: c.pubkey, identifier: c.identifier })}`
      : '/recipes';
  }

  function savedOn(day: string): string {
    const [y, m, d] = day.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric'
    });
  }

  function remove(a: string, title: string) {
    status = removeKeeper(a) ? `Removed ${title}.` : 'Couldn’t update this device.';
  }

  function removeAll() {
    confirmingAll = false;
    status = removeAllKeepers() ? 'Removed all Keepers.' : 'Couldn’t update this device.';
  }
</script>

<svelte:head>
  <title>Keepers - zap.cooking</title>
</svelte:head>

<div class="flex flex-col gap-5" data-testid="keepers-page">
  <div>
    <h1 class="text-2xl font-bold" style="color: var(--color-text-primary)">Keepers</h1>
    {#if $cookingSyncProblem}
      <p class="text-sm" data-testid="keepers-sync-problem">
        <a
          class="font-medium underline"
          style="color: var(--color-primary)"
          href="/my-kitchen/preferences#cooking-sync">Sync needs your attention.</a
        >
      </p>
    {/if}
    <p class="text-sm text-caption">
      {$cookingSyncOn
        ? 'Synced with your other devices, encrypted.'
        : 'Saved in this browser for this account.'} Separate from your bookmarks. If the author edits
      or deletes a recipe, your Keeper changes too.
    </p>
  </div>

  {#if !$keepersFlag}
    <p class="text-sm text-caption">Keepers aren’t available yet.</p>
  {:else if $userPublickey}
    {#if $keepers.length === 0}
      <p class="text-sm" data-testid="keepers-empty">You haven’t saved any Keepers yet.</p>
    {:else}
      <ul class="flex flex-col gap-2">
        {#each [...$keepers].reverse() as keeper (keeper.a)}
          {@const recipe = loaded[keeper.a]}
          {@const title = recipe?.title ?? keeperFallbackTitle(keeper.a)}
          <li class="keeper-row" data-testid="keeper-row">
            <div class="flex flex-col gap-1 min-w-0">
              <a class="font-semibold underline break-words" href={href(keeper.a)}>{title}</a>
              <span class="text-sm text-caption">
                {#if recipe === undefined}
                  Loading…
                {:else if recipe === null}
                  Couldn’t load this recipe right now
                {:else if recipe.minutes === null}
                  Total time not stated
                {:else}
                  {minutesText(recipe.minutes)}
                {/if}
                · Saved {savedOn(keeper.on)}
              </span>
            </div>
            <button
              type="button"
              class="keeper-action"
              aria-label={`Remove ${title}`}
              on:click={() => remove(keeper.a, title)}>Remove</button
            >
          </li>
        {/each}
      </ul>
      {#if confirmingAll}
        <div class="flex flex-wrap items-center gap-3" role="group" aria-label="Remove all Keepers">
          <span class="text-sm" style="color: var(--color-text-primary)">
            Remove all {$keepers.length}? This can’t be undone.
          </span>
          <button type="button" class="keeper-action" on:click={removeAll}>Yes, remove all</button>
          <button type="button" class="keeper-action" on:click={() => (confirmingAll = false)}
            >Cancel</button
          >
        </div>
      {:else}
        <button type="button" class="keeper-action" on:click={() => (confirmingAll = true)}
          >Remove all</button
        >
      {/if}
    {/if}
    {#if status}<p class="text-sm text-caption" role="status">{status}</p>{/if}
  {/if}
</div>

<style>
  .keeper-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.75rem 1rem;
    border-radius: 0.75rem;
    border: 1px solid var(--color-input-border);
    background-color: var(--color-input-bg);
    color: var(--color-text-primary);
  }
  .keeper-action {
    flex-shrink: 0;
    width: fit-content;
    min-height: 2.75rem;
    padding: 0.375rem 1rem;
    border-radius: 9999px;
    font-size: 0.875rem;
    font-weight: 500;
    border: 1px solid var(--color-input-border);
    color: var(--color-text-primary);
  }
</style>
