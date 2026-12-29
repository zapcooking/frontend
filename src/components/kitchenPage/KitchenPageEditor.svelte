<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { get } from 'svelte/store';
  import { NDKEvent } from '@nostr-dev-kit/ndk';
  import { getAuthManager } from '$lib/authManager';
  import { MAX_COLLECTIONS, MAX_FEATURED, type PageSettings } from '$lib/kitchenPage/kitchenPage';
  import { readMore, type KitchenLink, type MoreLink } from '$lib/kitchenPage/links';
  import {
    loadPageSettings,
    onlyTurnsOff,
    savePageSettings,
    turnPageOff,
    type CurrentSettings,
    type Unsigned
  } from '$lib/kitchenPage/pageSettings';
  import { getOwnWriteRelays } from '$lib/nip65Routing';
  import { ndk, userPublickey } from '$lib/nostr';
  import type { NostrEvent } from '$lib/relayCollect';
  import { signWithin } from '$lib/savedList';
  import { kitchenEditorOf, setKitchenPath, type KitchenEditor } from '$lib/stores/kitchenPages';
  import { copyToClipboard } from '$lib/utils/share';
  import Nip05ClaimModal from '../Nip05ClaimModal.svelte';
  import KitchenBlog from './KitchenBlog.svelte';
  import KitchenChooser, { type Choice } from './KitchenChooser.svelte';
  import KitchenLinks from './KitchenLinks.svelte';
  import KitchenMoreLinks from './KitchenMoreLinks.svelte';

  /** The signed-in account. This component is made again for another one. */
  export let pubkey: string;

  let state: 'loading' | 'ready' | 'unknown' | 'locked' | 'not-allowed' = 'loading';
  let editor: KitchenEditor | null = null;
  let own: string[] = [];
  /** What the choices below were made from. */
  let base: CurrentSettings | null = null;
  /** A newer version that another device saved. */
  let newer: CurrentSettings | null = null;
  /** Signed, but too few relays accepted it. */
  let signed: NostrEvent | null = null;
  /** A save that turned the page on wasn't confirmed, so a relay may have it. */
  let mayBeOn = false;

  let on = false;
  let featured: string[] = [];
  let collections: string[] = [];
  /** Addresses of recipes on the cook's blog, in order, and what we know about each. */
  let linked: string[] = [];
  let known: KitchenLink[] = [];
  /** More links, as typed. */
  let places: MoreLink[] = [];
  /** The connected blog. Undefined until we know. */
  let blog: string | null | undefined;

  let recipes: (Choice & { original?: string })[] = [];
  let packs: Choice[] = [];
  let options: 'loading' | 'ready' | 'failed' = 'loading';

  let saving = false;
  let message = '';
  let problem = false;
  let copied = false;
  let gone = false;
  onDestroy(() => (gone = true));
  const stillHere = () => !gone && get(userPublickey) === pubkey;

  $: links = linked.flatMap((url) => known.find((l) => l.url === url) ?? []);
  $: typed = places.filter((p) => p.title.trim() || p.url.trim());
  // Without the start, a browser would take it for an address on our own site.
  $: more = readMore(
    typed.map(({ title, url }) => ({
      title,
      url: /^[a-z][a-z0-9+.-]*:/i.test(url.trim()) ? url : `https://${url.trim()}`
    }))
  );
  $: unfinished = more.length < typed.length;
  $: choices = { on, featured, collections, links, more } satisfies PageSettings;
  const key = (s: PageSettings) =>
    JSON.stringify([s.on, s.featured, s.collections, s.links, s.more]);
  $: changed = !!base && (unfinished || key(choices) !== key(base.settings));
  // Something changed after the last save: its result no longer describes what's on screen.
  $: if (changed && !problem && !saving) message = '';
  $: address = editor?.name ? `https://zap.cooking/kitchen/${editor.name}` : '';
  $: live = !!base?.settings.on && !!editor?.name;
  $: nameless = !!editor?.nameKnown && !editor.name;
  /** Without a membership or a name there's nothing to change, only a page to turn off. */
  $: canEdit = editor?.editing === 'yes' && !nameless;
  $: mayBeSeen = !!base?.settings.on || mayBeOn;

  let choosingName = false;
  function nameChosen({ detail }: CustomEvent<{ nip05: string }>) {
    const name = detail.nip05.split('@')[0];
    // Our server can take a minute to notice a new name, so this doesn't ask it.
    if (editor && name) editor = { ...editor, name, nameKnown: true };
    choosingName = false;
    if (options !== 'ready') void loadOptions();
  }

  let linksPart: KitchenLinks | undefined;
  /** Then that part stays where it is, even without a blog and links. */
  let deleteAsked = false;

  function fill(settings: PageSettings) {
    linksPart?.saving();
    ({ on, featured, collections } = settings);
    known = [
      ...settings.links,
      ...known.filter((l) => !settings.links.some((s) => s.url === l.url))
    ];
    linked = settings.links.map((l) => l.url);
    places = settings.more.map((p) => ({ ...p }));
  }

  function show(current: CurrentSettings) {
    base = current;
    newer = null;
    signed = null;
    mayBeOn = false;
    fill(current.settings);
  }

  async function load() {
    state = 'loading';
    say('', false);
    const found = await kitchenEditorOf(pubkey, true);
    if (gone) return;
    // When our server can't be asked, a page can still be turned off.
    editor = found ?? { allowed: true, editing: 'unknown', name: null, nameKnown: false };
    if (!editor.allowed) return void (state = 'not-allowed');
    if (editor.editing === 'yes' && !(editor.nameKnown && !editor.name)) void loadOptions();
    own = await getOwnWriteRelays(pubkey);
    const loaded = await loadPageSettings(pubkey, own);
    if (gone) return;
    if (loaded.state === 'ready') show(loaded);
    state = loaded.state;
  }

  async function loadOptions() {
    options = 'loading';
    try {
      const res = await fetch(`/api/kitchen-page/${pubkey}/choices`);
      if (!res.ok) throw new Error(String(res.status));
      const found = await res.json();
      recipes = found.recipes;
      packs = found.packs.map((p: Choice & { recipeCount: number }) => ({
        ...p,
        note: `${p.recipeCount} ${p.recipeCount === 1 ? 'recipe' : 'recipes'}`
      }));
      options = found.complete ? 'ready' : 'failed';
    } catch (error) {
      console.warn('[my page] Could not load recipes to choose from:', error);
      options = 'failed';
    }
  }
  onMount(load);

  async function sign(asked: Unsigned): Promise<NostrEvent | null> {
    await getAuthManager()?.ensureNip46SignerReady();
    if (!stillHere()) return null;
    const event = new NDKEvent(get(ndk), { ...asked, pubkey });
    if ((await signWithin(event, get(ndk).signer)) !== 'signed') return null;
    return event.rawEvent() as NostrEvent;
  }

  function savedMessage(isOn: boolean, wasOpen: boolean): string {
    // Copies of the page are kept for up to a minute.
    if (!isOn)
      return `Saved. Your page is off.${wasOpen ? ' Some people may still see it for about a minute.' : ''}`;
    return editor?.name ? 'Saved. Your page is on.' : 'Saved.';
  }

  function say(text: string, isProblem = true) {
    message = text;
    problem = isProblem;
  }

  /** Asked again before each save: a membership can end while this is open. */
  async function stillMember(): Promise<boolean> {
    const now = await kitchenEditorOf(pubkey, true);
    if (gone || now?.editing === 'yes') return !gone;
    if (now?.editing === 'no') {
      editor = now;
      if (!now.allowed) state = 'not-allowed';
      say('Not saved. You need Cook+ to change your page.');
    } else
      say(
        'Not saved. We couldn’t check your membership. Your choices are still here, so try again.'
      );
    return false;
  }

  // Worked out before saving, because `live` is still the old value right after "Save mine instead".
  const wasOpen = () => (!!base?.settings.on || mayBeOn) && (!!editor?.name || !editor?.nameKnown);

  /** For someone who can't change anything else. It never asks about a membership. */
  async function turnOff() {
    if (saving || !base) return;
    saving = true;
    say('', false);
    const open = wasOpen();
    try {
      const result = await turnPageOff({ pubkey, own, base, signed, sign, stillHere });
      if (gone) return;
      if (result.state === 'saved') {
        show(result.current);
        setKitchenPath(pubkey, null);
        say(savedMessage(false, open), false);
      } else if (result.state === 'locked') state = 'locked';
      else if (result.state === 'unsigned')
        say('Your page wasn’t turned off, because the change wasn’t signed. Try again.');
      else {
        if (result.state === 'refused') {
          // Another device's newer choices may be in it, so trying again must start from those.
          ({ signed, base } = result);
          fill(base.settings);
        }
        say('We couldn’t confirm that your page is off. Try again.');
      }
    } catch (error) {
      console.error('[my page] Turning off failed:', error);
      if (!gone) say('We couldn’t confirm that your page is off. Try again.');
    } finally {
      saving = false;
    }
  }

  async function save() {
    if (saving || !base) return;
    if (unfinished)
      return say(
        'Not saved. Each of your links needs a title and its own address that starts with https.'
      );
    saving = true;
    linksPart?.saving();
    say('', false);
    const open = wasOpen();
    const sent: PageSettings = {
      on,
      featured: [...featured],
      collections: [...collections],
      links: [...links],
      more: [...more]
    };
    try {
      if (!onlyTurnsOff(sent, base.settings) && !(await stillMember())) return;
      const result = await savePageSettings({
        pubkey,
        own,
        choices: sent,
        base,
        signed,
        sign,
        stillHere
      });
      if (gone) return;
      if (result.state === 'saved') {
        base = result.current;
        signed = null;
        newer = null;
        mayBeOn = false;
        setKitchenPath(pubkey, sent.on && editor?.name ? `/kitchen/${editor.name}` : null);
        say(savedMessage(sent.on, open), false);
      } else if (result.state === 'changed') {
        newer = result.current;
        signed = null;
        mayBeOn = false;
      } else if (result.state === 'refused') {
        signed = result.signed;
        mayBeOn ||= sent.on;
        say(
          'We couldn’t confirm that your changes were saved. Your choices are still here, so try again.'
        );
      } else if (result.state === 'unsigned')
        say('Not saved, because it wasn’t signed. Your choices are still here.');
      else if (result.state === 'unknown')
        say(
          'Not saved. We couldn’t check for changes from your other devices. Your choices are still here, so try again.'
        );
      else if (result.state === 'too-big')
        say(
          'Not saved, because there’s too much on your page for the network to take. Choose fewer recipes under “Recipes on your blog”, then try again.'
        );
      else if (result.state === 'locked') state = 'locked';
    } catch (error) {
      console.error('[my page] Save failed:', error);
      if (!gone) say('Not saved. Your choices are still here, so try again.');
    } finally {
      saving = false;
    }
  }

  /** Put this device's choices on top of the newer version, which the cook has been told about. */
  function saveMine() {
    if (!newer) return;
    base = newer;
    newer = null;
    void save();
  }

  function showNewer() {
    if (!newer) return;
    show(newer);
    say('These are the choices from your other device.', false);
  }

  async function copy() {
    copied = await copyToClipboard(address);
    if (!copied) say('Couldn’t copy the link.');
    else setTimeout(() => (copied = false), 3000);
  }
</script>

{#if state === 'loading'}
  <p class="text-sm text-caption" role="status">Loading your page settings…</p>
{:else if state === 'not-allowed'}
  <p class="text-sm text-caption">This isn’t available for your account yet.</p>
{:else if !canEdit}
  <section class="card flex flex-col gap-3" aria-label="Your page">
    {#if editor?.editing === 'yes'}
      <p>Your page needs a zap.cooking name, because the name is part of its address.</p>
      <button type="button" class="pill" on:click={() => (choosingName = true)}
        >Choose your name</button
      >
    {:else if editor?.editing === 'no'}
      <p>You need Cook+ to make or change a Kitchen page.</p>
      <a class="pill" href="/membership">Unlock Cook+</a>
    {:else}
      <p>We couldn’t check your membership, so you can’t change your page right now.</p>
      <button type="button" class="pill" disabled={saving} on:click={load}>Try again</button>
    {/if}
  </section>
  {#if state === 'locked'}
    <p role="status">
      Your page’s settings can’t be changed here. They may have been saved by a newer version of Zap
      Cooking. Reload the page and try again.
    </p>
  {:else if state === 'unknown'}
    <div role="status" class="flex flex-col gap-3">
      <p>We couldn’t check whether your page is on.</p>
      {#if editor?.editing !== 'unknown'}
        <button type="button" class="pill" on:click={load}>Check again</button>
      {/if}
    </div>
  {:else if mayBeSeen}
    <section class="card flex flex-col gap-3" aria-label="Turn off your page">
      <p>
        {#if nameless}
          Nobody can open your page right now, because it needs a zap.cooking name. You can still
          turn it off. Your choices are kept.
        {:else}
          {base?.settings.on ? 'Your page is on.' : 'Your page may be on.'} You can still turn it off
          here. Your choices are kept.
        {/if}
      </p>
      {#if live}
        <p class="break-all text-sm">{address.replace('https://', '')}</p>
        <a class="pill" href="/kitchen/{editor?.name}?fresh">View your page</a>
      {/if}
      <button type="button" class="pill" aria-disabled={saving} on:click={turnOff}
        >{saving ? 'Turning off…' : 'Turn off my page'}</button
      >
    </section>
  {/if}
  <div role="status">
    {#if message}<p class:text-danger={problem}>{message}</p>{/if}
  </div>
{:else if state === 'locked'}
  <p role="status">
    These settings can’t be changed here. They may have been saved by a newer version of Zap
    Cooking. Reload the page and try again.
  </p>
{:else if state === 'unknown' || !base}
  <div role="status" class="flex flex-col gap-3">
    <p>We couldn’t load your page settings, so you can’t change them right now.</p>
    <button type="button" class="pill" on:click={load}>Try again</button>
  </div>
{:else}
  <section class="card" aria-label="Your page">
    <div class="flex items-center justify-between gap-4">
      <div>
        <span class="font-medium" id="page-on">Page on</span>
        <p class="text-sm text-caption">
          Anyone can see your page while it’s on. Turning it off leaves your recipes, Recipe Packs
          and name as they are.
        </p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-labelledby="page-on"
        class="switch {on ? 'bg-action' : 'bg-input'}"
        disabled={saving}
        on:click={() => (on = !on)}><span class:on></span></button
      >
    </div>
    {#if address}
      <p class="mt-3 break-all text-sm">{address.replace('https://', '')}</p>
      {#if live}
        <div class="mt-3 flex flex-wrap gap-2">
          <a class="pill" href="/kitchen/{editor?.name}?fresh">View your page</a>
          <button type="button" class="pill" on:click={copy}
            >{copied ? 'Copied' : 'Copy link'}</button
          >
        </div>
      {/if}
    {:else}
      <p class="mt-3 text-sm">We couldn’t check your zap.cooking name. Reload to try again.</p>
    {/if}
  </section>

  {#if options === 'failed'}
    <div role="status" class="flex flex-col gap-3">
      <p class="text-sm">Some of your recipes or Recipe Packs couldn’t be loaded.</p>
      <button type="button" class="pill" on:click={loadOptions}>Try again</button>
    </div>
  {/if}

  <fieldset disabled={saving} class="flex flex-col gap-8">
    <legend class="sr-only">What your page shows first</legend>
    <KitchenChooser
      id="featured"
      heading="Featured recipes"
      hint="Up to {MAX_FEATURED}. If you don’t choose any, your newest recipes come first."
      addLabel="Choose recipes"
      searchLabel="Search your recipes"
      noneLabel="You haven’t published any recipes yet."
      missingLabel="A recipe that isn’t showing"
      options={recipes}
      optionsState={options}
      most={MAX_FEATURED}
      bind:chosen={featured}
    />
    <KitchenChooser
      id="collections"
      heading="Collections"
      hint="Your own Recipe Packs, up to {MAX_COLLECTIONS}."
      addLabel="Choose Recipe Packs"
      searchLabel="Search your Recipe Packs"
      noneLabel="You haven’t published any Recipe Packs yet."
      missingLabel="A Recipe Pack that isn’t showing"
      options={packs}
      optionsState={options}
      most={MAX_COLLECTIONS}
      bind:chosen={collections}
    />
    {#if blog || linked.length || deleteAsked}
      <KitchenLinks
        bind:this={linksPart}
        {pubkey}
        {blog}
        own={recipes}
        ownState={options}
        bind:linked
        bind:known
        bind:deleteAsked
      />
    {/if}
    <KitchenMoreLinks bind:rows={places} />
  </fieldset>

  <div class="flex flex-col gap-3" role="status">
    {#if newer}
      <p>
        Your page was changed on another device, so nothing was saved. Your choices are still here.
      </p>
      <div class="flex flex-wrap gap-2">
        <button type="button" class="pill" on:click={showNewer}
          >Use the other device’s choices</button
        >
        <button type="button" class="pill" on:click={saveMine}>Save mine instead</button>
      </div>
    {:else if message}
      <p class:text-danger={problem}>{message}</p>
    {:else if changed}
      <p class="text-sm text-caption">You have changes that aren’t saved.</p>
    {/if}
  </div>
  {#if !newer}
    <button
      type="button"
      class="save bg-action hover:bg-action-hover text-on-action"
      aria-disabled={saving || (!changed && !signed)}
      on:click={() => (changed || signed) && save()}>{saving ? 'Saving…' : 'Save'}</button
    >
  {/if}
  <KitchenBlog {pubkey} name={editor?.name ?? null} bind:proven={blog} />
  {#if blog === null && !linked.length && !deleteAsked}
    <!-- Only offers to delete a list from an earlier blog, so connecting one comes first. -->
    <KitchenLinks {pubkey} {blog} own={recipes} ownState={options} bind:linked bind:known />
  {/if}
{/if}

<!-- Only the name is claimed. The cook's profile stays as it is. -->
<Nip05ClaimModal
  bind:open={choosingName}
  {pubkey}
  tier="cook_plus"
  skipProfileUpdate
  on:claimed={nameChosen}
/>

<style>
  .card {
    padding: 1rem;
    border: 1px solid var(--color-input-border);
    border-radius: 0.75rem;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    align-self: flex-start;
    min-height: 2.75rem;
    padding: 0.375rem 1rem;
    border: 1px solid var(--color-input-border);
    border-radius: 9999px;
    font-size: 0.875rem;
    font-weight: 500;
  }
  .switch {
    position: relative;
    flex-shrink: 0;
    width: 3rem;
    height: 1.75rem;
    border: 1px solid var(--color-input-border);
    border-radius: 9999px;
  }
  .switch span {
    position: absolute;
    top: 0.1875rem;
    left: 0.1875rem;
    width: 1.25rem;
    height: 1.25rem;
    border-radius: 9999px;
    background: #fff;
    box-shadow: 0 1px 3px rgb(0 0 0 / 0.4);
  }
  .switch span.on {
    left: 1.4375rem;
  }
  .save {
    align-self: flex-start;
    min-height: 2.75rem;
    padding: 0.5rem 2rem;
    border-radius: 9999px;
    font-weight: 600;
  }
  .save[aria-disabled='true'] {
    opacity: 0.5;
  }
  .pill:focus-visible,
  .switch:focus-visible,
  .save:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 2px;
  }
</style>
