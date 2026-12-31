<script context="module" lang="ts">
  export interface Choice {
    coordinate: string;
    title: string;
    image?: string;
    note?: string;
  }
</script>

<script lang="ts">
  /** Pick some of a cook's recipes or Recipe Packs, and put them in order. */
  import { tick } from 'svelte';
  import ArrowDownIcon from 'phosphor-svelte/lib/ArrowDown';
  import ArrowUpIcon from 'phosphor-svelte/lib/ArrowUp';
  import XIcon from 'phosphor-svelte/lib/X';
  import { optimizeImageUrl } from '$lib/imageOptimizer';
  import { getImageOrPlaceholder } from '$lib/placeholderImages';

  /** Makes the ids on the page unique. */
  export let id: string;
  export let heading: string;
  export let hint: string;
  export let addLabel: string;
  export let searchLabel: string;
  /** Shown in place of the list when there's nothing to pick from. */
  export let noneLabel: string;
  /** For a saved choice that isn't among the options. */
  export let missingLabel: string;
  export let options: Choice[];
  export let optionsState: 'loading' | 'ready' | 'failed';
  export let most: number;
  /** Addresses, in order. */
  export let chosen: string[];
  /** Without this, they can only be put in order or removed. */
  export let canAdd = true;
  export let picking = false;

  const AT_A_TIME = 50;
  let query = '';
  let shown = AT_A_TIME;
  let said = '';
  let list: HTMLElement;
  let addButton: HTMLButtonElement;

  const plain = (text: string) =>
    text
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();

  $: byAddress = new Map(options.map((o) => [o.coordinate, o]));
  $: picked = chosen.map((coordinate) => ({ coordinate, option: byAddress.get(coordinate) }));
  $: full = chosen.length >= most;
  $: words = plain(query).split(/\s+/).filter(Boolean);
  $: found = options.filter((o) => {
    const title = plain(o.title);
    return words.every((w) => title.includes(w));
  });

  const nameOf = (option: Choice | undefined) =>
    option?.title ??
    { loading: 'Loading…', failed: 'Couldn’t be loaded', ready: missingLabel }[optionsState];
  const thumb = (o: Choice) => {
    const url = getImageOrPlaceholder(o.image ?? '', o.coordinate);
    return optimizeImageUrl(url, { width: 96, height: 96 }) || url;
  };

  async function focusButton(coordinate: string, names: string[]) {
    await tick();
    const row = [...list.children].find((li) => (li as HTMLElement).dataset.a === coordinate);
    for (const name of names) {
      const button = row?.querySelector<HTMLButtonElement>(`[data-do="${name}"]`);
      if (button && !button.disabled) return button.focus();
    }
  }

  function move(at: number, by: -1 | 1) {
    const next = [...chosen];
    const [coordinate] = next.splice(at, 1);
    next.splice(at + by, 0, coordinate);
    chosen = next;
    said = `${nameOf(byAddress.get(coordinate))} is now ${at + by + 1} of ${next.length}.`;
    // Moving the row drops the focus, and at either end the button just used is off.
    void focusButton(coordinate, by < 0 ? ['up', 'down'] : ['down', 'up']);
  }

  function remove(at: number) {
    const coordinate = chosen[at];
    chosen = chosen.filter((c) => c !== coordinate);
    said = `Removed ${nameOf(byAddress.get(coordinate))}.`;
    const next = chosen[Math.min(at, chosen.length - 1)];
    if (next) void focusButton(next, ['remove']);
    else void tick().then(() => addButton?.focus());
  }

  function pick(coordinate: string, on: boolean) {
    if (on && (full || chosen.includes(coordinate))) return;
    chosen = on ? [...chosen, coordinate] : chosen.filter((c) => c !== coordinate);
    said = `${chosen.length} of ${most} chosen.`;
  }
</script>

<section class="flex flex-col gap-3" aria-labelledby="{id}-heading">
  <div>
    <h2 id="{id}-heading" class="text-lg font-bold">{heading}</h2>
    <p class="text-sm text-caption">{hint}</p>
  </div>
  <!-- For anything to know before choosing: the chosen ones can be a long list. -->
  <slot />

  {#if picked.length}
    <ol bind:this={list} class="flex flex-col gap-2" aria-labelledby="{id}-heading">
      {#each picked as { coordinate, option }, i (coordinate)}
        <li class="row" data-a={coordinate}>
          {#if option}<img src={thumb(option)} alt="" width="48" height="48" loading="lazy" />{/if}
          <span class="name"><span class="line-clamp-2">{nameOf(option)}</span></span>
          <span class="buttons">
            <button
              type="button"
              class="icon"
              data-do="up"
              aria-label="Move {nameOf(option)} up"
              disabled={i === 0}
              on:click={() => move(i, -1)}><ArrowUpIcon size={20} /></button
            >
            <button
              type="button"
              class="icon"
              data-do="down"
              aria-label="Move {nameOf(option)} down"
              disabled={i === picked.length - 1}
              on:click={() => move(i, 1)}><ArrowDownIcon size={20} /></button
            >
            <button
              type="button"
              class="icon"
              data-do="remove"
              aria-label="Remove {nameOf(option)}"
              on:click={() => remove(i)}><XIcon size={20} /></button
            >
          </span>
        </li>
      {/each}
    </ol>
  {/if}

  {#if canAdd}
    <button
      bind:this={addButton}
      type="button"
      class="pill"
      aria-expanded={picking}
      aria-controls="{id}-picker"
      on:click={() => (picking = !picking)}>{picking ? 'Done' : addLabel}</button
    >
  {/if}
  <div id="{id}-picker" hidden={!picking || !canAdd}>
    {#if picking && canAdd}
      {#if optionsState === 'loading'}
        <p class="text-sm text-caption">Loading…</p>
      {:else if !options.length}
        <!-- When they couldn't be loaded, the page says so and offers to try again. -->
        {#if optionsState === 'ready'}<p class="text-sm text-caption">{noneLabel}</p>{/if}
      {:else}
        <input
          type="search"
          class="input w-full"
          aria-label={searchLabel}
          placeholder={searchLabel}
          bind:value={query}
          on:input={() => (shown = AT_A_TIME)}
        />
        {#if full}<p class="mt-2 text-sm text-caption">
            You’ve chosen {most}, the most you can. Remove one to add another.
          </p>{/if}
        <ul class="options">
          {#each found.slice(0, shown) as option (option.coordinate)}
            {@const on = chosen.includes(option.coordinate)}
            <li>
              <label class="option" class:off={full && !on}>
                <input
                  type="checkbox"
                  checked={on}
                  disabled={full && !on}
                  on:change={(e) => pick(option.coordinate, e.currentTarget.checked)}
                />
                <img src={thumb(option)} alt="" width="48" height="48" loading="lazy" />
                <span class="name"
                  ><span class="line-clamp-2">{option.title}</span>{#if option.note}<span
                      class="text-sm text-caption">{option.note}</span
                    >{/if}</span
                >
              </label>
            </li>
          {:else}
            <li class="py-3 text-sm text-caption">Nothing matches “{query}”.</li>
          {/each}
        </ul>
        {#if found.length > shown}
          <button type="button" class="pill mt-2" on:click={() => (shown += AT_A_TIME)}
            >Show more</button
          >
        {/if}
      {/if}
    {/if}
  </div>
  <p class="sr-only" aria-live="polite">{said}</p>
</section>

<style>
  .row,
  .option {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    min-height: 3.5rem;
    padding: 0.25rem 0.5rem;
  }
  .row {
    border: 1px solid var(--color-input-border);
    border-radius: 0.75rem;
    background-color: var(--color-input-bg);
  }
  .option {
    cursor: pointer;
  }
  .off {
    cursor: default;
    opacity: 0.55;
  }
  .options {
    max-height: 24rem;
    margin-top: 0.5rem;
    overflow-y: auto;
  }
  img {
    flex-shrink: 0;
    width: 3rem;
    height: 3rem;
    border-radius: 0.5rem;
    object-fit: cover;
  }
  .name {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .buttons {
    display: flex;
    flex-shrink: 0;
  }
  .icon {
    display: grid;
    place-items: center;
    width: 2.75rem;
    height: 2.75rem;
    border-radius: 9999px;
  }
  .icon:disabled {
    opacity: 0.3;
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
  .icon:focus-visible,
  .pill:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 2px;
  }
  input[type='checkbox'] {
    flex-shrink: 0;
    width: 1.25rem;
    height: 1.25rem;
  }
</style>
