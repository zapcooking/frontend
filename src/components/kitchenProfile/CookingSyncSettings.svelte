<script lang="ts">
  /**
   * "Use these on your other devices?" (My Kitchen → Preferences). Turning sync on
   * shows what goes each way first, and nothing is sent before the cook confirms.
   * docs/cooking-sync-contract.md. Seth approved the wording on December 28, 2026.
   */
  import { onMount, tick } from 'svelte';
  import CheckCircleIcon from 'phosphor-svelte/lib/CheckCircle';
  import CloudCheckIcon from 'phosphor-svelte/lib/CloudCheck';
  import DevicesIcon from 'phosphor-svelte/lib/Devices';
  import LockIcon from 'phosphor-svelte/lib/LockSimple';
  import ProhibitIcon from 'phosphor-svelte/lib/Prohibit';
  import WarningIcon from 'phosphor-svelte/lib/Warning';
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
  import './preferences.css';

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
  let startButton: HTMLButtonElement;
  let offButton: HTMLButtonElement;
  let replaceButton: HTMLButtonElement;
  let offQuestion: HTMLElement;
  let keepCopyButton: HTMLButtonElement;
  /** Setting it up failed: "Try again" stays above the explanation, also while it runs. */
  let tried = false;
  /** Lists shown in full, by name. */
  let whole: Record<string, boolean> = {};
  const SHORT = 5;

  // "Synced across your devices" only once everything here is in the copy. While it
  // checks again, the heading stays as it was.
  let worked = false;
  $: worked = !result
    ? false
    : $cookingSync.busy
      ? worked
      : result.synced &&
        !result.problem &&
        !result.ask.length &&
        !result.leftOut.length &&
        !$cookingSync.idsWaiting;
  $: headline =
    mode !== 'on' || ready || replacing
      ? 'Use these on your other devices?'
      : worked
        ? 'Synced across your devices'
        : 'Sync across your devices';

  // "Sync needs your attention." links here, and this part loads after the page.
  onMount(() => {
    if (location.hash !== '#cooking-sync') return;
    heading.scrollIntoView();
    heading.focus({ preventScroll: true });
  });

  /** What had the focus is gone, so it goes to what takes its place. */
  async function focusOn(target: () => HTMLElement | undefined) {
    await tick();
    target()?.focus();
  }

  async function showAll(name: string, e: MouseEvent & { currentTarget: HTMLElement }) {
    const list = e.currentTarget.previousElementSibling;
    whole[name] = true;
    await tick();
    const next = list?.children[SHORT];
    (next?.querySelector('input') ?? (next as HTMLElement | undefined))?.focus();
  }

  $: mode = $cookingSync.mode;
  $: result = $cookingSync.result;
  $: ask = result?.ask ?? [];
  $: shown = mode === 'on' ? result?.problem : undefined;
  // Questions are about the account that was asked.
  $: reset($userPublickey);
  function reset(_account: string) {
    [ready, replacing, readyFor, asking, problem, note] = [null, null, '', null, null, null];
    [left, use, whole] = [{}, {}, {}];
    [stoppedAll, tried] = [false, false];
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
      tried = true;
      return focusOn(() => startButton);
    }
    [left, use] = [{}, {}];
    if (start.status === 'replace') replacing = start;
    else {
      for (const field of start.plan.preview.differ) use[field] = 'synced';
      ready = start;
    }
    [readyFor, note, tried] = [account, message, false];
    await focusOn(() => heading);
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
    if (done.status === 'stopped') [problem, tried] = [done.problem, true];
    await focusOn(() => heading);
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
    if (done.status === 'stopped') [problem, tried] = [done.problem, true];
    else note = 'Automatic memory is off. You can turn it back on in What Cheffy remembers.';
    await focusOn(() => heading);
  }

  function cancelStart() {
    reset('');
    void focusOn(() => startButton);
  }

  function askAbout(what: 'off' | 'replace') {
    asking = what;
    void focusOn(() => (what === 'off' ? offQuestion : keepCopyButton));
  }
  function cancelAsking() {
    const back = asking === 'off' ? () => offButton : () => replaceButton;
    asking = null;
    void focusOn(back);
  }

  function turnOff(where: 'device' | 'all') {
    [asking, problem, note] = [null, null, null];
    void focusOn(() => heading);
    const ok = stopSync(where);
    if (!ok) problem = 'storage';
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
    problem = null;
    void focusOn(() => heading);
    if (!answerSync(ask.filter((a) => !keep[a])) && $cookingSync.mode === 'on') {
      problem = 'storage';
    }
    keep = {};
  }

  async function replace() {
    asking = null;
    void focusOn(() => heading);
    await replaceSynced();
  }
</script>

<section
  id="cooking-sync"
  class="flex flex-col gap-3 scroll-mt-24"
  aria-labelledby="sync-title"
  data-testid="cooking-sync"
>
  <h2
    id="sync-title"
    class="text-base font-semibold"
    style="color: var(--color-text-primary)"
    tabindex="-1"
    bind:this={heading}
  >
    {headline}
  </h2>

  {#if !ready && !replacing}
    {#if problem}
      <div class="pref-note warns">
        <WarningIcon size="1.25rem" aria-hidden="true" />
        <p role="alert">{PROBLEMS[problem]}</p>
      </div>
    {/if}
    {#if note}
      <div class="pref-note done">
        <CheckCircleIcon size="1.25rem" aria-hidden="true" />
        <p role="status">{note}</p>
      </div>
    {/if}
    {#if stoppedAll && mode === 'stopped' && !$cookingSync.busy && !$cookingSync.idsWaiting}
      <div class="pref-note done">
        <CheckCircleIcon size="1.25rem" aria-hidden="true" />
        <p data-testid="sync-emptied">
          We’ve asked relays to delete your synced copy. Some may keep an encrypted copy.
        </p>
      </div>
    {/if}
    {#if $cookingSync.idsWaiting && !$cookingSync.busy}
      <div class="flex flex-col gap-3" data-testid="sync-ids-waiting">
        <div class="pref-note warns">
          <WarningIcon size="1.25rem" aria-hidden="true" />
          <p role="status">
            Your other devices haven’t been told yet. We’ll try again when you’re back online or
            open Zap Cooking.
          </p>
        </div>
        {#if mode !== 'on'}
          <button type="button" class="pref-button" on:click={() => syncNow({ tapped: true })}
            >Try again</button
          >
        {/if}
      </div>
    {/if}
  {/if}

  {#if ready}
    {@const start = ready}
    {@const { addsHere, addsThere, differ } = start.plan.preview}
    <div class="flex flex-col gap-4" data-testid="sync-preview">
      {#if note}
        <div class="pref-note warns">
          <WarningIcon size="1.25rem" aria-hidden="true" />
          <p role="status">{note}</p>
        </div>
      {/if}
      {#each differ as field (field)}
        <fieldset data-testid="sync-differ-{field}">
          <legend>
            {KITCHEN_PROFILE_LABELS[field]} is different. Which one do you want?
          </legend>
          <div class="rows">
            <label class="choice">
              <input type="radio" name="sync-{field}" value="synced" bind:group={use[field]} />
              Synced: {formatKitchenProfileValue(field, theirs(start, field))}
            </label>
            <label class="choice">
              <input type="radio" name="sync-{field}" value="device" bind:group={use[field]} />
              This device: {formatKitchenProfileValue(field, $savedKitchenProfile[field])}
            </label>
          </div>
        </fieldset>
      {/each}
      {#each [{ keys: addsHere, here: false, name: 'Will be added to this device' }, { keys: addsThere, here: true, name: 'Will be added to your synced copy' }] as group (group.name)}
        {#if group.keys.length}
          <fieldset data-testid={group.here ? 'sync-adds-there' : 'sync-adds-here'}>
            <legend>{group.name} ({group.keys.length})</legend>
            <div class="rows">
              {#each whole[group.name] ? group.keys : group.keys.slice(0, SHORT) as key (key)}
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
            {#if group.keys.length > SHORT && !whole[group.name]}
              <button
                type="button"
                class="pref-button plain"
                on:click={(e) => showAll(group.name, e)}>Show all {group.keys.length}</button
              >
            {/if}
          </fieldset>
        {/if}
      {/each}
      {#if !addsHere.length && !addsThere.length && !differ.length}
        <p class="text-sm text-caption">Nothing to add yet. What you save from now on will sync.</p>
      {/if}
      <!-- After a forget elsewhere, turning it on deletes what's here. -->
      <div class={start.plan.forgotten ? 'pref-danger' : 'flex flex-col gap-4'}>
        {#if start.plan.forgotten}
          <p data-testid="sync-forgotten">
            You forgot everything on another device. Turning sync on clears this device first,
            including your dietary goal and swaps.
          </p>
        {/if}
        {#if addsHere.length || addsThere.length}
          <div class="pref-note" class:warns={!start.plan.forgotten} data-testid="sync-untick">
            {#if !start.plan.forgotten}<WarningIcon size="1.25rem" aria-hidden="true" />{/if}
            <p>Anything you untick is removed, both here and from your synced copy.</p>
          </div>
        {/if}
        <div class="flex flex-wrap gap-3">
          <button
            type="button"
            class="pref-button {start.plan.forgotten ? 'deletes' : 'main'}"
            disabled={working}
            on:click={confirm}
          >
            {working ? 'Turning on…' : 'Turn on sync'}
          </button>
          <button
            type="button"
            class="pref-button {start.plan.forgotten ? 'cancel' : 'plain'}"
            disabled={working}
            on:click={cancelStart}>Cancel</button
          >
        </div>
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
      {#if note}
        <div class="pref-note warns">
          <WarningIcon size="1.25rem" aria-hidden="true" />
          <p role="status">{note}</p>
        </div>
      {/if}
      <div class="pref-danger">
        <p>
          Your synced copy can’t be read. If another device already syncs, open Zap Cooking there
          and choose “Replace it” instead. It may have things this device doesn’t.
        </p>
        <p>No other device? Replace it with what’s on this one?</p>
        {#if mine.length}
          <p>Your new synced copy will have ({mine.length}):</p>
          <ul class="list-disc pl-5" data-testid="sync-replace-items">
            {#each whole.replace ? mine : mine.slice(0, SHORT) as item}
              <li class="break-words" tabindex="-1">{item}</li>
            {/each}
          </ul>
          {#if mine.length > SHORT && !whole.replace}
            <button type="button" class="pref-button plain" on:click={(e) => showAll('replace', e)}
              >Show all {mine.length}</button
            >
          {/if}
        {:else}
          <p>This device has nothing to add, so your new synced copy will be empty.</p>
        {/if}
        <p>
          <strong>Anything that’s only in the old copy will be lost.</strong> Your other devices keep
          what they have and ask before syncing again.
        </p>
        <p>
          Your automatic memory setting can’t be read either, so it will be off. You can turn it
          back on afterwards.
        </p>
        <div class="flex flex-wrap gap-3">
          <button
            type="button"
            class="pref-button deletes"
            disabled={working}
            on:click={confirmReplacing}
          >
            {working ? 'Replacing…' : 'Replace it'}
          </button>
          <button type="button" class="pref-button cancel" disabled={working} on:click={cancelStart}
            >Cancel</button
          >
        </div>
      </div>
    </div>
  {:else if mode === 'on'}
    {@const wrong = shown && !$cookingSync.busy}
    <div class="pref-note" class:warning={wrong} class:warns={wrong && asking !== 'replace'}>
      {#if wrong}
        <WarningIcon size="1.25rem" aria-hidden="true" />
      {:else if worked && !$cookingSync.busy}
        <span class="contents done"><CloudCheckIcon size="1.25rem" aria-hidden="true" /></span>
      {/if}
      <p role="status" data-testid="sync-status">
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
    </div>
    {#if result?.leftOut.length && !$cookingSync.busy}
      <div class="pref-note warns">
        <WarningIcon size="1.25rem" aria-hidden="true" />
        <p data-testid="sync-left-out">
          Your synced copy is full. {result.leftOut.length}
          {result.leftOut.length === 1 ? 'Keeper stays' : 'Keepers stay'} only on this device.
        </p>
      </div>
    {/if}
    {#if ask.length}
      <!-- Never shortened: what isn't ticked is deleted, so all of it has to be seen. -->
      <div class="pref-danger" data-testid="sync-ask">
        <fieldset>
          <legend>
            This device hasn’t synced for a long time. These Keepers aren’t in your synced copy, so
            you may have removed them elsewhere. Tick the ones to keep.
          </legend>
          <div class="rows">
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
        </fieldset>
        <button type="button" class="pref-button deletes" on:click={answer}>
          Keep the ticked ones, remove the rest
        </button>
      </div>
    {/if}
    {#if asking === 'off'}
      <div role="group" aria-labelledby="sync-off-question" class="flex flex-col gap-3">
        <p
          id="sync-off-question"
          class="text-sm font-medium"
          style="color: var(--color-text-primary)"
          tabindex="-1"
          bind:this={offQuestion}
        >
          Turn sync off where?
        </p>
        <div class="rows">
          <button type="button" class="answer" on:click={() => turnOff('device')}>
            <strong>On this device</strong>
            <span class="text-caption">It keeps what’s here, and your synced copy stays.</span>
          </button>
          <button type="button" class="answer" on:click={() => turnOff('all')}>
            <strong>On all my devices</strong>
            <span class="text-caption"
              >Each keeps what it has, and your synced copy is emptied.</span
            >
          </button>
        </div>
        <button type="button" class="pref-button plain" on:click={cancelAsking}>Cancel</button>
      </div>
    {:else if asking === 'replace'}
      <div role="group" aria-labelledby="sync-replace-question" class="pref-danger">
        <p id="sync-replace-question">
          Replace your synced copy with what’s on this device?
          <strong>Anything that’s only in the old copy will be lost.</strong> Your other devices keep
          what they have and ask before syncing again.
        </p>
        <div class="flex flex-wrap gap-3">
          <button type="button" class="pref-button deletes" on:click={replace}
            >Yes, replace it</button
          >
          <button
            type="button"
            class="pref-button cancel"
            aria-describedby="sync-replace-question"
            bind:this={keepCopyButton}
            on:click={cancelAsking}>Cancel</button
          >
        </div>
      </div>
    {:else}
      <div class="flex flex-wrap gap-3">
        {#if wrong}
          <button type="button" class="pref-button" on:click={() => syncNow({ tapped: true })}
            >Try again</button
          >
        {/if}
        {#if wrong && shown === 'unreadable'}
          <button
            type="button"
            class="pref-button"
            bind:this={replaceButton}
            on:click={() => askAbout('replace')}>Replace it</button
          >
        {/if}
        <button
          type="button"
          class="pref-button plain"
          bind:this={offButton}
          on:click={() => askAbout('off')}>Turn off sync</button
        >
      </div>
    {/if}
  {:else}
    {#if mode === 'stopped' && !note}
      <div class="pref-note" class:warns={result?.full} class:done={!result?.full}>
        <svelte:component
          this={result?.full ? WarningIcon : CheckCircleIcon}
          size="1.25rem"
          aria-hidden="true"
        />
        <p data-testid="sync-stopped">
          {result?.full
            ? 'Sync stopped on all your devices, because the synced copy is full. Everything here is kept.'
            : 'Sync was turned off on all your devices. Everything here is kept.'}
        </p>
      </div>
    {/if}
    {#if tried}
      <button
        type="button"
        class="pref-button"
        disabled={working}
        bind:this={startButton}
        on:click={() => begin()}>{working ? 'Checking…' : 'Try again'}</button
      >
    {/if}
    <div class="text-caption flex flex-col gap-2">
      <div class="pref-note quiet">
        <DevicesIcon size="1.25rem" aria-hidden="true" />
        <p>
          Off. If you turn it on, these follow you to your other devices: household servings,
          weeknight time limit, pantry first, your Keepers, and whether automatic memory is on.
        </p>
      </div>
      <div class="pref-note quiet">
        <ProhibitIcon size="1.25rem" aria-hidden="true" />
        <p>Your dietary goal, swaps and chats don’t sync.</p>
      </div>
      <div class="pref-note quiet">
        <LockIcon size="1.25rem" aria-hidden="true" />
        <p>
          They’re encrypted, so only you can read them. Relays can see that this account has cooking
          preferences, when they change, and roughly how big they are.
        </p>
      </div>
    </div>
    {#if !tried}
      <button
        type="button"
        class="pref-button"
        disabled={working}
        bind:this={startButton}
        on:click={() => begin()}>{working ? 'Checking…' : 'Set up sync'}</button
      >
    {/if}
  {/if}
</section>

<style>
  legend {
    margin-bottom: 0.5rem;
    font-size: 0.875rem;
    font-weight: 500;
    color: var(--color-text-primary);
  }
  .rows {
    border: 1px solid var(--color-input-border);
    border-radius: 0.75rem;
  }
  .rows > :global(* + *) {
    border-top: 1px solid var(--color-input-border);
  }
  .choice {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    min-height: 2.75rem;
    padding: 0.5rem 0.875rem;
    font-size: 0.875rem;
    color: var(--color-text-primary);
    cursor: pointer;
  }
  .answer {
    display: flex;
    flex-direction: column;
    width: 100%;
    padding: 0.75rem 0.875rem;
    font-size: 0.875rem;
    text-align: left;
    color: var(--color-text-primary);
  }
  .answer strong {
    font-weight: 600;
  }
  .answer:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: -2px;
    border-radius: 0.75rem;
  }
  /* Focused by the page, not by the keyboard. */
  h2:focus,
  p:focus,
  li:focus {
    outline: none;
  }
</style>
