<script lang="ts">
  /** The picked or the blocked list: search by name or npub, 25 people at a time. */
  import { nip19 } from 'nostr-tools';
  import type { ListedPerson, PersonProfile } from '$lib/freshAdmin';
  import PersonRow from './PersonRow.svelte';
  import { sourceText } from './words';

  export let title: string;
  export let id: string;
  export let people: ListedPerson[];
  export let profiles: ReadonlyMap<string, PersonProfile> = new Map();
  /** Said on a picked cook who is blocked too. */
  export let blocked: ReadonlySet<string> = new Set();

  const PAGE = 25;
  let search = '';
  let shown = PAGE;

  $: words = search.trim().toLowerCase();
  $: found = people.filter(
    ({ pubkey }) =>
      !words ||
      nip19.npubEncode(pubkey).includes(words) ||
      pubkey.includes(words) ||
      !!profiles.get(pubkey)?.name.toLowerCase().includes(words)
  );
  $: (words, (shown = PAGE));
</script>

<details>
  <summary class="cursor-pointer py-2 text-lg font-semibold">{title} ({people.length})</summary>
  {#if people.length === 0}
    <p class="text-sm text-caption">Nobody.</p>
  {:else}
    <label class="mb-3 block text-sm" for={id}>
      Search by {profiles.size ? 'name or npub' : 'npub'}
      <input {id} class="input mt-1 w-full" type="search" autocomplete="off" bind:value={search} />
    </label>
    {#if found.length === 0}<p class="text-sm text-caption" role="status">No match.</p>{/if}
    <ul class="flex flex-col gap-3">
      {#each found.slice(0, shown) as person (person.pubkey)}
        <li class="rounded-xl border p-3" style="border-color: var(--color-input-border)">
          <PersonRow pubkey={person.pubkey} profile={profiles.get(person.pubkey)} />
          {#each person.sources as source}
            <p class="mt-1 break-words text-sm text-caption">{sourceText(source)}</p>
          {/each}
          {#if blocked.has(person.pubkey)}
            <p class="mt-1 text-sm text-danger">Also blocked, so not in Fresh.</p>
          {/if}
        </li>
      {/each}
    </ul>
    {#if found.length > shown}
      <button class="pill mt-3" type="button" on:click={() => (shown += PAGE)}>
        Show more ({found.length - shown} left)
      </button>
    {/if}
  {/if}
</details>

<style>
  .pill {
    min-height: 2.75rem;
    padding: 0.375rem 1rem;
    border: 1px solid var(--color-input-border);
    border-radius: 9999px;
    font-size: 0.875rem;
  }
</style>
