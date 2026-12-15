<script lang="ts">
  import { createEventDispatcher } from 'svelte';
  import { profileFor, nameLabelFor } from '$lib/profileStore';
  import { verifyNip05, formatNip05Display } from '$lib/nip05Verify';
  import SealCheckIcon from 'phosphor-svelte/lib/SealCheck';
  import NameLabel from './NameLabel.svelte';

  export let pubkey: string;
  export let className: string = '';
  // Set false when the name is purely informational (no click behavior) so we
  // don't render a keyboard-focusable button that does nothing.
  export let interactive: boolean = true;
  export let showNip05Badge: boolean = true;

  const dispatch = createEventDispatcher();

  // Same rules as AuthorName ($lib/profileStore): a skeleton while the
  // profile resolves, the name whenever it arrives (no remount needed),
  // the anon pool name only for a confirmed miss, and a short npub when
  // relays never answered. No pubkey yet (e.g. /user while the slug
  // resolves) is still loading, not an anonymous author (nameLabelFor).
  $: profileState = pubkey ? profileFor(pubkey) : null;
  $: resolvedProfile = profileState ? $profileState : null;
  $: label = nameLabelFor(pubkey, resolvedProfile);

  let nip05Verified = false;
  let checkedNip05Key = '';

  $: {
    const nip05 = resolvedProfile?.status === 'found' ? resolvedProfile.profile?.nip05 : undefined;
    const key = nip05 && pubkey ? `${nip05}::${pubkey}` : '';
    if (!showNip05Badge || !key) {
      nip05Verified = false;
      checkedNip05Key = '';
    } else if (key !== checkedNip05Key) {
      checkedNip05Key = key;
      nip05Verified = false;
      const targetKey = key;
      void verifyNip05(nip05, pubkey).then((ok) => {
        if (checkedNip05Key === targetKey) nip05Verified = ok;
      });
    }
  }

  $: nip05Title =
    resolvedProfile?.status === 'found'
      ? formatNip05Display(resolvedProfile.profile?.nip05)
      : '';
</script>

{#if interactive}
  <span
    class="name name--interactive inline-flex items-center gap-1 {className}"
    on:click={() => dispatch('click')}
    role="button"
    tabindex="0"
    on:keydown={(e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        dispatch('click');
      }
    }}
  >
    <NameLabel {label} />
    {#if nip05Verified}
      <span
        class="inline-flex items-center shrink-0"
        style="color: var(--color-primary);"
        title={`Verified NIP-05: ${nip05Title}`}
        aria-label="Verified NIP-05"
      >
        <SealCheckIcon size={14} weight="fill" />
      </span>
    {/if}
  </span>
{:else}
  <span class="name inline-flex items-center gap-1 {className}">
    <NameLabel {label} />
    {#if nip05Verified}
      <span
        class="inline-flex items-center shrink-0"
        style="color: var(--color-primary);"
        title={`Verified NIP-05: ${nip05Title}`}
        aria-label="Verified NIP-05"
      >
        <SealCheckIcon size={14} weight="fill" />
      </span>
    {/if}
  </span>
{/if}

<style>
  .name--interactive {
    cursor: pointer;
    transition: color 0.2s ease;
  }

  .name--interactive:hover {
    color: var(--color-primary);
  }

  .name--interactive:focus {
    outline: 2px solid var(--color-primary);
    outline-offset: 2px;
    border-radius: 2px;
  }
</style>
