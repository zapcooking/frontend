<script lang="ts">
  /** My page → More links, such as a newsletter or a cookbook. */
  import { tick } from 'svelte';
  import { MAX_MORE, MAX_MORE_TITLE, type MoreLink } from '$lib/kitchenPage/links';

  /** As typed. */
  export let rows: MoreLink[];

  let section: HTMLElement;
  let addButton: HTMLButtonElement;

  async function add() {
    rows = [...rows, { title: '', url: '' }];
    await tick();
    section.querySelector<HTMLInputElement>('li:last-child input')?.focus();
  }

  async function remove(at: number) {
    rows = rows.filter((_, i) => i !== at);
    await tick();
    addButton?.focus();
  }
</script>

<section bind:this={section} class="flex flex-col gap-3" aria-labelledby="more-heading">
  <div>
    <h2 id="more-heading" class="text-lg font-bold">More links</h2>
    <p class="text-sm text-caption">
      Up to {MAX_MORE}, such as your newsletter, cookbook or classes. They show under your bio.
    </p>
  </div>
  {#if rows.length}
    <ul class="flex flex-col gap-3">
      {#each rows as row, i}
        <li class="row">
          <label class="text-sm font-medium">
            Title
            <input
              class="input"
              type="text"
              maxlength={MAX_MORE_TITLE}
              placeholder="My newsletter"
              bind:value={row.title}
            />
          </label>
          <label class="text-sm font-medium">
            Address
            <input
              class="input"
              type="text"
              inputmode="url"
              autocapitalize="none"
              spellcheck="false"
              placeholder="https://"
              bind:value={row.url}
            />
          </label>
          <button
            type="button"
            class="pill"
            aria-label="Remove {row.title.trim() || 'this link'}"
            on:click={() => remove(i)}>Remove</button
          >
        </li>
      {/each}
    </ul>
  {/if}
  {#if rows.length < MAX_MORE}
    <button bind:this={addButton} type="button" class="pill" on:click={add}>Add a link</button>
  {/if}
</section>

<style>
  .row {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    padding: 0.75rem;
    border: 1px solid var(--color-input-border);
    border-radius: 0.75rem;
  }
  .input {
    width: 100%;
    min-height: 2.75rem;
    /* Below 16px, iPhones zoom in when it's tapped. */
    font-size: 1rem;
    font-weight: 400;
  }
  .pill {
    align-self: flex-start;
    min-height: 2.75rem;
    padding: 0.375rem 1rem;
    border: 1px solid var(--color-input-border);
    border-radius: 9999px;
    font-size: 0.875rem;
    font-weight: 500;
  }
  .pill:focus-visible,
  .input:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 2px;
  }
</style>
