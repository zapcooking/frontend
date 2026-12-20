<script lang="ts">
  /**
   * Delete a Bite, after asking. The clip stays up until a relay confirms: the
   * page hears `deleted`, with the clip and its copies, only then.
   */
  import { createEventDispatcher } from 'svelte';
  import { get } from 'svelte/store';
  import { ndk } from '$lib/nostr';
  import { draftOwner } from '$lib/draftOwner';
  import type { NostrEvent } from '$lib/relayCollect';
  import { savedBiteDraft } from '$lib/bites/composerStore';
  import { loadBiteDraft, saveBiteDraft } from '$lib/bites/draft';
  import { deletionRelays, draftAfter, findCopies, type Doomed } from '$lib/bites/remove';
  import { clipKey } from '$lib/bites/rules';
  import { deleteEvents } from '$lib/eventDeletion';
  import { showToast } from '$lib/toast';
  import Button from '../Button.svelte';
  import Modal from '../Modal.svelte';

  export let open = false;
  export let clip: NostrEvent | null = null;
  export let relays: string[] = [];

  const dispatch = createEventDispatcher<{ deleted: { keys: string[] } }>();

  let asked: NostrEvent | null = null;
  let owner = '';
  let doomed: Doomed | null = null;
  let signed: NostrEvent | undefined;
  let deleting = false;
  let error = '';

  $: follow(open, clip, $draftOwner);

  function follow(shown: boolean, target: NostrEvent | null, account: string) {
    if (!shown || !target) asked = null;
    else if (asked !== target) void look(target);
    // Another account: it has nothing to do with this clip.
    else if (account !== owner) open = false;
  }

  async function look(target: NostrEvent) {
    asked = target;
    owner = get(draftOwner);
    doomed = null;
    signed = undefined;
    error = '';
    const found = await findCopies(target, relays);
    if (asked === target) doomed = found;
  }

  async function confirm() {
    if (!doomed || deleting) return;
    const target = doomed;
    const by = owner;
    deleting = true;
    error = '';
    const result = await deleteEvents(
      target.events,
      {
        account: by,
        signer: $ndk.signer,
        currentAccount: () => get(draftOwner),
        relays: deletionRelays(relays)
      },
      signed
    );
    deleting = false;
    if (result.status === 'deleted') {
      const draft = loadBiteDraft(by);
      const next = draftAfter(target, draft);
      if (next !== draft) {
        saveBiteDraft(by, next);
        if (get(draftOwner) === by) savedBiteDraft.set(!!next);
      }
      showToast(
        'success',
        result.everywhere
          ? 'Bite deleted.'
          : "Bite deleted. Some servers haven't confirmed, so it may still show in other apps."
      );
      open = false;
      dispatch('deleted', { keys: [...new Set(target.events.map(clipKey))] });
    } else if (result.status === 'unconfirmed') {
      signed = result.signed;
      error = "We couldn't confirm that your Bite was deleted. It may still be up. Try again.";
    } else if (result.status === 'not-signed') error = "Your Bite wasn't deleted.";
  }
</script>

{#if open}
  <Modal open cleanup={() => (open = false)} locked={deleting} compact autoHeight>
    <span slot="title">Delete this Bite?</span>
    <div class="flex flex-col gap-4">
      <p class="text-sm" style="color: var(--color-text-primary)">
        It will be removed from Bites. Copies may still show in other apps, and the video file stays
        on the server it was uploaded to.
        {#if doomed?.others}
          This also deletes {doomed.others} other {doomed.others === 1 ? 'post' : 'posts'} of the same
          video.
        {/if}
      </p>
      {#if error}<p class="text-sm text-red-500" role="alert">{error}</p>{/if}
      <div class="flex justify-end gap-2">
        <Button variant="secondary" disabled={deleting} on:click={() => (open = false)}>
          Cancel
        </Button>
        <button
          type="button"
          class="rounded-full px-4 py-2.5 font-semibold text-white whitespace-nowrap disabled:opacity-60"
          style="background-color: #dc2626;"
          disabled={!doomed || deleting}
          on:click={confirm}
        >
          {deleting ? 'Deleting...' : signed ? 'Try again' : 'Delete'}
        </button>
      </div>
    </div>
  </Modal>
{/if}
