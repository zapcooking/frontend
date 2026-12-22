<script lang="ts">
  /**
   * Report a post: the post and its author, one reason, an optional note. Used
   * by every feed. It goes to the reporter's own relays and the app's; Fresh's
   * feed relay isn't told. "Also mute" (off by default, every time the dialog
   * opens) mutes the author with the app's usual mute.
   *
   * Everything is done as the account that opened it, or not at all.
   */
  import { createEventDispatcher, onDestroy } from 'svelte';
  import { get } from 'svelte/store';
  import { ndk, userPublickey } from '$lib/nostr';
  import { setPubkeyMuted } from '$lib/muteToggle';
  import {
    sendReport,
    REPORT_TYPES,
    REPORT_ALSO_MUTE_DEFAULT,
    type ReportType
  } from '$lib/freshFeed/social';
  import type { RelayEvent } from '$lib/freshFeed/relay';
  import { reportRelays } from '$lib/postRelays';
  import type { NostrEvent } from '$lib/relayCollect';
  import { showToast } from '$lib/toast';
  import Modal from './Modal.svelte';

  export let open = false;
  export let post: RelayEvent | null = null;

  // `submitting` fires as the report is sent, before it settles, so a caller
  // can also file it elsewhere (Plated sends it to the site moderation queue)
  // without that path depending on the relay one.
  const dispatch = createEventDispatcher<{
    reported: RelayEvent;
    submitting: { post: RelayEvent; type: ReportType; note: string };
  }>();

  let type: ReportType = 'spam';
  let note = '';
  let alsoMute = REPORT_ALSO_MUTE_DEFAULT;
  let busy = false;
  let error = '';
  let account = '';
  let gone = false;
  /** A report no relay confirmed. Sent again as it is, unless it was changed. */
  let unconfirmed: { about: string; event: NostrEvent } | null = null;

  // Each report starts from the defaults.
  $: if (open) start();
  $: if (open && $userPublickey !== account) open = false;

  function start() {
    error = '';
    alsoMute = REPORT_ALSO_MUTE_DEFAULT;
    account = get(userPublickey);
  }

  async function submit() {
    if (!post || busy || !account) return;
    const target = post;
    const by = account;
    const mute = alsoMute;
    const about = JSON.stringify([by, target.id, type, note.trim()]);
    busy = true;
    error = '';
    dispatch('submitting', { post: target, type, note });
    const signer = $ndk.signer;
    const relays = await reportRelays(by).catch(() => null);
    if (!relays) {
      busy = false;
      error = "Your report wasn't sent. Please try again.";
      return;
    }
    const result = await sendReport(
      target,
      type,
      note,
      {
        account: by,
        signer,
        currentAccount: () => get(userPublickey),
        relays,
        graceMs: 1500
      },
      unconfirmed?.about === about ? unconfirmed.event : undefined
    );
    busy = false;
    if (result.status === 'sent') {
      unconfirmed = null;
      note = '';
      open = false;
      showToast('success', 'Report sent.');
      dispatch('reported', target);
      if (mute) await muteAuthor(by, target.pubkey);
      return;
    }
    if (result.status === 'stopped') {
      open = false;
      return;
    }
    if (result.status === 'unconfirmed') unconfirmed = { about, event: result.signed };
    error =
      result.status === 'unconfirmed'
        ? "We couldn't confirm that your report was sent. Please try again."
        : "Your report wasn't sent. Please try again.";
    if (gone) showToast('error', error);
  }

  /** The report is out already, so what happens here is said separately. */
  async function muteAuthor(by: string, author: string) {
    if (get(userPublickey) !== by) {
      showToast('error', "Report sent, but this person wasn't muted: you switched accounts.", 8000);
      return;
    }
    try {
      await setPubkeyMuted(by, author, true);
      showToast('success', 'Report sent and person muted.');
    } catch (err) {
      console.error('Mute after report failed:', err);
      showToast(
        'error',
        "Report sent, but your mute wasn't saved to your account. This person is only hidden on this device.",
        8000
      );
    }
  }

  onDestroy(() => (gone = true));
</script>

<Modal bind:open compact locked={busy}>
  <h1 slot="title">Report post</h1>
  <form class="flex flex-col gap-4" on:submit|preventDefault={submit}>
    <fieldset class="flex flex-col gap-2">
      <legend class="text-sm mb-2" style="color: var(--color-caption)">What's wrong with it?</legend
      >
      {#each REPORT_TYPES as t}
        <label class="flex items-center gap-2 text-sm" style="color: var(--color-text-primary)">
          <input type="radio" bind:group={type} value={t.value} />
          {t.label}
        </label>
      {/each}
    </fieldset>
    <textarea
      bind:value={note}
      rows="2"
      maxlength="500"
      placeholder="Add details (optional)"
      class="w-full px-3 py-2 rounded-lg text-sm"
      style="background-color: var(--color-input-bg); color: var(--color-text-primary); border: 1px solid var(--color-input-border);"
    ></textarea>
    <label class="flex items-center gap-2 text-sm" style="color: var(--color-text-primary)">
      <input type="checkbox" bind:checked={alsoMute} />
      Also mute this person
    </label>
    <p class="text-xs" style="color: var(--color-caption)">
      Reports are public. Anyone can see that you reported this post, and what you chose and wrote
      here.
    </p>
    {#if error}
      <p class="text-sm text-red-500" role="alert">{error}</p>
    {/if}
    <div class="flex justify-end gap-2">
      <button
        type="button"
        class="px-4 py-2 rounded-lg text-sm bg-input hover:bg-accent-gray"
        style="color: var(--color-text-primary)"
        on:click={() => (open = false)}>Cancel</button
      >
      <button
        type="submit"
        disabled={busy}
        class="px-4 py-2 rounded-lg text-sm bg-action text-on-action disabled:opacity-50"
      >
        {busy ? 'Sending…' : 'Report'}
      </button>
    </div>
  </form>
</Modal>
