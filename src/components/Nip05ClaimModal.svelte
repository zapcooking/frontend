<script lang="ts">
  import { createEventDispatcher, tick } from 'svelte';
  import { fade, fly } from 'svelte/transition';
  import XIcon from 'phosphor-svelte/lib/X';
  import CheckCircleIcon from 'phosphor-svelte/lib/CheckCircle';
  import SealCheckIcon from 'phosphor-svelte/lib/SealCheck';
  import { dialogFocus } from '$lib/actions/dialogFocus';
  import { lockedVaultPubkey } from '$lib/auth/lockedVault';
  import { checkUsername, claimNip05, validateUsername, type NameTier } from '$lib/nip05Service';
  import {
    NAME_ALREADY_YOURS,
    NAME_LOCKED,
    NAME_NOT_CHECKED,
    NAME_NOT_SAVED,
    NAME_TAKEN,
    nameProblem,
    saveProblem
  } from '$lib/nameWindow';
  import AddNameToProfile from './AddNameToProfile.svelte';
  import UnlockHere from './UnlockHere.svelte';

  export let open: boolean = false;
  export let pubkey: string;
  export let tier: NameTier;
  export let currentNip05: string | null = null; // If user already has a NIP-05
  export let skipProfileUpdate: boolean = false; // If true, only claim without updating Nostr profile

  const dispatch = createEventDispatcher();

  let username = '';
  let isChecking = false;
  let isClaiming = false;
  let isAvailable = false;
  let error = '';
  let success = false;
  let claimedNip05 = '';
  /** A save got no answer, so we can't say which name they have. */
  let unsure = false;
  /** The names in saves that got no answer. One may be theirs, so a check would say it's taken. */
  const unanswered = new Set<string>();
  let doneHeading: HTMLElement;
  let chooseButton: HTMLElement;

  const PLANS: Record<NameTier, string> = {
    cook_plus: 'Cook+ membership',
    pro_kitchen: 'Pro Kitchen membership',
    founders: 'Founders Club membership',
    lifetime: 'membership'
  };

  $: {
    if (open) {
      // Reset state when modal opens
      username = '';
      isChecking = false;
      isClaiming = false;
      isAvailable = false;
      error = '';
      success = false;
      claimedNip05 = '';
      unsure = false;
    }
  }

  $: locked = $lockedVaultPubkey === pubkey;
  $: if (error === NAME_LOCKED && !locked) void unlocked();

  /** The name they typed is still there. Nothing is sent until they press the button again. */
  async function unlocked() {
    error = '';
    await tick();
    // The unlock button had the keyboard's place, and it's gone.
    if (document.activeElement === document.body) chooseButton?.focus();
  }

  async function handleUsernameInput() {
    error = '';
    isAvailable = false;
    
    isChecking = false;

    if (!username.trim()) {
      return;
    }

    const validation = validateUsername(username);
    if (!validation.valid) {
      error = nameProblem(validation.error);
      return;
    }

    if (`${username.trim().toLowerCase()}@zap.cooking` === currentNip05 && !unsure) {
      error = NAME_ALREADY_YOURS;
      return;
    }

    if (unanswered.has(username.trim().toLowerCase())) {
      isAvailable = true;
      error = NAME_NOT_SAVED;
      return;
    }

    await check();
  }

  async function check() {
    error = '';
    isChecking = true;
    const asked = username;
    const answer = await checkUsername(asked.trim().toLowerCase());
    // They kept typing: this answer is about another name.
    if (asked !== username) return;
    isChecking = false;
    isAvailable = answer === 'free';
    if (answer === 'taken') error = NAME_TAKEN;
    if (answer === 'unknown') error = NAME_NOT_CHECKED;
  }

  async function handleClaim() {
    if (!username.trim() || !isAvailable) return;

    const validation = validateUsername(username);
    if (!validation.valid) {
      error = nameProblem(validation.error);
      return;
    }

    if (locked) {
      error = NAME_LOCKED;
      return;
    }

    isClaiming = true;
    error = '';

    try {
      const result = await claimNip05(username.trim().toLowerCase(), pubkey, tier);

      if (!result.success) {
        error = saveProblem(result, unsure ? null : currentNip05);
        const name = username.trim().toLowerCase();
        if (error === NAME_TAKEN) {
          isAvailable = false; // Taken after we checked.
          unanswered.delete(name);
        }
        if (result.refused === false) {
          unsure = true;
          unanswered.add(name);
        }
        return;
      }

      claimedNip05 = result.nip05 || '';
      success = true;
      unanswered.clear();
      // The name is theirs now, whatever happens to the profile.
      dispatch('claimed', { nip05: claimedNip05 });
      await tick();
      doneHeading?.focus();
    } catch (err) {
      error = NAME_NOT_SAVED;
      console.error(err);
    } finally {
      isClaiming = false;
    }
  }

  function handleSkip() {
    dispatch('skipped');
    open = false;
  }

  function handleClose() {
    if (!success) dispatch('skipped');
    open = false;
  }

  function handleKeydown(e: KeyboardEvent) {
    if (open && e.key === 'Escape') {
      handleClose();
    }
  }
</script>

<svelte:window on:keydown={handleKeydown} />

{#if open}
  <!-- Backdrop -->
  <div
    class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm"
    transition:fade={{ duration: 200 }}
    on:click|self={handleClose}
    role="presentation"
  >
    <!-- Modal -->
    <div
      use:dialogFocus
      role="dialog"
      aria-modal="true"
      aria-labelledby="name-window-heading"
      tabindex="-1"
      class="relative w-full max-w-md max-h-full overflow-y-auto focus:outline-none bg-[var(--color-bg-primary)] dark:bg-[var(--color-bg-primary)] rounded-2xl shadow-2xl"
      transition:fly={{ y: 20, duration: 300 }}
    >
      <!-- Close Button -->
      {#if !success}
        <button
          type="button"
          on:click={handleClose}
          class="absolute top-4 right-4 z-10 p-2 rounded-full text-[var(--color-caption)] hover:text-[var(--color-text-secondary)] dark:text-[var(--color-caption)] dark:hover:text-[var(--color-text-primary)] hover:bg-[var(--color-input-bg)] dark:hover:bg-[var(--color-input-bg)] transition-colors"
          aria-label="Close modal"
        >
          <XIcon size={24} />
        </button>
      {/if}

      <div class="p-6 sm:p-8">
        {#if !success}
          <!-- Claim Form -->
          <div class="text-center mb-6">
            <div class="w-16 h-16 rounded-full bg-primary/10 dark:bg-primary/10 flex items-center justify-center mx-auto mb-4">
              <SealCheckIcon size={32} weight="fill" class="text-primary" />
            </div>
            <h2
              id="name-window-heading"
              class="text-2xl font-bold !text-[var(--color-text-primary)] mb-2"
            >
              {currentNip05 ? 'Change your zap.cooking name' : 'Choose your zap.cooking name'}
            </h2>
            <p class="text-[var(--color-text-secondary)] dark:text-[var(--color-caption)]">
              {#if currentNip05}
                {currentNip05} will stop working, and so will links that use it. Nobody else can take it.
              {:else}
                Your name comes with your {PLANS[tier]}.
              {/if}
            </p>
          </div>

          <div class="space-y-4">
            <!-- Username Input -->
            <div>
              <label for="nip05-username" class="block text-sm font-medium text-[var(--color-text-secondary)] dark:text-[var(--color-text-secondary)] mb-2">
                Your name
              </label>
              <div class="relative">
                <input
                  id="nip05-username"
                  type="text"
                  bind:value={username}
                  on:input={handleUsernameInput}
                  placeholder="yourname"
                  autocapitalize="none"
                  autocorrect="off"
                  autocomplete="off"
                  spellcheck="false"
                  aria-describedby="nip05-username-rules"
                  class="w-full px-4 py-3 pr-24 bg-[var(--color-input-bg)] dark:bg-[var(--color-input-bg)] border-2 rounded-xl focus:outline-none focus:ring-2 focus:ring-primary {error && !isChecking ? 'border-red-300 dark:border-red-700' : isAvailable ? 'border-green-300 dark:border-green-700' : 'border-[var(--color-input-border)] dark:border-[var(--color-input-border)]'} text-[var(--color-text-primary)] dark:text-[var(--color-text-primary)]"
                  disabled={isClaiming}
                />
                <span class="absolute right-4 top-1/2 -translate-y-1/2 text-[var(--color-caption)] dark:text-[var(--color-caption)]">
                  @zap.cooking
                </span>
              </div>
              
              <div role="status">
                {#if isChecking}
                  <p class="mt-2 text-sm text-[var(--color-caption)]">Checking availability...</p>
                {:else if error}
                  <p class="mt-2 text-sm text-red-600 dark:text-red-400">{error}</p>
                {:else if username.trim() && isAvailable}
                  <p class="mt-2 text-sm text-green-600 dark:text-green-400 flex items-center gap-1">
                    <CheckCircleIcon size={16} weight="fill" />
                    Available!
                  </p>
                {/if}
              </div>
              {#if error === NAME_LOCKED}
                <UnlockHere {pubkey} />
              {/if}
              {#if error === NAME_NOT_CHECKED}
                <button
                  type="button"
                  on:click={check}
                  class="min-h-11 px-1 text-sm font-semibold underline text-[var(--color-text-primary)]"
                >
                  Check again
                </button>
              {/if}
              
              <p
                id="nip05-username-rules"
                class="mt-2 text-xs text-[var(--color-caption)] dark:text-[var(--color-caption)]"
              >
                3-20 characters, letters, numbers, and underscores only
              </p>
            </div>

            <!-- Action Buttons -->
            <div class="flex gap-3 pt-2">
              <button
                type="button"
                on:click={handleSkip}
                class="flex-1 px-4 py-3 rounded-xl font-semibold text-[var(--color-text-secondary)] dark:text-[var(--color-text-secondary)] bg-[var(--color-input-bg)] dark:bg-[var(--color-input-bg)] hover:bg-[var(--color-hover-bg)] dark:hover:bg-[var(--color-hover-bg)] transition-colors"
                disabled={isClaiming}
              >
                Not now
              </button>
              <button
                type="button"
                bind:this={chooseButton}
                on:click={handleClaim}
                disabled={!isAvailable || isClaiming || !username.trim()}
                class="flex-1 px-4 py-3 rounded-xl font-semibold text-on-action bg-action hover:bg-action-hover disabled:bg-[var(--color-light-accent-gray,var(--color-gray-300))] disabled:text-[var(--color-caption)] disabled:cursor-not-allowed transition-colors"
              >
                {#if isClaiming}
                  <span class="flex items-center justify-center gap-2">
                    <svg class="animate-spin h-5 w-5" viewBox="0 0 24 24">
                      <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4" fill="none"></circle>
                      <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                    </svg>
                    Saving…
                  </span>
                {:else}
                  Choose this name
                {/if}
              </button>
            </div>
          </div>
        {:else}
          <!-- Success State -->
          <div class="text-center">
            <div class="w-16 h-16 rounded-full bg-green-100 dark:bg-green-900/50 flex items-center justify-center mx-auto mb-4">
              <CheckCircleIcon size={32} weight="fill" class="text-green-500" />
            </div>
            <h2
              id="name-window-heading"
              bind:this={doneHeading}
              tabindex="-1"
              class="text-2xl font-bold !text-[var(--color-text-primary)] mb-2 focus:outline-none"
            >
              Your name is set
            </h2>
            <p class="text-lg text-[var(--color-text-secondary)] dark:text-[var(--color-caption)] mb-6">
              You’re <strong class="text-primary">{claimedNip05}</strong>.
            </p>
            {#if !skipProfileUpdate}
              <div class="mb-6">
                <AddNameToProfile {pubkey} nip05={claimedNip05} start />
              </div>
            {/if}
            <button
              type="button"
              on:click={handleClose}
              class="w-full px-4 py-3 rounded-xl font-semibold text-on-action bg-action hover:bg-action-hover transition-colors"
            >
              Continue
            </button>
          </div>
        {/if}
      </div>
    </div>
  </div>
{/if}

