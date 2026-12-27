<script lang="ts">
  /**
   * /admin/fresh: who is in Fresh, and adding a cook. Only the main admin's key works here,
   * because the relay behind Fresh keeps its own list of admins and refuses everyone else.
   * Don't add the backup admin there: everyone they follow would enter Fresh.
   */
  import { onMount } from 'svelte';
  import { ADMIN_PUBKEY, isAdmin } from '$lib/adminAuth';
  import { whenAuthManagerCreated } from '$lib/authManager';
  import type { SignRequest } from '$lib/freshAdmin';
  import { signNip98AuthHeader } from '$lib/nip98';
  import { ndk, userPublickey } from '$lib/nostr';
  import FreshPeople from './FreshPeople.svelte';

  // On a page load the account is known before it can sign.
  let restored = false;
  onMount(async () => {
    await (await whenAuthManagerCreated()).whenRestored();
    restored = true;
  });

  // One at a time: some signers drop a second request while the first is open.
  let last: Promise<unknown> = Promise.resolve();
  const sign: SignRequest = (opts) => {
    const next = last.then(() => signNip98AuthHeader($ndk, opts));
    last = next.catch(() => {});
    return next;
  };
</script>

<svelte:head>
  <title>Who’s in Fresh — Admin</title>
  <meta name="robots" content="noindex" />
</svelte:head>

<div class="mx-auto max-w-3xl px-5 py-8" style="color: var(--color-text-primary)">
  <a href="/admin" class="text-sm text-caption">← Admin</a>
  <h1 class="mb-4 mt-3 text-2xl font-bold">Who’s in Fresh</h1>

  {#if $userPublickey === ADMIN_PUBKEY}
    {#if restored}
      <FreshPeople {sign} />
    {:else}
      <p role="status">Loading…</p>
    {/if}
  {:else if isAdmin($userPublickey)}
    <p>This account can’t change Fresh. Sign in with the main admin account.</p>
  {:else}
    <p>Sign in with the main admin account to use this page.</p>
  {/if}
</div>
