<script lang="ts">
  /**
   * /admin/kitchen-blogs: blogs a person has to check by hand, because the blog blocked our
   * check or another account already has it. Open the homepage yourself, look for the exact
   * link or code, and say what you saw. That is saved with your account and the time.
   */
  import { nip19 } from 'nostr-tools';
  import { isAdmin } from '$lib/adminAuth';
  import type { BlogReview } from '$lib/kitchenPage/blogs.server';
  import { codeHtml } from '$lib/kitchenPage/blogAddress';
  import { signNip98AuthHeader } from '$lib/nip98';
  import { ndk, userPublickey } from '$lib/nostr';

  type Review = BlogReview & { link: string | null; code: string };

  $: authed = isAdmin($userPublickey);
  let reviews: Review[] | null = null;
  let loading = false;
  let problem = '';
  let saving = 0;
  const notes: Record<number, string> = {};

  $: if (authed && !reviews && !loading && !problem) void load();

  async function ask(method: 'GET' | 'POST', body?: string) {
    const url = new URL('/api/admin/kitchen-blogs', window.location.origin).toString();
    const Authorization = await signNip98AuthHeader($ndk, { method, url, bodyString: body });
    return fetch(url, {
      method,
      headers: { Authorization, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body
    });
  }

  async function load() {
    loading = true;
    problem = '';
    try {
      const res = await ask('GET');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      reviews = (await res.json()).reviews;
    } catch (error) {
      problem = `Couldn’t load the list (${(error as Error).message}).`;
    } finally {
      loading = false;
    }
  }

  async function close(review: Review, saw: 'link' | 'code' | 'nothing') {
    const move = saw !== 'nothing' && !!review.holder;
    if (move && !confirm(`This takes the blog away from ${npub(review.holder ?? '')}. Go ahead?`))
      return;
    saving = review.id;
    problem = '';
    try {
      const res = await ask(
        'POST',
        JSON.stringify({ id: review.id, saw, note: notes[review.id] ?? '', move })
      );
      if (res.status === 409) {
        await load();
        problem = 'Not saved: another account has this blog now. Look at it again below.';
      } else if (!res.ok) throw new Error(`HTTP ${res.status}`);
      else reviews = (reviews ?? []).filter((r) => r.id !== review.id);
    } catch (error) {
      problem = `Not saved (${(error as Error).message}).`;
    } finally {
      saving = 0;
    }
  }

  const npub = (hex: string) => nip19.npubEncode(hex);
  const date = (s: number) => new Date(s * 1000).toISOString().slice(0, 10);
</script>

<svelte:head>
  <title>Blogs to check — Admin</title>
</svelte:head>

<div class="mx-auto max-w-3xl px-5 py-8" style="color: var(--color-text-primary)">
  <a href="/admin" class="text-sm text-caption">← Admin</a>
  <h1 class="mt-3 text-2xl font-bold">Blogs to check</h1>
  <p class="mb-6 mt-2 text-sm text-caption">
    Open each homepage in your own browser and look in its source for the exact link, with
    <code>rel="me"</code>, or the code in its header. Then choose what you saw. If you saw neither,
    message the cook, because the site won’t tell them.
  </p>

  {#if !authed}
    <p>Sign in with an admin account to use this page.</p>
  {:else}
    {#if problem}
      <p class="mb-4 text-danger" role="alert">
        {problem}
        <button class="underline" on:click={load}>Reload the list</button>
      </p>
    {/if}
    {#if loading}
      <p role="status">Loading…</p>
    {:else if reviews?.length === 0}
      <p>Nothing to check.</p>
    {:else if reviews}
      <ul class="flex flex-col gap-4">
        {#each reviews as review (review.id)}
          <li class="card">
            <a
              class="break-all font-medium underline"
              href={review.url}
              target="_blank"
              rel="noreferrer noopener">{review.url}</a
            >
            <p class="text-sm">
              {review.reason === 'blocked'
                ? 'The blog blocked our check.'
                : 'Another account has this blog.'}
              Asked {date(review.asked_at)}.
            </p>
            <p class="break-all text-sm text-caption">For {npub(review.pubkey)}</p>
            {#if review.holder}
              <p class="break-all text-sm text-danger">Now belongs to {npub(review.holder)}</p>
            {/if}
            <p class="break-all text-sm">
              Link: {#if review.link}<code>{review.link}</code>{:else}none, or the name couldn’t be
                looked up{/if}
            </p>
            <p class="break-all text-sm">Code: <code>{codeHtml(review.code)}</code></p>
            <label class="text-sm">
              Note (optional)
              <input class="input w-full" maxlength="500" bind:value={notes[review.id]} />
            </label>
            <div class="flex flex-wrap gap-2">
              {#if review.link}
                <button class="pill" disabled={!!saving} on:click={() => close(review, 'link')}
                  >I saw the link</button
                >
              {/if}
              <button class="pill" disabled={!!saving} on:click={() => close(review, 'code')}
                >I saw the code</button
              >
              <button class="pill" disabled={!!saving} on:click={() => close(review, 'nothing')}
                >I saw neither</button
              >
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  {/if}
</div>

<style>
  .card {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    padding: 1rem;
    border: 1px solid var(--color-input-border);
    border-radius: 0.75rem;
  }
  .pill {
    min-height: 2.75rem;
    padding: 0.375rem 1rem;
    border: 1px solid var(--color-input-border);
    border-radius: 9999px;
    font-size: 0.875rem;
  }
</style>
