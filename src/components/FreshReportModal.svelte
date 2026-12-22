<script lang="ts">
  /**
   * Report a post: one reason and an optional note. Used by every feed. It goes
   * to our review page and, publicly, to the reporter's own relays and the
   * app's; Fresh's feed relay isn't told. "Child safety" and "Illegal content"
   * go to our review page alone ($lib/postReport), and then the post is hidden on
   * this device.
   *
   * "Also mute" (off by default, every time the dialog opens) mutes the author
   * with the app's usual mute. It isn't offered with a private report: muting
   * publishes the reporter's mute list, right after they reported.
   *
   * Everything is done as the account that opened it, or not at all.
   */
  import { createEventDispatcher, onDestroy } from 'svelte';
  import { get } from 'svelte/store';
  import { ndk, userPublickey } from '$lib/nostr';
  import { setPubkeyMuted } from '$lib/muteToggle';
  import {
    isPrivateReport,
    sendReport,
    REPORT_TYPES,
    REPORT_ALSO_MUTE_DEFAULT,
    type PublicReportType,
    type ReportType
  } from '$lib/freshFeed/social';
  import type { RelayEvent } from '$lib/freshFeed/relay';
  import {
    reportDone,
    reportProblem,
    reportReached,
    sendPostReport,
    type ReportProgress
  } from '$lib/postReport';
  import { reportRelays } from '$lib/postRelays';
  import { markPostReported } from '$lib/deletedPosts';
  import { submitReadsReport } from '$lib/reads/moderationClient';
  import { CHILD_SAFETY_ADVICE } from '$lib/reads/reportReason';
  import { showToast } from '$lib/toast';
  import Modal from './Modal.svelte';

  export let open = false;
  export let post: RelayEvent | null = null;
  /** What our review page is told besides the reason; the note alone by default. */
  export let details: ((type: PublicReportType, note: string) => string) | undefined = undefined;

  /** Fires once per report, as soon as someone has it. */
  const dispatch = createEventDispatcher<{ reported: RelayEvent }>();

  let type: ReportType = 'spam';
  let note = '';
  let alsoMute = REPORT_ALSO_MUTE_DEFAULT;
  let busy = false;
  let error = '';
  let account = '';
  let gone = false;
  let started = false;
  let startedFor = '';
  /** What got through so far. A retry sends only the rest. */
  let progress: ReportProgress | null = null;
  /** Half of it is out, or may be, so what it says can't change any more. */
  let fixed = false;

  // One statement for both. As two, Svelte runs the one that sets `open` first,
  // before `start` has noted the account, and the dialog closes as it opens.
  $: follow(open, $userPublickey);

  function follow(isOpen: boolean, pubkey: string) {
    if (isOpen && !started) {
      started = true;
      start();
    } else if (!isOpen || pubkey !== account) {
      started = false;
      open = false;
    }
  }

  /** Each report starts from the defaults. */
  function start() {
    error = '';
    fixed = false;
    alsoMute = REPORT_ALSO_MUTE_DEFAULT;
    account = get(userPublickey);
    if (post?.id !== startedFor) {
      startedFor = post?.id ?? '';
      type = 'spam';
      note = '';
    }
  }

  async function submit() {
    if (!post || busy || !account) return;
    const target = post;
    const by = account;
    const priv = isPrivateReport(type);
    const mute = alsoMute && !priv;
    const signer = $ndk.signer;
    const before = progress;
    busy = true;
    error = '';
    const now = await sendPostReport(
      { account: by, post: target, type, note },
      {
        save: submitReadsReport,
        details,
        publish: async (publicType, signed) =>
          sendReport(
            target,
            publicType,
            note,
            {
              account: by,
              signer,
              currentAccount: () => get(userPublickey),
              relays: await reportRelays(by),
              graceMs: 1500
            },
            signed
          )
      },
      before
    );
    progress = now;
    busy = false;
    const first = !(before?.about === now.about && reportReached(before));

    if (reportDone(now)) {
      note = '';
      open = false;
      showToast('success', priv ? 'Report sent to Zap Cooking.' : 'Report sent.');
      if (first) dispatch('reported', target);
      // Last: this can take the post, and this dialog with it, off the page.
      if (priv) markPostReported(target.id);
      if (mute) await muteAuthor(by, target.pubkey);
      return;
    }
    if (reportReached(now) && first) dispatch('reported', target);
    if (now.published === 'stopped') {
      open = false;
      showToast('error', "You switched accounts, so your public report wasn't sent.");
      return;
    }
    fixed = reportReached(now) || now.published === 'unconfirmed';
    error = reportProblem(now) + (mute ? " This person hasn't been muted yet." : '');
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
    <fieldset class="flex flex-col gap-2" disabled={busy || fixed}>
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
      disabled={busy || fixed}
      maxlength="500"
      placeholder="Add details (optional)"
      class="w-full px-3 py-2 rounded-lg text-sm"
      style="background-color: var(--color-input-bg); color: var(--color-text-primary); border: 1px solid var(--color-input-border);"
    ></textarea>
    <!-- Asked of `type` here, not kept in a `$:`: opening for another post resets `type`,
         and a kept answer would still be the last post's. -->
    {#if !isPrivateReport(type)}
      <label class="flex items-center gap-2 text-sm" style="color: var(--color-text-primary)">
        <input type="checkbox" bind:checked={alsoMute} />
        Also mute this person
      </label>
    {/if}
    <p class="text-xs" style="color: var(--color-caption)" aria-live="polite">
      {#if isPrivateReport(type)}
        This report is private. It goes only to Zap Cooking, and this post will be hidden for you.
      {:else}
        This report goes to Zap Cooking, and it's also public. Anyone can see that you reported this
        post, and what you chose and wrote here.
      {/if}
    </p>
    {#if type === 'child_safety'}
      {#each CHILD_SAFETY_ADVICE as line}
        <p class="text-sm" style="color: var(--color-text-primary)">{line}</p>
      {/each}
    {/if}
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
        {busy ? 'Sending…' : error ? 'Try again' : 'Report'}
      </button>
    </div>
  </form>
</Modal>
