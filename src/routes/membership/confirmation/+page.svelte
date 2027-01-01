<script lang="ts">
  import { onMount, onDestroy, tick } from 'svelte';
  import { browser } from '$app/environment';
  import { goto } from '$app/navigation';
  import { page } from '$app/stores';
  import { nip19 } from 'nostr-tools';
  import { userPublickey } from '$lib/nostr';
  import { lockedVaultPubkey } from '$lib/auth/lockedVault';
  import { profileFor, type ProfileState } from '$lib/profileStore';
  import { lookupOwnName } from '$lib/ownName';
  import { MEMBER_PERKS, perkHref } from '$lib/cookPlusCopy';
  import { COOK_PLUS_ANNUAL_USD, COOK_PLUS_MONTHLY_USD } from '$lib/cookPlusPricing';
  import { claimNip05, checkUsername, suggestedName, validateUsername } from '$lib/nip05Service';
  import {
    NAME_LOCKED,
    NAME_NOT_CHECKED,
    NAME_NOT_SAVED,
    NAME_TAKEN,
    nameProblem
  } from '$lib/nameWindow';
  import { refreshMembership } from '$lib/stores/membershipStatus';
  import { forgetTerm } from '$lib/membership/renewNotice';
  import { noticeFrom, type CheckoutNotice as Notice } from '$lib/membership/checkoutNotice';
  import AddNameToProfile from '../../../components/AddNameToProfile.svelte';
  import UnlockHere from '../../../components/UnlockHere.svelte';
  import CheckoutNotice from '../../../components/membership/CheckoutNotice.svelte';

  // --- Tier Configuration ---
  const TIERS: Record<string, {
    name: string;
    tagline: string;
    accent: string;
    accentGlow: string;
    badgeIcon: string;
  }> = {
    genesis: {
      name: 'Founders Club',
      tagline: "You're part of the beginning.",
      accent: '#F59E0B',
      accentGlow: 'rgba(245, 158, 11, 0.25)',
      badgeIcon: '\u26A1',
    },
    cook: {
      name: 'Cook+',
      tagline: 'Your kitchen just leveled up.',
      accent: '#10B981',
      accentGlow: 'rgba(16, 185, 129, 0.25)',
      badgeIcon: '\uD83C\uDF73',
    },
    pro: {
      name: 'Pro Kitchen',
      tagline: 'Welcome to the professional tier.',
      accent: '#8B5CF6',
      accentGlow: 'rgba(139, 92, 246, 0.25)',
      badgeIcon: '\uD83D\uDC68\u200D\uD83C\uDF73',
    },
  };

  // --- State ---
  let loading = true;
  // Which failure a member is looking at, not the developer string that caused it.
  // The three states differ on what we can honestly claim about their money:
  //   no-session    — reachable without a purchase, so it makes no payment claim
  //   not-signed-in — they paid; the signer changed between checkout and return
  //   incomplete    — they paid; whether registration finished is unknowable here
  let errorKind: 'no-session' | 'not-signed-in' | 'incomplete' | null = null;
  let showContent = false;
  /** Our server has the payment, but couldn't give a membership for it. */
  let notice: Notice | null = null;
  let retrying = false;
  /**
   * `asking`: finding out whether they have a name, because choosing one replaces it.
   * `none`: they can't choose here, or we couldn't find out. The Membership page has it.
   */
  let nameStep: 'asking' | 'choose' | 'set' | 'none' = 'none';

  let tierKey = 'cook';
  let paymentMethod = 'stripe';
  let subscriptionEnd: string | null = null;
  let founderNumber: string | null = null;

  // NIP-05 / username state
  let username = '';
  /** They changed the box themselves, so a suggestion mustn't. */
  let touched = false;
  /** A suggestion we've just checked. */
  const knownFree = new Set<string>();
  /** A save for it got no answer, so it may be theirs already. A check would only say it's taken. */
  const unanswered = new Set<string>();
  let isFocused = false;
  let isAvailable: boolean | null = null;
  let isChecking = false;
  let validationError: string | null = null;
  /** Why the last try at saving failed. They can press the button again. */
  let saveError: string | null = null;
  let isClaiming = false;
  let chosenName = '';
  /** Chosen just now, so it goes on their profile without another press. */
  let justChosen = false;
  let nameCard: HTMLElement;

  // Confetti
  let canvasEl: HTMLCanvasElement;
  let animFrame: number;

  $: config = TIERS[tierKey] || TIERS.cook;
  // Cancelling a passkey unlock empties $userPublickey. The member it was for keeps their page.
  let lastPubkey = '';
  $: if ($userPublickey) lastPubkey = $userPublickey;
  $: member = $userPublickey || ($lockedVaultPubkey === lastPubkey ? lastPubkey : '');
  $: locked = !!member && $lockedVaultPubkey === member;
  // Unlocked: the name they typed is still there. Nothing is sent until they press a button again.
  $: if (saveError === NAME_LOCKED && !locked) saveError = null;
  $: pubkeyPrefix = member.substring(0, 8);
  $: hasCustomName = username.length > 0;
  $: npub = member ? nip19.npubEncode(member) : '';

  // Debounced availability check
  let checkTimeout: ReturnType<typeof setTimeout>;
  $: if (browser && username) {
    clearTimeout(checkTimeout);
    isAvailable = null;
    const validation = validateUsername(username);
    if (!validation.valid) {
      validationError = nameProblem(validation.error);
      isAvailable = null;
      isChecking = false;
    } else if (unanswered.has(username)) {
      validationError = null;
      isChecking = false;
      isAvailable = true;
      saveError = NAME_NOT_SAVED;
    } else if (knownFree.has(username)) {
      validationError = null;
      isChecking = false;
      isAvailable = true;
    } else {
      validationError = null;
      isChecking = true;
      const capturedUsername = username;
      checkTimeout = setTimeout(() => checkName(capturedUsername), 400);
    }
  } else if (browser && !username) {
    validationError = null;
    isAvailable = null;
    isChecking = false;
  }

  async function checkName(name: string) {
    // The box was changed or cleared while this waited.
    if (username !== name) return;
    validationError = null;
    isChecking = true;
    const answer = await checkUsername(name);
    // Only update if username hasn't changed during the async check
    if (username !== name) return;
    isChecking = false;
    isAvailable = answer === 'unknown' ? null : answer === 'free';
    if (answer === 'taken') validationError = NAME_TAKEN;
    if (answer === 'unknown') validationError = NAME_NOT_CHECKED;
  }

  $: canClaim = hasCustomName && isAvailable === true && !validationError && !isChecking;

  // Support gets told which state the member was in; they can't see the console.
  $: supportSubject = encodeURIComponent(
    errorKind === 'no-session'
      ? 'Membership: no purchase found to confirm'
      : errorKind === 'not-signed-in'
        ? 'Membership: paid, not signed in at return'
        : 'Membership: payment taken, setup did not finish'
  );

  onMount(async () => {
    if (!browser) return;

    const params = $page.url.searchParams;
    tierKey = params.get('tier') || 'cook';
    paymentMethod = params.get('payment_method') || 'stripe';
    const sessionId = params.get('session_id');
    const founderNumberParam = params.get('founder_number');

    if (founderNumberParam) founderNumber = founderNumberParam;

    // Lightning flow — data already in URL
    if (paymentMethod === 'lightning') {
      // Lightning registers the member server-side before redirecting here, so
      // this branch never calls complete-payment — but the client cache is just
      // as stale as on the Stripe path, and for the same reason.
      void refreshMembership($userPublickey);
      // The address also has the name they had when they paid. It may have changed since.
      void startNameStep(null, params.get('can_choose_name') !== 'false');
      loading = false;
      setTimeout(() => { showContent = true; }, 100);
      initConfetti();
      return;
    }

    // Stripe flow — complete payment via API
    if (!sessionId) {
      errorKind = 'no-session';
      loading = false;
      return;
    }
    if (!$userPublickey) {
      errorKind = 'not-signed-in';
      loading = false;
      return;
    }

    await completeCardPayment(sessionId);
  });

  async function completeCardPayment(sessionId: string) {
    try {
      const endpoint = tierKey === 'genesis'
        ? '/api/genesis/complete-payment'
        : '/api/membership/complete-payment';

      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, pubkey: $userPublickey }),
      });

      const responseText = await response.text();
      if (!response.ok) {
        try {
          notice = noticeFrom(JSON.parse(responseText));
        } catch {
          notice = null;
        }
        if (notice) {
          // An old link to a payment whose membership is over: not a new purchase.
          if (notice.kind === 'ended') {
            notice = null;
            errorKind = 'no-session';
          }
          loading = false;
          return;
        }
        // Not "payment failed" — Stripe already charged; this is our registration call.
        let errorMessage = `Membership registration failed (${response.status})`;
        try {
          const data = JSON.parse(responseText);
          errorMessage = data.error || errorMessage;
        } catch {}
        throw new Error(errorMessage);
      }

      // Membership is live on the server as of this response. The client store
      // still holds the {active:false} it read before checkout and has no TTL,
      // so without this the member is a non-member on every membership surface
      // — avatar ring, member badge, header, Cheffy — until they reload the tab.
      // Placed on the shared success path so both complete-payment endpoints
      // (genesis and standard) are covered. Not awaited: consumers subscribe to
      // membershipStatusMap and update when it lands, and the success screen
      // must not be able to hang behind a second round trip.
      void refreshMembership($userPublickey);
      // They pay by card now, so nothing is left for them to renew.
      forgetTerm($userPublickey);

      const data = JSON.parse(responseText);
      subscriptionEnd = data.subscriptionEnd || null;
      if (data.founderNumber) founderNumber = data.founderNumber.toString();
      void startNameStep(data.nip05Username, data.canChooseName !== false);

      notice = null;
      loading = false;
      setTimeout(() => { showContent = true; }, 100);
      initConfetti();
    } catch (err) {
      // Both a non-ok response from us and a dropped connection land here, and
      // nothing on this page can tell them apart — so the member-facing copy
      // states what already happened rather than guessing which side failed.
      console.error('Failed to complete membership registration:', err);
      // On a retry the notice on the page says more, so it stays.
      if (!notice) errorKind = 'incomplete';
      loading = false;
    }
  }

  async function retry() {
    const sessionId = $page.url.searchParams.get('session_id');
    if (!sessionId || retrying) return;
    retrying = true;
    await completeCardPayment(sessionId);
    retrying = false;
  }

  /** They may have chosen since: this page can be opened again, and a late answer can repeat. */
  async function startNameStep(name: string | null | undefined, canChoose: boolean) {
    if (name) return showName(name);
    const pubkey = $userPublickey;
    if (!pubkey) return;
    nameStep = 'asking';
    const own = await lookupOwnName(pubkey);
    if (gone || pubkey !== member) return;
    if (own.known && own.name) return showName(own.name);
    const choose = own.known && canChoose;
    nameStep = choose ? 'choose' : 'none';
    if (choose) void suggestName(pubkey);
  }

  function showName(name: string) {
    chosenName = name;
    nameStep = 'set';
  }

  /** Fill the box with their profile name, if it's free. Otherwise it stays empty, without a word. */
  async function suggestName(pubkey: string) {
    const profile = await firstAnswer(pubkey);
    const name = profile ? suggestedName(profile) : '';
    if (!name || !validateUsername(name).valid) return;
    if ((await checkUsername(name)) !== 'free') return;
    if (gone || touched || pubkey !== member) return;
    knownFree.add(name);
    username = name;
  }

  /** Their profile, once relays have found one or said there is none. */
  function firstAnswer(pubkey: string) {
    return new Promise<Extract<ProfileState, { status: 'found' }>['profile'] | null>((resolve) => {
      stopWaiting = profileFor(pubkey).subscribe((state) => {
        if (state.status === 'found') resolve(state.profile);
        if (state.status === 'missing') resolve(null);
      });
    }).finally(() => stopWaiting?.());
  }

  let gone = false;
  let stopWaiting: (() => void) | undefined;

  onDestroy(() => {
    gone = true;
    stopWaiting?.();
    if (animFrame) cancelAnimationFrame(animFrame);
    if (checkTimeout) clearTimeout(checkTimeout);
  });

  // --- Confetti ---
  function initConfetti() {
    if (!browser) return;
    // Wait for canvas to be in the DOM
    requestAnimationFrame(() => {
      if (!canvasEl) return;
      const ctx = canvasEl.getContext('2d');
      if (!ctx) return;
      const context = ctx;

      const dpr = window.devicePixelRatio || 1;
      const w = canvasEl.offsetWidth;
      const h = canvasEl.offsetHeight;
      canvasEl.width = w * dpr;
      canvasEl.height = h * dpr;
      context.scale(dpr, dpr);

      const accent = config.accent;
      const colors = ['#E8652B', '#F28C5A', '#FBBF24', '#F97316', '#FB923C', '#FCD34D', '#fff', accent];
      const pieces = Array.from({ length: 60 }, () => ({
        x: Math.random() * w,
        y: Math.random() * h * -1.5,
        w: Math.random() * 8 + 3,
        h: Math.random() * 4 + 2,
        color: colors[Math.floor(Math.random() * colors.length)],
        speed: Math.random() * 1.8 + 0.8,
        spin: Math.random() * 0.1 - 0.05,
        angle: Math.random() * Math.PI * 2,
        drift: Math.random() * 0.8 - 0.4,
        opacity: Math.random() * 0.5 + 0.3,
      }));

      const startTime = performance.now();
      const duration = 4000;

      function animate() {
        const elapsed = performance.now() - startTime;
        const fade = elapsed > duration ? Math.max(0, 1 - (elapsed - duration) / 1000) : 1;

        context.clearRect(0, 0, w, h);
        if (fade <= 0) return; // done

        pieces.forEach((p) => {
          p.y += p.speed;
          p.x += p.drift;
          p.angle += p.spin;
          if (p.y > h + 20) { p.y = -20; p.x = Math.random() * w; }
          context.save();
          context.translate(p.x, p.y);
          context.rotate(p.angle);
          context.globalAlpha = p.opacity * fade;
          context.fillStyle = p.color;
          context.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
          context.restore();
        });
        animFrame = requestAnimationFrame(animate);
      }
      animate();
    });
  }

  // --- Username claim ---
  function handleUsernameInput(e: Event) {
    const input = e.target as HTMLInputElement;
    username = input.value.toLowerCase().replace(/[^a-z0-9_]/g, '');
    touched = true;
    saveError = null;
  }

  async function claimUsername(name: string) {
    if (!member || isClaiming) return;
    if (locked) {
      saveError = NAME_LOCKED;
      return;
    }
    isClaiming = true;
    saveError = null;

    const claimTier: 'cook_plus' | 'pro_kitchen' | 'founders' = tierKey === 'genesis' ? 'founders' : tierKey === 'pro' ? 'pro_kitchen' : 'cook_plus';
    const result = await claimNip05(name, member, claimTier);

    if (result.success && result.nip05) {
      justChosen = true;
      showName(name);
      await tick();
      nameCard?.focus();
    } else {
      const problem = nameProblem(result.error);
      if (result.refused === false) unanswered.add(name);
      else if (problem === NAME_TAKEN) unanswered.delete(name);
      if (problem === NAME_TAKEN && name === username) {
        // Somebody took it after we checked, so pressing the button again can't help.
        knownFree.delete(name);
        isAvailable = false;
        validationError = problem;
      } else saveError = problem;
    }
    isClaiming = false;
  }

  function handleClaim() {
    if (canClaim) claimUsername(username);
  }

  function formatDate(dateString: string): string {
    return new Date(dateString).toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });
  }
</script>

<svelte:head>
  <title>Welcome to {config.name}! - zap.cooking</title>
  <link
    href="https://fonts.googleapis.com/css2?family=Playfair+Display:wght@700&family=DM+Sans:wght@400;500;600&family=JetBrains+Mono:wght@400;500&family=Outfit:wght@500;600&display=swap"
    rel="stylesheet"
  />
</svelte:head>

<div class="confirmation-page" style="--tier-accent: {config.accent}; --tier-glow: {config.accentGlow};">
  <!-- Background glow -->
  <div class="bg-glow"></div>

  <!-- Confetti canvas -->
  <canvas class="confetti-canvas" bind:this={canvasEl}></canvas>

  {#if loading}
    <div class="loading-state">
      <div class="spinner"></div>
      <p class="loading-text">Completing your membership...</p>
    </div>
  {:else if notice}
    <div class="notice-state">
      <CheckoutNotice {notice} onRetry={retry} {retrying} />
    </div>
  {:else if errorKind}
    <!--
      No link out of this block, and that is deliberate. `session_id` lives only
      in this page's query string and it is the only key that can complete the
      registration for this purchase — navigating away discards it. The site
      header is rendered on every route, so a member still has a way out; they
      just don't get pushed through one from here. In particular the primary
      action is never /membership: that is the page selling what they just paid
      for, offered to the one person who must not buy again.
    -->
    <div class="error-state">
      {#if errorKind === 'no-session'}
        <h1 class="error-heading">We couldn't find a purchase to confirm</h1>
        <p class="error-text">
          If you've just paid and landed here, email us and we'll sort it out.
        </p>
      {:else if errorKind === 'not-signed-in'}
        <h1 class="error-heading">We couldn't finish setting up your membership</h1>
        <p class="error-text">
          Your payment went through — this part is on us, not you. Sign in with the
          account you used at checkout, using <strong>Sign in</strong> at the top of
          this page, then reload this page and we'll finish it. Don't buy again; we
          have your payment.
        </p>
      {:else}
        <h1 class="error-heading">We couldn't finish setting up your membership</h1>
        <p class="error-text">
          Your payment went through — we have it. What we can't confirm from this
          page is whether your membership finished setting up. Don't buy again;
          email us and we'll check and finish it.
        </p>
      {/if}
      <a class="error-button" href="mailto:support@zap.cooking?subject={supportSubject}">
        Email support@zap.cooking
      </a>
    </div>
  {:else}
    <div class="content" class:visible={showContent}>
      <!-- Tier badge -->
      <div class="badge-container">
        <div class="tier-badge">{config.badgeIcon}</div>
      </div>

      <!-- Welcome heading -->
      <h1 class="welcome-heading">Welcome to {config.name}!</h1>

      <!-- Tagline -->
      <p class="tagline">{config.tagline}</p>

      <!-- Status bar -->
      <div class="status-bar">
        <div class="status-left">
          <div class="status-dot"></div>
          <span class="status-text">Membership active</span>
        </div>
        {#if subscriptionEnd}
          <span class="status-date">until {formatDate(subscriptionEnd)}</span>
        {:else if tierKey === 'genesis'}
          <span class="status-date">lifetime</span>
        {/if}
      </div>

      <!-- Username claim or success -->
      {#if nameStep === 'none'}
        <button class="start-cooking-button" on:click={() => goto('/explore')}>
          Start Cooking →
        </button>
      {:else if nameStep === 'asking'}
        <p class="claim-card claim-subtext" role="status">Checking for your zap.cooking name…</p>
      {:else if nameStep === 'choose'}
        <div class="claim-card" class:has-username={hasCustomName}>
          <!-- Live preview pill -->
          <div class="preview-container">
            <div class="preview-pill" class:has-username={hasCustomName}>
              {#if isAvailable && !saveError}
                <div class="preview-check active" aria-hidden="true">{'\u2713'}</div>
              {/if}
              <span class="preview-name" class:active={hasCustomName}>
                {username || 'yourname'}<span class="preview-domain">@zap.cooking</span>
              </span>
            </div>
          </div>

          <h3 class="claim-heading" id="name-heading">Choose your zap.cooking name</h3>
          <p class="claim-subtext">
            People will see it on your profile, here and in other Nostr apps.
          </p>

          <!-- Input -->
          <div class="input-wrapper" class:focused={isFocused}>
            <input
              type="text"
              aria-labelledby="name-heading"
              placeholder="yourname"
              value={username}
              on:input={handleUsernameInput}
              on:focus={() => (isFocused = true)}
              on:blur={() => (isFocused = false)}
              class="username-input"
              autocapitalize="none"
              autocorrect="off"
              autocomplete="off"
              spellcheck="false"
            />
            <span class="input-suffix">@zap.cooking</span>
          </div>

          <div role="status">
            {#if saveError}
              <p class="validation-error">{saveError}</p>
            {:else if validationError && username}
              <p class="validation-error">{validationError}</p>
            {:else if isChecking && username}
              <p class="validation-checking">Checking availability...</p>
            {:else if isAvailable && username}
              <p class="validation-available">Available!</p>
            {/if}
          </div>
          {#if saveError === NAME_LOCKED}
            <UnlockHere pubkey={member} />
          {/if}
          {#if validationError === NAME_NOT_CHECKED && username}
            <button class="check-again" on:click={() => checkName(username)}>Check again</button>
          {/if}

          <!-- Buttons -->
          <div class="claim-buttons">
            <button
              class="claim-button"
              class:active={canClaim}
              disabled={!canClaim || isClaiming}
              on:click={handleClaim}
            >
              {#if isClaiming}
                Saving…
              {:else if canClaim}
                Choose {username}@zap.cooking
              {:else}
                Type a name above
              {/if}
            </button>
            <button
              class="skip-button"
              on:click={() => claimUsername(pubkeyPrefix)}
              disabled={isClaiming}
            >
              Use {pubkeyPrefix}@zap.cooking for now
            </button>
          </div>
          <p class="claim-later">You can change your name anytime on the Membership page.</p>
          <button class="not-now" on:click={() => goto('/explore')} disabled={isClaiming}>
            Not now
          </button>
        </div>
      {:else}
        <!-- Success card -->
        <div class="success-card" bind:this={nameCard} tabindex="-1">
          <div class="success-check" aria-hidden="true">{'\u2713'}</div>
          <h3 class="success-heading">You're all set!</h3>
          <p class="success-nip05">{chosenName}@zap.cooking</p>
          {#if member}
            <div class="success-profile">
              <AddNameToProfile
                pubkey={member}
                nip05={`${chosenName}@zap.cooking`}
                start={justChosen}
                invitation="Your name is set. Add it to your profile so people can see it in other Nostr apps."
              />
            </div>
          {/if}
          <div class="success-buttons">
            <button class="start-cooking-button" on:click={() => goto('/explore')}>
              Start Cooking →
            </button>
          </div>
        </div>
      {/if}

      <!-- Below the name step: these links leave the page. -->
      {#if tierKey === 'cook' && paymentMethod === 'stripe'}
        <!-- Only Cook+ by card renews. Lightning and Founders are single payments. -->
        <section class="perks-card" aria-labelledby="renewal-heading">
          <h2 class="perks-label" id="renewal-heading">Renewal and cancelling</h2>
          <p class="renewal-text">
            Cook+ renews automatically at ${COOK_PLUS_ANNUAL_USD} a year or ${COOK_PLUS_MONTHLY_USD} a month,
            matching the plan you chose, until you cancel. To cancel, go to
            <a href="/membership">https://zap.cooking/membership</a> and choose "Manage or cancel
            membership", or email <a href="mailto:support@zap.cooking">support@zap.cooking</a>, before
            your renewal date. You keep access to the end of the paid period. No refunds for part
            periods, except where the law requires. We'll tell you before any price change.
          </p>
        </section>
      {/if}

      <section class="perks-card" aria-labelledby="perks-heading">
        <h2 class="perks-label" id="perks-heading">What's yours now</h2>
        <ul class="perks-list">
          {#each MEMBER_PERKS as perk (perk.key)}
            <li class="perk-item">
              <span class="perk-emoji" aria-hidden="true">{perk.emoji}</span>
              <div class="perk-body">
                <p class="perk-name">{perk.name}</p>
                <p class="perk-text">{perk.line}</p>
                <p class="perk-links">
                  {#each perk.links as link (link.href)}
                    <a href={perkHref(link, npub)}>{link.text}</a>
                  {/each}
                </p>
              </div>
            </li>
          {/each}
        </ul>
      </section>
    </div>
  {/if}
</div>

<style>
  /* ===== Page shell ===== */
  .confirmation-page {
    position: relative;
    min-height: 100vh;
    background: var(--color-bg-primary);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 40px 20px;
    overflow: hidden;
    /* Full bleed: counteract parent padding */
    margin: 0 -1rem;
    padding-left: 1rem;
    padding-right: 1rem;
    margin-bottom: -4rem;
    padding-bottom: 4rem;
  }

  .bg-glow {
    position: absolute;
    top: -30%;
    left: 50%;
    transform: translateX(-50%);
    width: 800px;
    height: 800px;
    border-radius: 50%;
    background: radial-gradient(circle, color-mix(in srgb, var(--color-primary) 30%, transparent) 0%, transparent 70%);
    opacity: 0.5;
    pointer-events: none;
    filter: blur(80px);
  }

  .confetti-canvas {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    pointer-events: none;
    z-index: 0;
  }

  /* ===== Loading / Error ===== */
  .loading-state,
  .error-state {
    position: relative;
    z-index: 1;
    text-align: center;
    padding: 3rem 1rem;
  }

  .notice-state {
    position: relative;
    z-index: 1;
    width: 100%;
  }

  .spinner {
    width: 48px;
    height: 48px;
    border: 3px solid color-mix(in srgb, var(--color-primary) 20%, transparent);
    border-top-color: var(--color-primary);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
    margin: 0 auto 1rem;
  }

  @keyframes spin {
    to { transform: rotate(360deg); }
  }

  .loading-text {
    font-family: 'DM Sans', sans-serif;
    color: var(--color-text-secondary);
    font-size: 15px;
  }

  .error-heading {
    font-family: 'Outfit', 'DM Sans', sans-serif;
    color: var(--color-danger);
    font-size: 22px;
    font-weight: 600;
    margin: 0 0 8px 0;
  }

  /* Was 0.45 at 14px for a one-line developer string. It now carries the only
     instructions a member in this state gets, so it has to survive being read
     by someone who has just been frightened. */
  .error-text {
    font-family: 'DM Sans', sans-serif;
    color: var(--color-text-secondary);
    font-size: 15px;
    line-height: 1.6;
    max-width: 34rem;
    margin: 0 auto 24px;
  }

  .error-button {
    display: inline-block;
    text-decoration: none;
    padding: 12px 28px;
    border-radius: 12px;
    border: 1px solid var(--color-input-border);
    background: var(--color-bg-secondary);
    color: var(--color-text-secondary);
    font-family: 'DM Sans', sans-serif;
    font-size: 14px;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.3s ease;
  }

  .error-button:hover {
    background: var(--color-input-bg);
    color: var(--color-text-primary);
  }

  /* ===== Main content ===== */
  .content {
    position: relative;
    z-index: 1;
    width: 100%;
    max-width: 480px;
    opacity: 0;
    transform: translateY(20px);
    transition: all 0.8s cubic-bezier(0.16, 1, 0.3, 1);
  }

  .content.visible {
    opacity: 1;
    transform: translateY(0);
  }

  /* ===== Tier badge ===== */
  .badge-container {
    text-align: center;
    margin-bottom: 8px;
  }

  .tier-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 72px;
    height: 72px;
    border-radius: 22px;
    background: rgba(255, 255, 255, 0.04);
    border: 2px solid color-mix(in srgb, var(--tier-accent) 21%, transparent);
    font-size: 36px;
    box-shadow: 0 0 40px var(--tier-glow);
  }

  /* ===== Welcome heading ===== */
  .welcome-heading {
    font-family: 'Playfair Display', 'DM Serif Display', Georgia, serif;
    font-size: clamp(28px, 6vw, 40px);
    font-weight: 700;
    text-align: center;
    margin: 20px 0 0 0;
    background: linear-gradient(135deg, var(--color-primary) 0%, var(--color-primary) 50%, var(--color-primary) 100%);
    -webkit-background-clip: text;
    -webkit-text-fill-color: transparent;
    background-clip: text;
    line-height: 1.2;
    letter-spacing: -0.02em;
  }

  /* ===== Tagline ===== */
  .tagline {
    font-family: 'DM Sans', sans-serif;
    font-size: 16px;
    color: var(--color-caption);
    text-align: center;
    margin: 10px 0 32px 0;
  }

  /* ===== Status bar ===== */
  .status-bar {
    background: var(--color-bg-secondary);
    border: 1px solid var(--color-input-border);
    border-radius: 16px;
    padding: 18px 24px;
    margin-bottom: 20px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
  }

  .status-left {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .status-dot {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: #22C55E;
    box-shadow: 0 0 8px rgba(34, 197, 94, 0.3);
  }

  .status-text {
    font-family: 'DM Sans', sans-serif;
    font-size: 14px;
    color: var(--color-text-secondary);
  }

  .status-date {
    font-family: 'DM Sans', sans-serif;
    font-size: 14px;
    color: var(--color-primary);
    font-weight: 600;
  }

  /* ===== Perks card ===== */
  .perks-card {
    background: var(--color-bg-secondary);
    border: 1px solid var(--color-input-border);
    border-radius: 16px;
    padding: 20px 24px;
    margin-top: 24px;
  }

  .perks-label {
    font-family: 'DM Sans', sans-serif;
    font-size: 12px;
    font-weight: 600;
    color: var(--color-caption);
    text-transform: uppercase;
    letter-spacing: 0.08em;
    margin: 0 0 14px 0;
  }

  .renewal-text {
    margin: 0;
    font-size: 14px;
    line-height: 1.6;
    color: var(--color-text-secondary);
    overflow-wrap: anywhere;
  }

  .renewal-text a {
    font-weight: 600;
    color: var(--color-action);
    text-decoration: underline;
    text-underline-offset: 3px;
  }

  .perks-list {
    display: flex;
    flex-direction: column;
    gap: 16px;
    list-style: none;
    margin: 0;
    padding: 0;
  }

  .perk-item {
    display: flex;
    gap: 12px;
  }

  .perk-emoji {
    font-size: 20px;
    line-height: 1.3;
    flex-shrink: 0;
  }

  .perk-body {
    min-width: 0;
    font-family: 'DM Sans', sans-serif;
    font-size: 14px;
    line-height: 1.45;
  }

  .perk-body p {
    margin: 0;
  }

  .perk-name {
    font-weight: 600;
    color: var(--color-text-primary);
  }

  .perk-text {
    color: var(--color-text-secondary);
  }

  .perk-links {
    display: flex;
    flex-wrap: wrap;
    column-gap: 16px;
  }

  .perk-links a {
    padding: 4px 0;
    font-weight: 600;
    color: var(--color-action);
    text-decoration: underline;
    text-underline-offset: 3px;
  }

  /* ===== Username claim card ===== */
  .claim-card {
    background: var(--color-bg-secondary);
    border: 1px solid var(--color-input-border);
    border-radius: 20px;
    padding: 32px 28px;
    transition: border-color 0.4s ease, box-shadow 0.4s ease;
  }

  .claim-card.has-username {
    border-color: color-mix(in srgb, var(--color-primary) 31%, transparent);
    box-shadow: 0 0 30px color-mix(in srgb, var(--color-primary) 30%, transparent);
  }

  /* Preview pill */
  .preview-container {
    text-align: center;
    margin-bottom: 28px;
  }

  .preview-pill {
    display: inline-flex;
    align-items: center;
    gap: 10px;
    background: var(--color-bg-secondary);
    border: 1px solid var(--color-input-border);
    border-radius: 50px;
    padding: 14px 24px;
    transition: all 0.4s ease;
    transform: scale(1);
  }

  .preview-pill.has-username {
    background: var(--color-bg-secondary);
    border-color: var(--color-input-border);
    transform: scale(1.02);
  }

  .preview-check {
    width: 26px;
    height: 26px;
    border-radius: 50%;
    background: var(--color-bg-secondary);
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 13px;
    color: var(--color-text-primary);
    flex-shrink: 0;
    transition: background 0.4s ease, box-shadow 0.4s ease;
  }

  .preview-check.active {
    background: #22C55E;
    box-shadow: 0 0 10px rgba(34, 197, 94, 0.3);
  }

  .preview-name {
    font-family: 'JetBrains Mono', 'Fira Code', monospace;
    font-size: 16px;
    color: var(--color-caption);
    letter-spacing: -0.02em;
    transition: color 0.3s ease;
  }

  .preview-name.active {
    color: var(--color-text-primary);
  }

  .preview-domain {
    color: var(--color-caption);
  }

  /* Claim headings */
  .claim-heading {
    font-family: 'Outfit', 'DM Sans', sans-serif;
    font-size: 19px;
    font-weight: 600;
    color: var(--color-text-primary);
    text-align: center;
    margin: 0 0 6px 0;
  }

  .claim-subtext {
    font-family: 'DM Sans', sans-serif;
    font-size: 14px;
    color: var(--color-caption);
    text-align: center;
    margin: 0 0 24px 0;
    line-height: 1.5;
  }

  /* Input */
  .input-wrapper {
    display: flex;
    align-items: center;
    background: var(--color-input-bg);
    border-radius: 14px;
    border: 2px solid var(--color-input-border);
    padding: 4px 6px 4px 4px;
    transition: border-color 0.3s ease, box-shadow 0.3s ease;
  }

  .input-wrapper.focused {
    border-color: var(--color-primary);
    box-shadow: 0 0 20px color-mix(in srgb, var(--color-primary) 30%, transparent);
  }

  .username-input {
    flex: 1;
    background: transparent;
    border: none;
    outline: none;
    font-family: 'JetBrains Mono', 'Fira Code', monospace;
    font-size: 16px;
    color: var(--color-text-primary);
    padding: 12px 14px;
    min-width: 0;
  }

  .username-input::placeholder {
    color: var(--color-caption);
  }

  .input-suffix {
    font-family: 'JetBrains Mono', monospace;
    font-size: 14px;
    color: var(--color-caption);
    padding-right: 12px;
    white-space: nowrap;
  }

  /* Validation messages */
  .validation-error {
    font-family: 'DM Sans', sans-serif;
    font-size: 12px;
    color: var(--color-danger);
    margin: 8px 0 0 4px;
  }

  .claim-later {
    margin: 14px 0 0;
    text-align: center;
    font-family: 'DM Sans', sans-serif;
    font-size: 13px;
    line-height: 1.5;
    color: var(--color-text-secondary);
  }

  .not-now {
    display: block;
    min-height: 44px;
    margin: 4px auto 0;
    padding: 0 16px;
    border: none;
    background: none;
    color: var(--color-text-primary);
    font-family: 'DM Sans', sans-serif;
    font-size: 14px;
    text-decoration: underline;
    cursor: pointer;
  }

  .check-again {
    min-height: 44px;
    padding: 0 4px;
    border: none;
    background: none;
    color: var(--color-text-primary);
    font-family: 'DM Sans', sans-serif;
    font-size: 14px;
    font-weight: 600;
    text-decoration: underline;
    cursor: pointer;
  }

  .validation-checking {
    font-family: 'DM Sans', sans-serif;
    font-size: 12px;
    color: var(--color-caption);
    margin: 8px 0 0 4px;
  }

  .validation-available {
    font-family: 'DM Sans', sans-serif;
    font-size: 12px;
    color: var(--color-success);
    margin: 8px 0 0 4px;
  }

  /* Buttons */
  .claim-buttons {
    margin-top: 24px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .claim-button {
    width: 100%;
    padding: 15px 24px;
    border-radius: 14px;
    border: none;
    background: var(--color-bg-secondary);
    color: var(--color-caption);
    font-family: 'DM Sans', sans-serif;
    font-size: 16px;
    font-weight: 600;
    cursor: default;
    transition: all 0.3s ease;
    box-shadow: none;
  }

  .claim-button.active {
    background: linear-gradient(135deg, var(--color-action) 0%, var(--color-action) 50%, var(--color-action) 100%);
    color: var(--color-on-action);
    cursor: pointer;
    box-shadow: 0 4px 20px color-mix(in srgb, var(--color-primary) 30%, transparent);
  }

  .claim-button.active:hover {
    box-shadow: 0 6px 28px color-mix(in srgb, var(--color-primary) 40%, transparent);
    transform: translateY(-1px);
  }

  .claim-button:disabled {
    opacity: 0.7;
    cursor: not-allowed;
  }

  .skip-button {
    width: 100%;
    padding: 12px 24px;
    border-radius: 14px;
    border: 1px solid var(--color-input-border);
    background: transparent;
    color: var(--color-caption);
    font-family: 'DM Sans', sans-serif;
    font-size: 13px;
    cursor: pointer;
    transition: all 0.3s ease;
  }

  .skip-button:hover {
    border-color: var(--color-input-border);
    color: var(--color-caption);
  }

  .skip-button:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  /* ===== Success card ===== */
  .success-card {
    background: linear-gradient(135deg, rgba(34, 197, 94, 0.06), rgba(34, 197, 94, 0.02));
    border: 1px solid rgba(34, 197, 94, 0.2);
    border-radius: 20px;
    padding: 32px 28px;
    text-align: center;
  }

  .success-check {
    width: 48px;
    height: 48px;
    border-radius: 50%;
    background: linear-gradient(135deg, #34D399 0%, #22C55E 50%, #16A34A 100%);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 22px;
    color: var(--color-on-action);
    margin-bottom: 16px;
    box-shadow: 0 0 24px rgba(34, 197, 94, 0.3);
  }

  .success-heading {
    font-family: 'Outfit', 'DM Sans', sans-serif;
    font-size: 20px;
    font-weight: 600;
    color: var(--color-text-primary);
    margin: 0 0 8px 0;
  }

  .success-nip05 {
    font-family: 'JetBrains Mono', monospace;
    font-size: 15px;
    color: var(--color-success);
    margin: 0 0 6px 0;
  }

  .success-card:focus {
    outline: none;
  }

  .success-profile {
    margin: 0 0 24px 0;
  }

  .start-cooking-button {
    padding: 14px 36px;
    border-radius: 14px;
    border: none;
    background: linear-gradient(135deg, var(--color-action) 0%, var(--color-action) 50%, var(--color-action) 100%);
    color: var(--color-on-action);
    font-family: 'DM Sans', sans-serif;
    font-size: 15px;
    font-weight: 600;
    cursor: pointer;
    box-shadow: 0 4px 20px color-mix(in srgb, var(--color-primary) 30%, transparent);
    transition: all 0.3s ease;
  }

  .start-cooking-button:hover {
    box-shadow: 0 6px 28px color-mix(in srgb, var(--color-primary) 40%, transparent);
    transform: translateY(-1px);
  }

  .success-buttons {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  /* ===== Responsive ===== */
  @media (max-width: 520px) {
    .confirmation-page {
      padding: 24px 16px;
      padding-bottom: 4rem;
    }

    .claim-card {
      padding: 24px 20px;
    }

    .success-card {
      padding: 24px 20px;
    }

    .status-bar {
      padding: 14px 18px;
    }

    .perks-card {
      padding: 16px 18px;
    }

    .preview-pill {
      padding: 10px 16px;
      gap: 8px;
    }

    .preview-name {
      font-size: 14px;
    }
  }
</style>
