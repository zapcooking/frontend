<script lang="ts">
  import { createEventDispatcher } from 'svelte';
  import { fade, fly } from 'svelte/transition';
  import XIcon from 'phosphor-svelte/lib/X';
  import CheckCircleIcon from 'phosphor-svelte/lib/CheckCircle';
  import SealCheckIcon from 'phosphor-svelte/lib/SealCheck';
  import { checkUsername, claimNip05, updateProfileWithNip05, validateUsername } from '$lib/nip05Service';
  import { NAME_NOT_CHECKED, NAME_NOT_ON_PROFILE, NAME_NOT_SAVED, NAME_TAKEN, nameProblem } from '$lib/nameWindow';
  import { ndk } from '$lib/nostr';

  export let open: boolean = false;
  export let pubkey: string;
  export let tier: 'cook_plus' | 'pro_kitchen' | 'founders';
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
    }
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

    isClaiming = true;
    error = '';

    try {
      // Claim NIP-05
      const result = await claimNip05(username.trim().toLowerCase(), pubkey, tier);
      
      if (!result.success) {
        error = nameProblem(result.error);
        isClaiming = false;
        return;
      }

      claimedNip05 = result.nip05 || '';

      if (skipProfileUpdate) {
        // Only claim, let the parent handle profile update
        success = true;
        dispatch('claimed', { nip05: claimedNip05 });
      } else {
        // Update user's profile with NIP-05
        const updated = await updateProfileWithNip05($ndk, pubkey, claimedNip05);

        if (!updated) {
          error = NAME_NOT_ON_PROFILE;
          // Still show success since it was claimed
          success = true;
        } else {
          success = true;
          dispatch('claimed', { nip05: claimedNip05 });
        }
      }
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
    if (success) {
      dispatch('claimed', { nip05: claimedNip05 });
    } else {
      dispatch('skipped');
    }
    open = false;
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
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
    role="dialog"
    aria-modal="true"
  >
    <!-- Modal -->
    <div
      class="relative w-full max-w-md bg-[var(--color-bg-primary)] dark:bg-[var(--color-bg-primary)] rounded-2xl shadow-2xl overflow-hidden"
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
            <h2 class="text-2xl font-bold !text-[var(--color-text-primary)] mb-2">
              Choose your zap.cooking name
            </h2>
            <p class="text-[var(--color-text-secondary)] dark:text-[var(--color-caption)]">
              {#if currentNip05}
                Current: <strong class="text-primary">{currentNip05}</strong>
              {:else}
                Your name comes with your {tier === 'cook_plus' ? 'Cook+' : tier === 'founders' ? 'Founders Club' : 'Pro Kitchen'} membership.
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
                  class="w-full px-4 py-3 pr-24 bg-[var(--color-input-bg)] dark:bg-[var(--color-input-bg)] border-2 rounded-xl focus:outline-none focus:ring-2 focus:ring-primary {error && !isChecking ? 'border-red-300 dark:border-red-700' : isAvailable ? 'border-green-300 dark:border-green-700' : 'border-[var(--color-input-border)] dark:border-[var(--color-input-border)]'} text-[var(--color-text-primary)] dark:text-[var(--color-text-primary)]"
                  disabled={isClaiming}
                />
                <span class="absolute right-4 top-1/2 -translate-y-1/2 text-[var(--color-caption)] dark:text-[var(--color-caption)]">
                  @zap.cooking
                </span>
              </div>
              
              <!-- Availability Indicator -->
              {#if username.trim() && !error && !isChecking}
                {#if isAvailable}
                  <p class="mt-2 text-sm text-green-600 dark:text-green-400 flex items-center gap-1">
                    <CheckCircleIcon size={16} weight="fill" />
                    Available!
                  </p>
                {/if}
              {/if}
              
              {#if isChecking}
                <p class="mt-2 text-sm text-[var(--color-caption)]">Checking availability...</p>
              {/if}
              
              {#if error}
                <p class="mt-2 text-sm text-red-600 dark:text-red-400">{error}</p>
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
              
              <p class="mt-2 text-xs text-[var(--color-caption)] dark:text-[var(--color-caption)]">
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
            <h2 class="text-2xl font-bold !text-[var(--color-text-primary)] mb-2">
              Your name is set
            </h2>
            <p class="text-lg text-[var(--color-text-secondary)] dark:text-[var(--color-caption)] mb-6">
              You’re <strong class="text-primary">{claimedNip05}</strong>.
            </p>
            {#if error}
              <p class="text-sm text-[var(--color-text-secondary)] mb-6" role="alert">{error}</p>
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

