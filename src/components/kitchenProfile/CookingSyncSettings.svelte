<script lang="ts">
  /**
   * "Use these on your other devices?" (My Kitchen → Preferences). Turning sync on
   * shows what goes each way first, and nothing is sent before the cook confirms.
   * docs/cooking-sync-contract.md. The wording is a draft until Seth approves it.
   */
  import { tick } from 'svelte';
  import { ndk, userPublickey } from '$lib/nostr';
  import { favoriteKey, fieldKey, type TurnOnChoices } from '$lib/cookingSync/device';
  import { SYNCED_FIELDS, type SyncedField } from '$lib/cookingSync/record';
  import { fetchCurrentRecipes, keeperFallbackTitle, loadKeeperList } from '$lib/keepers/find';
  import { formatKitchenProfileValue, KITCHEN_PROFILE_LABELS } from '$lib/kitchenProfile/profile';
  import type { SyncProblem, TurnOnStart } from '$lib/services/cookingSyncService';
  import {
    answerSync,
    confirmReplaceSync,
    confirmSync,
    cookingSync,
    prepareSync,
    replaceSynced,
    stopSync,
    syncNow
  } from '$lib/stores/cookingSync';
  import { savedKitchenProfile } from '$lib/stores/kitchenProfile';

  type Ready = Extract<TurnOnStart, { status: 'ready' }>;
  type Replacing = Extract<TurnOnStart, { status: 'replace' }>;

  const PROBLEMS: Record<SyncProblem, string> = {
    unreachable: 'Couldn’t reach enough relays. Everything is still on this device.',
    locked: 'Your signer didn’t unlock or approve it. Everything is still on this device.',
    unreadable: 'Your synced copy can’t be opened.',
    newer: 'A newer version of Zap Cooking saved your synced copy. Update or reload to change it.',
    clock: 'This device’s clock is ahead. Correct it, then try again. Your changes are kept here.',
    clockUnknown: 'Couldn’t check the time, so nothing was saved. Your changes are kept here.',
    recordAhead:
      'Your synced copy has a date in the future, so relays didn’t take the change. It’s kept here.',
    notSaved: 'No relay saved it. Your changes are kept on this device.',
    storage: 'Couldn’t save on this device. Check that site storage is allowed.',
    account: 'This account can’t sign here, so it can’t sync.',
    busy: 'Your synced copy kept changing. Try again in a moment.'
  };

  let ready: Ready | null = null;
  /** The synced copy makes no sense, and sync is off here: ask before replacing it. */
  let replacing: Replacing | null = null;
  /** The account that looked at `ready` or `replacing`. */
  let readyFor = '';
  let left: Record<string, boolean> = {};
  let use: Partial<Record<SyncedField, 'device' | 'synced'>> = {};
  let working = false;
  let problem: SyncProblem | null = null;
  let note: string | null = null;
  let stoppedAll = false;
  let asking: 'off' | 'replace' | null = null;
  let titles: Record<string, string> = {};
  let heading: HTMLElement;

  $: mode = $cookingSync.mode;
  $: result = $cookingSync.result;
  $: ask = result?.ask ?? [];
  $: shown = mode === 'on' ? result?.problem : undefined;
  // Questions are about the account that was asked.
  $: reset($userPublickey);
  function reset(_account: string) {
    [ready, replacing, readyFor, asking, problem, note] = [null, null, '', null, null, null];
    [left, use] = [{}, {}];
    stoppedAll = false;
  }

  const requested = new Set<string>();
  $: void loadTitles([
    ...(ready ? [...ready.plan.preview.addsHere, ...ready.plan.preview.addsThere] : [])
      .filter((key) => key.startsWith('favorites.'))
      .map((key) => key.slice('favorites.'.length)),
    ...(replacing ? Object.keys(replacing.items.favorites) : []),
    ...ask
  ]);
  async function loadTitles(addresses: string[]) {
    const missing = addresses.filter((a) => !requested.has(a));
    if (!missing.length) return;
    for (const a of missing) requested.add(a);
    const found = await loadKeeperList(
      missing.map((a) => ({ a, hash: '', on: '' })),
      { fetchCurrent: (list) => fetchCurrentRecipes($ndk, list) }
    );
    for (const { keeper, recipe } of found) if (recipe) titles[keeper.a] = recipe.title;
    titles = titles;
  }
  const title = (a: string, from: Record<string, string>) => from[a] ?? keeperFallbackTitle(a);

  const theirs = (start: Ready, field: SyncedField) => {
    const { read } = start.found;
    const item = read.status === 'ok' ? read.record.fields[field] : undefined;
    return item && !item.removed ? item.value : undefined;
  };
  const say = (field: SyncedField, value: number | true | undefined) =>
    `${KITCHEN_PROFILE_LABELS[field]}: ${formatKitchenProfileValue(field, value)}`;

  function label(start: Ready, key: string, from: Record<string, string>, here: boolean): string {
    const field = SYNCED_FIELDS.find((f) => fieldKey(f) === key);
    if (!field) return title(key.slice('favorites.'.length), from);
    return say(field, here ? $savedKitchenProfile[field] : theirs(start, field));
  }

  async function begin(message: string | null = null) {
    const account = $userPublickey;
    [working, problem, note, asking] = [true, null, null, null];
    const start = await prepareSync();
    working = false;
    if (account !== $userPublickey) return;
    [ready, replacing] = [null, null];
    if (start.status === 'stopped') {
      problem = start.problem;
      return;
    }
    [left, use] = [{}, {}];
    if (start.status === 'replace') replacing = start;
    else {
      for (const field of start.plan.preview.differ) use[field] = 'synced';
      ready = start;
    }
    [readyFor, note] = [account, message];
    await tick();
    heading?.focus();
  }

  async function confirm() {
    if (!ready) return;
    const account = $userPublickey;
    const choices: TurnOnChoices = {
      leaveOut: Object.keys(left).filter((key) => left[key]),
      use
    };
    working = true;
    const done = await confirmSync(readyFor, ready, choices);
    working = false;
    if (account !== $userPublickey) return;
    if (done.status === 'changed') return begin('Something changed since. Please look again.');
    [ready, note] = [null, null];
    if (done.status === 'stopped') problem = done.problem;
  }

  async function confirmReplacing() {
    if (!replacing) return;
    const account = $userPublickey;
    working = true;
    const done = await confirmReplaceSync(readyFor, replacing);
    working = false;
    if (account !== $userPublickey) return;
    if (done.status === 'changed') return begin('Something changed since. Please look again.');
    [replacing, note] = [null, null];
    if (done.status === 'stopped') problem = done.problem;
    else note = 'Automatic memory is off. You can turn it back on in What Cheffy remembers.';
  }

  function turnOff(where: 'device' | 'all') {
    asking = null;
    const ok = stopSync(where);
    if (!ok) note = PROBLEMS.storage;
    else if (where === 'device') {
      note = 'Sync is off on this device. Everything here stays, and so does your synced copy.';
    } else {
      stoppedAll = true;
      note =
        'Sync is off. Your other devices keep what they have, and stop syncing when they next open.';
    }
  }

  let keep: Record<string, boolean> = {};
  function answer() {
    if (!answerSync(ask.filter((a) => !keep[a])) && $cookingSync.mode === 'on') {
      note = PROBLEMS.storage;
    }
    keep = {};
  }

  async function replace() {
    asking = null;
    await replaceSynced();
  }
</script>

<section class="flex flex-col gap-3" aria-labelledby="sync-title" data-testid="cooking-sync">
  <h2
    id="sync-title"
    class="text-base font-semibold"
    style="color: var(--color-text-primary)"
    tabindex="-1"
    bind:this={heading}
  >
    Use these on your other devices?
  </h2>

  {#if ready}
    {@const start = ready}
    {@const { addsHere, addsThere, differ } = start.plan.preview}
    <div class="flex flex-col gap-3" data-testid="sync-preview">
      {#if note}<p class="text-sm" role="status">{note}</p>{/if}
      {#if start.plan.forgotten}
        <p class="text-sm" data-testid="sync-forgotten">
          You forgot everything on another device. Turning sync on clears this device first,
          including your dietary goal and swaps.
        </p>
      {/if}
      {#each differ as field (field)}
        <fieldset class="flex flex-col gap-1" data-testid="sync-differ-{field}">
          <legend class="text-sm font-medium">
            {KITCHEN_PROFILE_LABELS[field]} is different. Which one do you want?
          </legend>
          <label class="choice">
            <input type="radio" name="sync-{field}" value="synced" bind:group={use[field]} />
            Synced: {formatKitchenProfileValue(field, theirs(start, field))}
          </label>
          <label class="choice">
            <input type="radio" name="sync-{field}" value="device" bind:group={use[field]} />
            This device: {formatKitchenProfileValue(field, $savedKitchenProfile[field])}
          </label>
        </fieldset>
      {/each}
      {#each [{ keys: addsHere, here: false, name: 'Will be added to this device' }, { keys: addsThere, here: true, name: 'Will be added to your synced copy' }] as group (group.name)}
        {#if group.keys.length}
          <fieldset
            class="flex flex-col gap-1"
            data-testid={group.here ? 'sync-adds-there' : 'sync-adds-here'}
          >
            <legend class="text-sm font-medium">{group.name} ({group.keys.length})</legend>
            <div class="max-h-64 overflow-y-auto flex flex-col">
              {#each group.keys as key (key)}
                <label class="choice">
                  <input
                    type="checkbox"
                    checked={!left[key]}
                    on:change={(e) => (left[key] = !e.currentTarget.checked)}
                  />
                  <span class="min-w-0 break-words">{label(start, key, titles, group.here)}</span>
                </label>
              {/each}
            </div>
          </fieldset>
        {/if}
      {/each}
      {#if addsHere.length || addsThere.length}
        <p class="text-xs text-caption">
          Anything you untick is removed, both here and from your synced copy.
        </p>
      {:else if !differ.length}
        <p class="text-sm text-caption">Nothing to add yet. What you save from now on will sync.</p>
      {/if}
      <div class="flex flex-wrap gap-3">
        <button type="button" class="sync-action" disabled={working} on:click={confirm}>
          {working ? 'Turning on…' : 'Turn on sync'}
        </button>
        <button type="button" class="sync-action" disabled={working} on:click={() => reset('')}
          >Cancel</button
        >
      </div>
    </div>
  {:else if replacing}
    {@const { fields, favorites } = replacing.items}
    {@const mine = [
      ...SYNCED_FIELDS.filter((field) => fields[field]).map((field) =>
        say(field, fields[field]?.value)
      ),
      ...Object.keys(favorites).map((a) => title(a, titles))
    ]}
    <div class="flex flex-col gap-3" data-testid="sync-replace">
      {#if note}<p class="text-sm" role="status">{note}</p>{/if}
      <p class="text-sm">
        Your synced copy can’t be read. If another device already syncs, open Zap Cooking there and
        choose “Replace it” instead. It may have things this device doesn’t.
      </p>
      <p class="text-sm font-medium">No other device? Replace it with what’s on this one?</p>
      {#if mine.length}
        <p class="text-sm">Your new synced copy will have ({mine.length}):</p>
        <ul
          class="max-h-64 overflow-y-auto list-disc pl-5 text-sm"
          data-testid="sync-replace-items"
        >
          {#each mine as item}<li class="break-words">{item}</li>{/each}
        </ul>
      {:else}
        <p class="text-sm">
          This device has nothing to add, so your new synced copy will be empty.
        </p>
      {/if}
      <p class="text-sm">
        Anything that’s only in the old copy will be lost. Your other devices keep what they have
        and ask before syncing again.
      </p>
      <p class="text-sm">
        Your automatic memory setting can’t be read either, so it will be off. You can turn it back
        on afterwards.
      </p>
      <div class="flex flex-wrap gap-3">
        <button type="button" class="sync-action" disabled={working} on:click={confirmReplacing}>
          {working ? 'Replacing…' : 'Replace it'}
        </button>
        <button type="button" class="sync-action" disabled={working} on:click={() => reset('')}
          >Cancel</button
        >
      </div>
    </div>
  {:else if mode === 'on'}
    <p class="text-sm" role="status" data-testid="sync-status">
      {#if $cookingSync.busy}
        Checking…
      {:else if shown}
        {PROBLEMS[shown]}
      {:else if ask.length}
        Waiting for your answer below.
      {:else if result?.synced}
        On. Synced with your other devices.
      {:else}
        On.
      {/if}
    </p>
    {#if result?.leftOut.length && !$cookingSync.busy}
      <p class="text-sm" data-testid="sync-left-out">
        Your synced copy is full. {result.leftOut.length}
        {result.leftOut.length === 1 ? 'Keeper stays' : 'Keepers stay'} only on this device.
      </p>
    {/if}
    {#if ask.length}
      <fieldset class="flex flex-col gap-1" data-testid="sync-ask">
        <legend class="text-sm font-medium">
          This device hasn’t synced for a long time. These Keepers aren’t in your synced copy, so
          you may have removed them elsewhere. Tick the ones to keep.
        </legend>
        <div class="max-h-64 overflow-y-auto flex flex-col">
          {#each ask as a (a)}
            <label class="choice">
              <input
                type="checkbox"
                checked={!!keep[a]}
                on:change={(e) => (keep[a] = e.currentTarget.checked)}
              />
              <span class="min-w-0 break-words">{title(a, titles)}</span>
            </label>
          {/each}
        </div>
        <button type="button" class="sync-action" on:click={answer}>
          Keep the ticked ones, remove the rest
        </button>
      </fieldset>
    {/if}
    {#if asking === 'off'}
      <div role="group" aria-labelledby="sync-off-question" class="flex flex-col gap-2">
        <p id="sync-off-question" class="text-sm font-medium">Turn sync off where?</p>
        <p class="text-xs text-caption">
          On this device: it keeps what’s here, and your synced copy stays. On all your devices:
          each keeps what it has, and your synced copy is emptied.
        </p>
        <div class="flex flex-wrap gap-3">
          <button type="button" class="sync-action" on:click={() => turnOff('device')}
            >On this device</button
          >
          <button type="button" class="sync-action" on:click={() => turnOff('all')}
            >On all my devices</button
          >
          <button type="button" class="sync-action" on:click={() => (asking = null)}>Cancel</button>
        </div>
      </div>
    {:else if asking === 'replace'}
      <div role="group" aria-labelledby="sync-replace-question" class="flex flex-col gap-2">
        <p id="sync-replace-question" class="text-sm">
          Replace your synced copy with what’s on this device? Anything that’s only in the old copy
          will be lost. Your other devices keep what they have and ask before syncing again.
        </p>
        <div class="flex flex-wrap gap-3">
          <button type="button" class="sync-action" on:click={replace}>Yes, replace it</button>
          <button type="button" class="sync-action" on:click={() => (asking = null)}>Cancel</button>
        </div>
      </div>
    {:else}
      <div class="flex flex-wrap gap-3">
        {#if shown && !$cookingSync.busy}
          <button type="button" class="sync-action" on:click={() => syncNow({ tapped: true })}
            >Try again</button
          >
        {/if}
        {#if shown === 'unreadable' && !$cookingSync.busy}
          <button type="button" class="sync-action" on:click={() => (asking = 'replace')}
            >Replace it</button
          >
        {/if}
        <button type="button" class="sync-action" on:click={() => (asking = 'off')}
          >Turn off sync</button
        >
      </div>
    {/if}
  {:else}
    {#if mode === 'stopped' && !note}
      <p class="text-sm" data-testid="sync-stopped">
        {result?.full
          ? 'Sync stopped on all your devices, because the synced copy is full. Everything here is kept.'
          : 'Sync was turned off on all your devices. Everything here is kept.'}
      </p>
    {/if}
    <div class="text-sm text-caption flex flex-col gap-2">
      <p>
        Off. If you turn it on, these follow you to your other devices: household servings,
        weeknight time limit, pantry first, your Keepers, and whether automatic memory is on.
      </p>
      <p>Your dietary goal, swaps and chats don’t sync.</p>
      <p>
        They’re encrypted, so only you can read them. Relays can see that this account has cooking
        preferences, when they change, and roughly how big they are.
      </p>
    </div>
    <button type="button" class="sync-action" disabled={working} on:click={() => begin()}>
      {working ? 'Checking…' : problem ? 'Try again' : 'Set up sync'}
    </button>
  {/if}

  {#if problem && !ready && !replacing}<p class="text-sm" role="alert">{PROBLEMS[problem]}</p>{/if}
  {#if note && !ready && !replacing}<p class="text-sm text-caption" role="status">{note}</p>{/if}
  {#if stoppedAll && mode === 'stopped' && !$cookingSync.busy && !$cookingSync.idsWaiting}
    <p class="text-sm text-caption" data-testid="sync-emptied">
      We’ve asked relays to delete your synced copy. Some may keep an encrypted copy.
    </p>
  {/if}
  {#if $cookingSync.idsWaiting && !$cookingSync.busy}
    <div class="flex flex-col gap-2" data-testid="sync-ids-waiting">
      <p class="text-sm" role="status">
        Your other devices haven’t been told yet. We’ll try again when you’re back online or open
        Zap Cooking.
      </p>
      {#if mode !== 'on'}
        <button type="button" class="sync-action" on:click={() => syncNow({ tapped: true })}
          >Try again</button
        >
      {/if}
    </div>
  {/if}
</section>

<style>
  .choice {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    min-height: 2.75rem;
    font-size: 0.875rem;
    color: var(--color-text-primary);
    cursor: pointer;
  }
  .sync-action {
    width: fit-content;
    min-height: 2.75rem;
    padding: 0.375rem 1rem;
    border-radius: 9999px;
    font-size: 0.875rem;
    font-weight: 500;
    border: 1px solid var(--color-input-border);
    color: var(--color-text-primary);
  }
  .sync-action:disabled {
    opacity: 0.6;
  }
</style>
