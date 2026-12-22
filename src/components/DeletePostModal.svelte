<script lang="ts">
  /**
   * Delete one of your own posts, after asking. It stays up until a relay
   * confirms ($lib/eventDeletion), then goes everywhere ($lib/deletedPosts).
   *
   * The feed can take this dialog away with the card while the request is being
   * sent. What comes back is then said in a toast.
   */
  import { onDestroy } from 'svelte';
  import { get } from 'svelte/store';
  import type { NDKEvent } from '@nostr-dev-kit/ndk';
  import { ndk, userPublickey } from '$lib/nostr';
  import { deleteEvents } from '$lib/eventDeletion';
  import { markPostDeleted } from '$lib/deletedPosts';
  import { deletionRelays } from '$lib/postRelays';
  import type { NostrEvent } from '$lib/relayCollect';
  import { showToast } from '$lib/toast';
  import Button from './Button.svelte';
  import Modal from './Modal.svelte';

  export let event: NDKEvent;
  export let open = false;

  /** Who opened it: only they can delete, whoever is signed in later. */
  const account = $userPublickey;
  let signed: NostrEvent | undefined;
  let deleting = false;
  let error = '';
  let gone = false;

  $: if ($userPublickey !== account) open = false;

  async function confirm() {
    if (deleting) return;
    deleting = true;
    error = '';
    const target = event;
    const signer = $ndk.signer;
    const relays = await deletionRelays(target, account).catch(() => null);
    if (!relays) {
      deleting = false;
      error = "Your post wasn't deleted. Try again.";
      return;
    }
    const result = await deleteEvents(
      [target.rawEvent() as NostrEvent],
      {
        account,
        signer,
        currentAccount: () => get(userPublickey),
        relays,
        graceMs: 1500
      },
      signed
    );
    deleting = false;
    if (result.status === 'deleted') {
      showToast('success', 'Post deleted.');
      open = false;
      markPostDeleted(target.id);
      return;
    }
    if (result.status === 'stopped') {
      open = false;
      return;
    }
    if (result.status === 'unconfirmed') signed = result.signed;
    error =
      result.status === 'unconfirmed'
        ? "We couldn't confirm that your post was deleted. It may still be up. Try again."
        : "Your post wasn't deleted.";
    if (gone) showToast('error', error);
  }

  onDestroy(() => (gone = true));
</script>

<Modal {open} cleanup={() => (open = false)} locked={deleting} compact autoHeight>
  <span slot="title">Delete this post?</span>
  <div class="flex flex-col gap-4">
    <p class="text-sm" style="color: var(--color-text-primary)">
      It will be removed from Zap Cooking. Some apps and relays may keep a copy, and photos or
      videos stay on the server they were uploaded to.
    </p>
    {#if error}<p class="text-sm text-red-500" role="alert">{error}</p>{/if}
    <div class="flex justify-end gap-2">
      <Button variant="secondary" disabled={deleting} on:click={() => (open = false)}>Cancel</Button
      >
      <button
        type="button"
        class="rounded-full px-4 py-2.5 font-semibold text-white whitespace-nowrap disabled:opacity-60"
        style="background-color: #dc2626;"
        disabled={deleting}
        on:click={confirm}
      >
        {deleting ? 'Deleting...' : signed ? 'Try again' : 'Delete'}
      </button>
    </div>
  </div>
</Modal>
