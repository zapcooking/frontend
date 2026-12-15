<script lang="ts">
  /**
   * Global NIP-56 (kind 1984) report modal for any Nostr event or profile.
   * Reuses REPORT_TYPES from $lib/freshFeed/social and optionally mutes the author.
   */
  import { createEventDispatcher } from 'svelte';
  import { ndk, userPublickey } from '$lib/nostr';
  import { NDKEvent } from '@nostr-dev-kit/ndk';
  import { setPubkeyMuted } from '$lib/muteToggle';
  import {
    REPORT_TYPES,
    REPORT_ALSO_MUTE_DEFAULT,
    type ReportType
  } from '$lib/freshFeed/social';
  import { showToast } from '$lib/toast';
  import Modal from './Modal.svelte';

  export let open = false;
  /** Optional event being reported; omit to report a profile pubkey directly. */
  export let event: { id: string; pubkey: string } | null = null;
  /** Pubkey of the reported account (defaults to event.pubkey). */
  export let targetPubkey = '';

  const dispatch = createEventDispatcher<{ reported: { eventId?: string; pubkey: string; type: ReportType } }>();

  let type: ReportType = 'spam';
  let note = '';
  let alsoMute = REPORT_ALSO_MUTE_DEFAULT;
  let busy = false;
  let error = '';

  $: effectivePubkey = targetPubkey || event?.pubkey || '';

  $: if (open) {
    error = '';
    alsoMute = REPORT_ALSO_MUTE_DEFAULT;
  }

  async function submit() {
    if (!effectivePubkey || busy || !$userPublickey || !$ndk.signer) return;
    busy = true;
    error = '';
    try {
      const tags: string[][] = [];
      if (event?.id) {
        tags.push(['e', event.id, type]);
      }
      tags.push(['p', effectivePubkey, type]);

      const report = new NDKEvent($ndk);
      report.kind = 1984;
      report.content = note.trim();
      report.tags = tags;
      await report.sign();
      await report.publish();

      if (alsoMute) {
        try {
          await setPubkeyMuted($userPublickey, effectivePubkey, true);
        } catch (err) {
          console.error('[ReportEventModal] Mute after report failed:', err);
        }
      }

      showToast('info', event?.id ? 'Report published (NIP-56)' : 'Profile report published (NIP-56)');
      dispatch('reported', { eventId: event?.id, pubkey: effectivePubkey, type });
      note = '';
      open = false;
    } catch (err) {
      console.error('[ReportEventModal] Report failed:', err);
      error = "Couldn't publish report. Please try again.";
    } finally {
      busy = false;
    }
  }
</script>

<Modal bind:open compact>
  <h1 slot="title">{event?.id ? 'Report note' : 'Report profile'}</h1>
  <form class="flex flex-col gap-4" on:submit|preventDefault={submit}>
    <fieldset class="flex flex-col gap-2">
      <legend class="text-sm mb-2" style="color: var(--color-caption)">What's wrong with it?</legend>
      {#each REPORT_TYPES as t}
        <label class="flex items-center gap-2 text-sm cursor-pointer" style="color: var(--color-text-primary)">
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
    <label class="flex items-center gap-2 text-sm cursor-pointer" style="color: var(--color-text-primary)">
      <input type="checkbox" bind:checked={alsoMute} />
      Also mute this person
    </label>
    <p class="text-xs" style="color: var(--color-caption)">
      Reports are public Nostr events (NIP-56 kind 1984) published to your relays.
    </p>
    {#if error}
      <p class="text-sm text-red-500" role="alert">{error}</p>
    {/if}
    <div class="flex justify-end gap-2">
      <button
        type="button"
        class="px-4 py-2 rounded-lg text-sm bg-input hover:bg-accent-gray"
        style="color: var(--color-text-primary)"
        on:click={() => (open = false)}
      >
        Cancel
      </button>
      <button
        type="submit"
        disabled={busy}
        class="px-4 py-2 rounded-lg text-sm bg-red-600 hover:bg-red-700 text-white disabled:opacity-50"
      >
        {busy ? 'Sending…' : 'Report'}
      </button>
    </div>
  </form>
</Modal>
