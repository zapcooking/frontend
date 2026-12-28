<script lang="ts">
  /**
   * /admin/blog-lists: load what the reader found on a cook's blog (scripts/blog-reader), so the
   * cook can choose from it. Only the cook can open the list afterwards.
   */
  import { nip19 } from 'nostr-tools';
  import { isAdmin } from '$lib/adminAuth';
  import { listedRecipes } from '$lib/blogImport/list';
  import { signNip98AuthHeader } from '$lib/nip98';
  import { ndk, userPublickey } from '$lib/nostr';

  $: authed = isAdmin($userPublickey);
  let account = '';
  let files: FileList | null = null;
  let saving = false;
  let message = '';
  let problem = false;

  const PROBLEMS: Record<string, string> = {
    not_allowed: 'This account isn’t on the list of allowed accounts.',
    disconnected:
      'The cook hasn’t connected this blog, or the file is from a different one. They connect it in My Kitchen, My page.',
    bad_request: 'This isn’t a file from the reader, or it has no recipes.',
    too_big: 'The file is too big.'
  };

  function say(text: string, isProblem = true) {
    message = text;
    problem = isProblem;
  }

  function hexOf(typed: string): string | null {
    if (/^[0-9a-f]{64}$/i.test(typed.trim())) return typed.trim().toLowerCase();
    try {
      const decoded = nip19.decode(typed.trim());
      return decoded.type === 'npub' ? decoded.data : null;
    } catch {
      return null;
    }
  }

  async function load() {
    const pubkey = hexOf(account);
    const file = files?.[0];
    if (!pubkey) return say('Enter the cook’s npub.');
    if (!file) return say('Choose the reader’s file.');
    saving = true;
    say('', false);
    try {
      const recipes = listedRecipes(JSON.parse(await file.text()));
      const body = JSON.stringify({ pubkey, recipes });
      const url = new URL('/api/admin/blog-lists', window.location.origin).toString();
      const Authorization = await signNip98AuthHeader($ndk, {
        method: 'POST',
        url,
        bodyString: body
      });
      const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization, 'Content-Type': 'application/json' },
        body
      });
      const answer = await res.json();
      if (!res.ok) return say(`Not saved. ${PROBLEMS[answer.error] ?? `HTTP ${res.status}`}`);
      say(
        `Saved ${answer.saved} for the cook to choose from.${answer.elsewhere ? ` Left out ${answer.elsewhere} that aren’t on their blog, or have a very long address.` : ''} Now delete ${file.name} from your computer, because it has full recipes in it.`,
        false
      );
    } catch (error) {
      say(`Not saved (${(error as Error).message}).`);
    } finally {
      saving = false;
    }
  }
</script>

<svelte:head>
  <title>Load a blog’s recipes — Admin</title>
</svelte:head>

<div class="mx-auto max-w-3xl px-5 py-8" style="color: var(--color-text-primary)">
  <a href="/admin" class="text-sm text-caption">← Admin</a>
  <h1 class="mt-3 text-2xl font-bold">Load a blog’s recipes</h1>
  <p class="mb-6 mt-2 text-sm text-caption">
    Only for a cook who agreed. First they connect their blog, then you run the reader and load its
    file here. Only titles, dates, and photo and page addresses are sent. A new list replaces the
    old one. Afterwards, delete the file from your computer, because it has full recipes in it.
  </p>

  {#if !authed}
    <p>Sign in with an admin account to use this page.</p>
  {:else}
    <form class="flex flex-col gap-4" on:submit|preventDefault={load}>
      <label class="text-sm">
        The cook’s npub
        <input class="input w-full" autocomplete="off" spellcheck="false" bind:value={account} />
      </label>
      <label class="text-sm">
        The reader’s file
        <input class="block w-full" type="file" accept=".json,application/json" bind:files />
      </label>
      <button class="pill" disabled={saving}>{saving ? 'Saving…' : 'Load'}</button>
    </form>
    <div role="status" class="mt-4">
      {#if message}<p class:text-danger={problem}>{message}</p>{/if}
    </div>
  {/if}
</div>

<style>
  .pill {
    align-self: flex-start;
    min-height: 2.75rem;
    padding: 0.375rem 1rem;
    border: 1px solid var(--color-input-border);
    border-radius: 9999px;
    font-size: 0.875rem;
  }
</style>
