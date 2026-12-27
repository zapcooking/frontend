<script lang="ts">
  /**
   * Look someone up, add them, and read the picked and blocked lists.
   *
   * Never load a name or picture for someone who is blocked, and never before the
   * blocked list has been read. Add needs that list too: on the relay it lifts a block.
   */
  import { onDestroy, onMount } from 'svelte';
  import {
    MAX_NOTE,
    addToFresh,
    askBlocked,
    askInFresh,
    askPicked,
    askProfiles,
    readPerson,
    type ListedPerson,
    type PersonProblem,
    type PersonProfile,
    type SignRequest
  } from '$lib/freshAdmin';
  import PeopleList from './PeopleList.svelte';
  import PersonRow from './PersonRow.svelte';
  import { sourceText } from './words';

  export let sign: SignRequest;

  const NO_ANSWER = 'Couldn’t reach the relay, or this account isn’t allowed.';
  const PROBLEMS: Record<PersonProblem, string> = {
    post: 'That’s a post. Paste the cook’s npub or a link to their profile.',
    unknown: 'That isn’t an npub, a profile link or a hex key we can read.'
  };

  let picked: ListedPerson[] | null = null;
  let blocked: ListedPerson[] | null = null;
  let loading = true;
  let profiles: ReadonlyMap<string, PersonProfile> = new Map();

  let pasted = '';
  let problem = '';
  let person: string | null = null;
  type InFresh = boolean | 'checking' | 'no-answer';
  let inFresh: InFresh = 'checking';
  let note = '';
  let adding = false;
  let addProblem = '';
  let added = '';
  /** Set when an add may or may not have been saved, until they are looked up again. */
  let mustCheck = false;

  let gone = false;
  onDestroy(() => (gone = true));
  onMount(() => void loadLists());

  $: blockedKeys = new Set((blocked ?? []).map((p) => p.pubkey));
  $: pickedEntry = picked?.find((p) => p.pubkey === person);
  $: blockedEntry = blocked?.find((p) => p.pubkey === person);
  $: canAdd =
    !!picked &&
    !!blocked &&
    !blockedEntry &&
    !pickedEntry &&
    typeof inFresh === 'boolean' &&
    !mustCheck;
  $: visible = new Map([...profiles].filter(([pubkey]) => !blockedKeys.has(pubkey)));

  let reading: Promise<void> | null = null;
  /** Asking again while the lists are being read waits for that same read. */
  const loadLists = () => (reading ??= readLists().finally(() => (reading = null)));

  async function readLists() {
    loading = true;
    // One at a time: some signers drop a second request while the first is open.
    try {
      blocked = await askBlocked(sign);
      picked = await askPicked(sign);
    } catch {
      // Half an answer isn't shown as a whole one.
      blocked = null;
      picked = null;
    }
    loading = false;
    if (picked) void loadProfiles([...picked.map((p) => p.pubkey), ...(person ? [person] : [])]);
  }

  async function loadProfiles(pubkeys: string[]) {
    if (gone || !blocked) return;
    const ask = pubkeys.filter((pubkey) => !blockedKeysNow().has(pubkey) && !profiles.has(pubkey));
    if (!ask.length) return;
    const found = await askProfiles([...new Set(ask)]);
    profiles = new Map([...profiles, ...found]);
  }
  // `blockedKeys` updates a tick later than `blocked`.
  const blockedKeysNow = () => new Set((blocked ?? []).map((p) => p.pubkey));

  async function check(pubkey: string) {
    inFresh = 'checking';
    let answer: InFresh;
    try {
      answer = await askInFresh(pubkey);
    } catch {
      answer = 'no-answer';
    }
    // Someone else may have been looked up in the meantime.
    if (person === pubkey) inFresh = answer;
  }

  async function lookUp() {
    if (adding) return;
    const target = readPerson(pasted);
    problem = '';
    added = '';
    addProblem = '';
    note = '';
    if ('problem' in target) {
      person = null;
      problem = PROBLEMS[target.problem];
      return;
    }
    person = target.pubkey;
    void check(target.pubkey);
    if (mustCheck || !picked) {
      // After an unclear add the picked list may have changed. Add stays off until it's read again.
      await loadLists();
      if (picked) mustCheck = false;
    } else {
      void loadProfiles([target.pubkey]);
    }
  }

  async function add() {
    if (!person || !canAdd || adding || !note.trim()) return;
    const pubkey = person;
    adding = true;
    addProblem = '';
    const result = await addToFresh(sign, pubkey, note);
    if (result.outcome === 'added') {
      added = result.wasIn
        ? 'Added as a picked cook. They were in Fresh already.'
        : 'Added. Their posts from the last 30 days can take a while to show up.';
      note = '';
      inFresh = true;
      try {
        picked = await askPicked(sign);
      } catch {
        picked = null;
        blocked = null;
      }
    } else if (result.outcome === 'blocked') {
      blocked = result.blocked;
      addProblem = 'Not added: this person was blocked since you opened this page.';
    } else if (result.outcome === 'not-sent') {
      addProblem = `${NO_ANSWER} Nothing was changed.`;
    } else {
      mustCheck = true;
      addProblem = `${NO_ANSWER} It may not have been saved. Look them up again before trying again.`;
    }
    adding = false;
  }
</script>

<form class="mb-4" on:submit|preventDefault={lookUp}>
  <label for="fresh-person" class="mb-1 block text-sm">Look up a person</label>
  <div class="flex flex-wrap gap-2">
    <input
      id="fresh-person"
      class="input min-w-0 flex-1"
      type="text"
      bind:value={pasted}
      placeholder="npub, profile link or hex key"
      autocomplete="off"
      autocapitalize="off"
      spellcheck="false"
    />
    <button class="pill" type="submit" disabled={!pasted.trim() || adding}>Look up</button>
  </div>
  {#if problem}<p class="mt-2 text-sm text-danger" role="alert">{problem}</p>{/if}
</form>

{#if person}
  <section class="mb-6 rounded-xl border p-4" style="border-color: var(--color-input-border)">
    <PersonRow pubkey={person} profile={visible.get(person)} />

    <div class="mt-3" role="status">
      {#if blockedEntry}
        <strong>Blocked</strong>
        {#each blockedEntry.sources as source}
          <p class="break-words text-sm">{sourceText(source)}</p>
        {/each}
      {:else if inFresh === 'checking'}
        <p>Checking…</p>
      {:else if inFresh === 'no-answer'}
        <p class="text-danger">{NO_ANSWER} We don’t know if they’re in Fresh.</p>
      {:else}
        <strong>{inFresh ? 'In Fresh' : 'Not in Fresh'}</strong>
      {/if}
      {#if pickedEntry}
        <p class="mt-2">Picked cook</p>
        {#each pickedEntry.sources as source}
          <p class="break-words text-sm">{sourceText(source)}</p>
        {/each}
      {:else if picked && !blockedEntry && inFresh === true}
        <p class="text-sm text-caption">
          Not a picked cook, so they’re in for another reason. This page can’t show which one yet.
        </p>
      {/if}
      {#if added}<p class="mt-2" style="color: var(--color-success)">{added}</p>{/if}
    </div>

    {#if blockedEntry}
      <p class="mt-3 text-sm">
        You can’t add someone who is blocked, because adding would also lift the block.
      </p>
    {:else if !pickedEntry && !added}
      <form class="mt-4" on:submit|preventDefault={add}>
        <label for="fresh-note" class="mb-1 block text-sm">Why are you adding them?</label>
        <div class="flex flex-wrap gap-2">
          <input
            id="fresh-note"
            class="input min-w-0 flex-1"
            type="text"
            maxlength={MAX_NOTE}
            autocomplete="off"
            bind:value={note}
          />
          <button class="pill" type="submit" disabled={!canAdd || adding || !note.trim()}>
            {adding ? 'Adding…' : 'Add to Fresh'}
          </button>
        </div>
        <p class="mt-2 text-sm text-caption">
          Adding can’t be undone on this page yet.
          {#if !loading && !picked}
            Add is off until the lists below have loaded.
          {/if}
        </p>
      </form>
    {/if}
    {#if addProblem}<p class="mt-2 text-sm text-danger" role="alert">{addProblem}</p>{/if}
  </section>
{/if}

{#if loading}
  <p role="status">Loading the lists…</p>
{:else if picked && blocked}
  <PeopleList
    id="fresh-picked"
    title="Picked cooks"
    people={picked}
    profiles={visible}
    blocked={blockedKeys}
  />
  <PeopleList id="fresh-blocked" title="Blocked" people={blocked} />
{:else}
  <p class="text-danger" role="alert">{NO_ANSWER} The lists couldn’t be loaded.</p>
  <button class="pill mt-2" type="button" on:click={loadLists}>Try again</button>
{/if}

<style>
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
