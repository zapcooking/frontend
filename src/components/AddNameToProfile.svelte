<script lang="ts">
  /**
   * The step after a zap.cooking name is saved: put it on the member's profile. It asks first
   * when the profile shows an address from another site, and only ever repeats this step.
   */
  import { onMount, tick } from 'svelte';
  import { ndk } from '$lib/nostr';
  import { lockedVaultPubkey } from '$lib/auth/lockedVault';
  import { NAME_LOCKED } from '$lib/nameWindow';
  import { addNameToProfile } from '$lib/nip05Service';
  import { profileFor } from '$lib/profileStore';
  import UnlockHere from './UnlockHere.svelte';

  export let pubkey: string;
  /** The whole address, as in seth@zap.cooking. */
  export let nip05: string;
  /** Begin at once, because they just chose this name. */
  export let start = false;
  /** What to say while it waits for a press. */
  export let invitation = '';
  export let step: 'idle' | 'adding' | 'ask' | 'kept' | 'failed' | 'added' | 'locked' = 'idle';

  let other = '';
  /** The step they pressed a button in while their passkey login was locked. */
  let pressedIn: typeof step = 'idle';
  let box: HTMLElement;

  $: locked = $lockedVaultPubkey === pubkey;
  // Unlocked: back to the same buttons. Nothing is sent until they press one again.
  $: if (step === 'locked' && !locked) void go(pressedIn);

  $: profile = profileFor(pubkey);
  $: alreadyThere =
    $profile.status === 'found' && $profile.profile.nip05?.trim().toLowerCase() === nip05;
  $: done = step === 'added' || (step === 'idle' && alreadyThere);

  /** The buttons change with each step, so keep the keyboard's place. */
  async function go(next: typeof step) {
    const wasHere = box?.contains(document.activeElement);
    step = next;
    await tick();
    if (wasHere) box?.focus();
  }

  async function add(agreedToReplace?: string) {
    pressedIn = step;
    if (locked) return void go('locked');
    void go('adding');
    const result = await addNameToProfile($ndk, pubkey, nip05, agreedToReplace);
    if (result.status === 'ask') other = result.other;
    // Right after the page opens, we may not have known yet that it's locked.
    void go(result.status === 'failed' && locked ? 'locked' : result.status);
  }

  onMount(() => {
    if (start) void add();
  });
</script>

<div class="add-name" bind:this={box} tabindex="-1">
  <div role="status">
    {#if done}
      <p>Your name is on your profile. Other Nostr apps can show it too.</p>
    {:else if step === 'adding'}
      <p>Adding…</p>
    {:else if step === 'locked'}
      <p>{NAME_LOCKED}</p>
    {:else if step === 'ask'}
      <p>Your profile shows {other}. Replace it with {nip05}?</p>
    {:else if step === 'kept'}
      <p>{nip05} is yours. Your profile still shows {other}.</p>
    {:else if step === 'failed'}
      <p>{nip05} is yours, but we couldn’t add it to your profile.</p>
    {:else if invitation}
      <p>{invitation}</p>
    {/if}
  </div>
  {#if done}
    <!-- Nothing left to press. -->
  {:else if step === 'idle'}
    <button type="button" on:click={() => add()}>Add to profile</button>
  {:else if step === 'locked'}
    <UnlockHere {pubkey} />
  {:else if step === 'failed'}
    <button type="button" on:click={() => add(other || undefined)}>Try again</button>
  {:else if step === 'ask'}
    <div class="choices">
      <button type="button" on:click={() => add(other)}>Replace</button>
      <button type="button" class="quiet" on:click={() => go('kept')}>Keep {other}</button>
    </div>
  {/if}
</div>

<style>
  .add-name {
    font-size: 0.9375rem;
    line-height: 1.5;
    color: var(--color-text-secondary);
  }

  .add-name:focus {
    outline: none;
  }

  p {
    margin: 0;
    overflow-wrap: anywhere;
  }

  .choices {
    display: inline-flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 0 0.5rem;
  }

  button {
    min-height: 44px;
    max-width: 100%;
    margin-top: 0.75rem;
    padding: 0.5rem 1.25rem;
    border: 1px solid transparent;
    border-radius: 0.75rem;
    background: var(--color-action);
    color: var(--color-on-action);
    font-weight: 700;
    overflow-wrap: anywhere;
    cursor: pointer;
  }

  button:hover {
    background: var(--color-action-hover);
  }

  .quiet {
    border-color: var(--color-input-border);
    background: var(--color-bg-primary);
    color: var(--color-text-primary);
  }

  .quiet:hover {
    background: var(--color-input-bg);
  }

  button:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 2px;
  }
</style>
