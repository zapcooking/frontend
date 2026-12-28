<script lang="ts">
  /**
   * My page → Recipes on your blog: choose which ones the page links to. The list is private.
   * What's chosen is public once the page is saved.
   */
  import { onDestroy } from 'svelte';
  import { get } from 'svelte/store';
  import { linkable, type Linkable, type ListedRecipe } from '$lib/blogImport/list';
  import { MAX_LINKS, isOnBlog, type KitchenLink } from '$lib/kitchenPage/links';
  import { signRequest } from '$lib/kitchenPage/signedRequest';
  import { siteOf } from '$lib/kitchenPage/site';
  import { userPublickey } from '$lib/nostr';
  import KitchenChooser, { type Choice } from './KitchenChooser.svelte';

  export let pubkey: string;
  /** The connected blog. Null when there's none, undefined when we couldn't look it up. */
  export let blog: string | null | undefined;
  /** The cook's recipes on Zap Cooking, to point out ones that are already here. */
  export let own: { title: string; original?: string }[];
  export let ownState: 'loading' | 'ready' | 'failed';
  /** Addresses of the chosen ones, in order. */
  export let linked: string[];
  /** Everything known about each address. */
  export let known: KitchenLink[];

  const ASK_MS = 20_000;
  const ABOUT: Record<Linkable['about'], string> = {
    '': '',
    'already-here': 'Already on Zap Cooking',
    'same-title': 'You have a recipe with this name on Zap Cooking',
    'no-photo': 'No photo'
  };

  let list: 'closed' | 'open' | 'none' = 'closed';
  let found: Linkable[] = [];
  let unread = 0;
  let picking = false;
  let busy: '' | 'opening' | 'deleting' = '';
  let message = '';
  let problem = false;
  let gone = false;
  onDestroy(() => (gone = true));

  $: about = new Map(found.map((l) => [l.url, ABOUT[l.about]]));
  $: options = known.map((l): Choice => ({
    coordinate: l.url,
    title: l.title,
    image: l.image,
    note: about.get(l.url) || undefined
  }));
  $: hidden = blog === undefined ? 0 : linked.filter((url) => !isOnBlog(url, blog)).length;

  function say(text: string, isProblem = true) {
    message = text;
    problem = isProblem;
  }

  async function ask(method: 'GET' | 'DELETE') {
    const path = `/api/kitchen-page/${pubkey}/blog-list`;
    const Authorization = await signRequest(method, path);
    if (gone || get(userPublickey) !== pubkey) return null;
    if (!Authorization) {
      say('Nothing happened, because the request wasn’t signed.');
      return null;
    }
    const res = await fetch(path, {
      method,
      headers: { Authorization },
      signal: AbortSignal.timeout(ASK_MS)
    });
    const answer = await res.json();
    return gone || get(userPublickey) !== pubkey ? null : answer;
  }

  async function open() {
    if (busy) return;
    busy = 'opening';
    say('', false);
    try {
      const answer = await ask('GET');
      if (!answer) return;
      if (answer.state === 'ready') show(answer.recipes);
      else if (answer.state === 'none') {
        list = 'none';
        say('There’s no list of your recipes right now.', false);
      } else if (answer.state === 'disconnected')
        say('Your list is from a blog that isn’t connected to your account now.');
      else say('We couldn’t open your list. Try again.');
    } catch (error) {
      console.error('[my page] Could not open the list:', error);
      if (!gone) say('We couldn’t open your list. Try again.');
    } finally {
      busy = '';
    }
  }

  function show(recipes: ListedRecipe[]) {
    found = linkable(recipes, own);
    unread = recipes.filter((r) => !r.title).length;
    // A saved link stays as it was saved, so opening the list never changes the page.
    const saved = known.filter((l) => linked.includes(l.url));
    const has = new Set(saved.map((l) => l.url));
    known = [
      ...saved,
      ...found
        .filter((l) => !has.has(l.url))
        .map(({ title, image, url }) => ({ title, image, url }))
    ];
    list = 'open';
    picking = true;
    if (linked.length) return;
    if (ownState !== 'ready')
      return say(
        'We couldn’t check which of these are already on Zap Cooking, so we haven’t chosen any for you.',
        false
      );
    linked = found
      .filter((l) => !l.about)
      .slice(0, MAX_LINKS)
      .map((l) => l.url);
    if (linked.length)
      say(
        `We’ve chosen your newest ${linked.length} to start with. Change them as you like. Nothing is public until you save.`,
        false
      );
  }

  async function remove() {
    if (
      busy ||
      !confirm('Delete this list from Zap Cooking? Links you’ve saved to your page stay there.')
    )
      return;
    busy = 'deleting';
    say('', false);
    try {
      const answer = await ask('DELETE');
      if (!answer) return;
      if (answer.state !== 'none') return say('We couldn’t delete your list. Try again.');
      known = known.filter((l) => linked.includes(l.url));
      found = [];
      unread = 0;
      picking = false;
      list = 'none';
      say('Your list is deleted.', false);
    } catch (error) {
      console.error('[my page] Could not delete the list:', error);
      if (!gone) say('We couldn’t delete your list. Try again.');
    } finally {
      busy = '';
    }
  }
</script>

<div class="flex flex-col gap-3">
  <KitchenChooser
    id="links"
    heading="Recipes on your blog"
    hint="Up to {MAX_LINKS}. Your page shows the photo and title, and a tap opens the recipe on your blog."
    addLabel="Choose recipes"
    searchLabel="Search your blog’s recipes"
    noneLabel="There’s nothing to choose from."
    missingLabel="A recipe on your blog"
    {options}
    optionsState="ready"
    most={MAX_LINKS}
    canAdd={list === 'open'}
    bind:picking
    bind:chosen={linked}
  />
  {#if hidden}
    <p class="text-sm">
      {#if blog}
        {hidden === 1 ? '1 of these isn’t' : `${hidden} of these aren’t`} on {siteOf(blog)}, so your
        page doesn’t show {hidden === 1 ? 'it' : 'them'}.
      {:else}
        Your page doesn’t show these, because your blog isn’t connected. Connect it below.
      {/if}
    </p>
  {/if}
  {#if unread}
    <p class="text-sm text-caption">
      We couldn’t read {unread === 1 ? '1 page' : `${unread} pages`} of your blog.
    </p>
  {/if}
  {#if list !== 'open' && blog}
    <button
      type="button"
      class="pill"
      aria-disabled={!!busy || ownState === 'loading'}
      on:click={() => ownState !== 'loading' && open()}
      >{busy === 'opening' ? 'Opening…' : 'Open my list'}</button
    >
    <p class="text-sm text-caption">
      Only you can open this list. We delete it 30 days after you last opened it.
    </p>
  {:else if list === 'open'}
    <button type="button" class="pill" aria-disabled={!!busy} on:click={remove}
      >{busy === 'deleting' ? 'Deleting…' : 'Delete my list'}</button
    >
  {/if}
  <div role="status">
    {#if message}<p class="text-sm" class:text-danger={problem}>{message}</p>{/if}
  </div>
</div>

<style>
  .pill {
    align-self: flex-start;
    min-height: 2.75rem;
    padding: 0.375rem 1rem;
    border: 1px solid var(--color-input-border);
    border-radius: 9999px;
    font-size: 0.875rem;
    font-weight: 500;
  }
  .pill[aria-disabled='true'] {
    opacity: 0.5;
  }
  .pill:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 2px;
  }
</style>
