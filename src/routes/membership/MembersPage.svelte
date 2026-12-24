<script lang="ts">
  /**
   * The Membership page for someone who has paid: everything they have, each
   * with a link that opens it.
   */
  import { nip19 } from 'nostr-tools';
  import { ndk } from '$lib/nostr';
  import { signNip98AuthHeader } from '$lib/nip98';
  import { sessionReadyFor } from '$lib/auth/sessionReady';
  import { lockedVaultPubkey } from '$lib/auth/lockedVault';
  import type { NameTier } from '$lib/nip05Service';
  import { lookupOwnName, type OwnName } from '$lib/ownName';
  import { profileFor } from '$lib/profileStore';
  import type { MembershipStatus } from '$lib/stores/membershipStatus';
  import { memberPlan, nameCanGoOnProfile } from '$lib/membership/memberPage';
  import { COOK_PERK_KEYS, MEMBER_PERKS, memberPerk, perkHref } from '$lib/cookPlusCopy';
  import AddNameToProfile from '../../components/AddNameToProfile.svelte';
  import Nip05ClaimModal from '../../components/Nip05ClaimModal.svelte';
  import CustomAvatar from '../../components/CustomAvatar.svelte';
  import CustomName from '../../components/CustomName.svelte';
  import ContinueAsChip from '../../components/ContinueAsChip.svelte';

  export let pubkey: string;
  export let status: MembershipStatus;

  const cookPerks = COOK_PERK_KEYS.map(memberPerk);
  const fresh = memberPerk('fresh');
  const morePerks = MEMBER_PERKS.filter(
    (perk) => perk.key !== 'fresh' && !COOK_PERK_KEYS.includes(perk.key)
  );

  $: plan = memberPlan(status);
  $: npub = nip19.npubEncode(pubkey);

  let ownName: OwnName = { known: false };
  let namingOpen = false;
  let addStep: AddNameToProfile['$$prop_def']['step'] = 'idle';

  $: void loadName(pubkey);
  $: address = ownName.known && ownName.name ? `${ownName.name}@zap.cooking` : null;
  $: profile = profileFor(pubkey);
  // Its last message stays once the name is on the profile.
  $: offerToAdd = addStep !== 'idle' || (!!address && nameCanGoOnProfile($profile, address));
  $: nameTier = (
    ['founders', 'lifetime', 'pro_kitchen'].includes(status.tier) ? status.tier : 'cook_plus'
  ) as NameTier;

  async function loadName(asked: string) {
    ownName = { known: false };
    const found = await lookupOwnName(asked);
    // They may have saved one while this was on its way.
    if (asked === pubkey && !ownName.known) ownName = found;
  }

  function nameSaved({ detail }: CustomEvent<{ nip05: string }>) {
    addStep = 'idle';
    ownName = { known: true, name: detail.nip05.split('@')[0], builtIn: false };
  }

  let openingBilling = false;
  let billingProblem: 'failed' | 'by-email' | 'locked' | 'not-approved' | null = null;
  // Unlocked since: nothing left to say, the button works.
  $: if (billingProblem === 'locked' && !$lockedVaultPubkey) billingProblem = null;

  $: cancelByEmail =
    'mailto:support@zap.cooking?subject=Membership%20Cancellation%20Request&body=Hi%2C%20I%20would%20like%20to%20cancel%20my%20zap.cooking%20membership.%0A%0AMy%20pubkey%3A%20' +
    encodeURIComponent(pubkey);

  /**
   * Card members go to the billing page. Everyone else (404), and anyone whose
   * signature is refused (403), gets an email to a person instead. Without a
   * signature we can't tell which they are, so they're asked to unlock or approve.
   */
  async function manageMembership() {
    if (openingBilling) return;
    openingBilling = true;
    billingProblem = null;
    try {
      const body = JSON.stringify({ pubkey, returnUrl: window.location.href });
      const authorization = await signBillingRequest(body);
      if (!authorization) {
        billingProblem = $lockedVaultPubkey ? 'locked' : 'not-approved';
      } else {
        const url = await billingPage(body, authorization);
        if (url) {
          window.location.href = url;
          return;
        }
        billingProblem = 'by-email';
        window.location.href = cancelByEmail;
      }
    } catch (err) {
      console.error('[Membership] Billing page error:', err);
      billingProblem = 'failed';
    }
    openingBilling = false;
  }

  /** A signer app can leave a request unanswered for good. */
  const SIGN_WAIT_MS = 60_000;

  /** Null when it wasn't signed: locked passkey, refused, or no answer. */
  async function signBillingRequest(bodyString: string): Promise<string | null> {
    const sign = async () => {
      const session = await sessionReadyFor(pubkey);
      if (session !== 'ready') throw new Error(`Session: ${session}`);
      return signNip98AuthHeader($ndk, {
        method: 'POST',
        url: `${location.origin}/api/stripe/create-portal-session`,
        bodyString
      });
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        sign(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Signing timed out')), SIGN_WAIT_MS);
        })
      ]);
    } catch (err) {
      console.error('[Membership] Billing request not signed:', err);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** The billing page's address, or null when support has to do it. Throws when it should have opened. */
  async function billingPage(body: string, authorization: string): Promise<string | null> {
    const response = await fetch('/api/stripe/create-portal-session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: authorization },
      body
    });
    if (response.status === 404 || response.status === 403) return null;
    const url = response.ok ? (await response.json())?.url : null;
    if (typeof url !== 'string' || !url) throw new Error(`Billing page: ${response.status}`);
    return url;
  }
</script>

<div class="members" data-testid="members-page">
  <div class="who">
    <div class="who-avatar">
      <CustomAvatar {pubkey} size={56} interactive={false} />
    </div>
    <div class="who-text">
      <CustomName {pubkey} className="members-name" />
      <p class="who-plan">
        {#if plan.name}<span class="who-plan-name">{plan.name}</span> ·
        {/if}{plan.length}
      </p>
    </div>
  </div>

  <h1>{plan.heading}</h1>
  <p class="lede">Everything here is yours. Pick something and start cooking.</p>

  {#if ownName.known}
    <section class="name-row" aria-label="Your zap.cooking name">
      <div class="name-line">
        <p>
          {#if address}
            Your zap.cooking name: <strong>{address}</strong>
          {:else}
            You haven’t chosen your zap.cooking name yet.
          {/if}
        </p>
        {#if !ownName.builtIn}
          <button type="button" class="name-button" on:click={() => (namingOpen = true)}>
            {address ? 'Change name' : 'Choose a name'}
          </button>
        {/if}
      </div>
      {#if address && offerToAdd && !namingOpen}
        {#key address}
          <div class="name-add">
            <AddNameToProfile
              {pubkey}
              nip05={address}
              bind:step={addStep}
              invitation="It isn’t on your profile yet."
            />
          </div>
        {/key}
      {/if}
    </section>
    <Nip05ClaimModal
      bind:open={namingOpen}
      {pubkey}
      tier={nameTier}
      currentNip05={address}
      on:claimed={nameSaved}
    />
  {/if}

  <section aria-labelledby="cook-heading">
    <h2 id="cook-heading">Cook with it</h2>
    <ul class="cook-grid">
      {#each cookPerks as perk (perk.key)}
        <li class="cook-card">
          <span class="emoji cook-emoji" aria-hidden="true">{perk.emoji}</span>
          <div class="cook-text">
            <h3>{perk.name}</h3>
            <p>{perk.line}</p>
          </div>
          <a class="cook-button" href={perkHref(perk.links[0], npub)}>{perk.links[0].text}</a>
        </li>
      {/each}
    </ul>
  </section>

  <section aria-labelledby="more-heading">
    <h2 id="more-heading">More that’s yours</h2>
    <div class="fresh-card">
      <h3>{fresh.name}</h3>
      <p>{fresh.line}</p>
      <div class="fresh-links">
        {#each fresh.links as link (link.href)}
          <a href={perkHref(link, npub)}>{link.text}</a>
        {/each}
      </div>
    </div>
    <ul class="more-grid">
      {#each morePerks as perk (perk.key)}
        <li class="more-card">
          <span class="emoji" aria-hidden="true">{perk.emoji}</span>
          <div class="more-text">
            <h3>{perk.name}</h3>
            <p>{perk.line}</p>
          </div>
          <a class="more-link" href={perkHref(perk.links[0], npub)}>
            {perk.links[0].text}&nbsp;<span aria-hidden="true">→</span>
          </a>
        </li>
      {/each}
    </ul>
  </section>

  <div class="manage">
    {#if plan.lifetime}
      <p>Your membership is for life. There’s nothing to renew.</p>
    {:else}
      <button type="button" on:click={manageMembership} disabled={openingBilling}>
        Manage or cancel membership
      </button>
      <div role="alert">
        {#if billingProblem === 'failed'}
          <p class="manage-failed">
            We couldn’t open your billing page. Try again, or email
            <a href="mailto:support@zap.cooking">support@zap.cooking</a>.
          </p>
        {:else if billingProblem === 'locked'}
          <p>
            Unlock with your passkey, then try again, or email
            <a href={cancelByEmail}>support@zap.cooking</a>.
          </p>
        {:else if billingProblem === 'not-approved'}
          <p>
            We didn’t get approval from your signer. Check your signer and try again, or email
            <a href={cancelByEmail}>support@zap.cooking</a>.
          </p>
        {:else if billingProblem === 'by-email'}
          <p>
            <a href="/support">Contact support</a> to cancel your membership. Your access continues until
            the expiration date.
          </p>
        {/if}
      </div>
      {#if billingProblem === 'locked' && $lockedVaultPubkey}
        <div class="manage-unlock"><ContinueAsChip pubkey={$lockedVaultPubkey} /></div>
      {/if}
    {/if}
  </div>
</div>

<style>
  .members {
    color: var(--color-text-primary);
  }

  .who {
    display: flex;
    align-items: center;
    gap: 1rem;
    margin-bottom: 1.5rem;
  }

  .who-avatar {
    flex-shrink: 0;
    border-radius: 9999px;
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-primary) 60%, transparent);
  }

  .who-text {
    min-width: 0;
  }

  .members :global(.members-name) {
    font-weight: 700;
    font-size: 1.125rem;
    color: var(--color-text-primary);
    cursor: default;
    overflow-wrap: anywhere;
  }

  .who-plan {
    margin: 0;
    color: var(--color-text-secondary);
  }

  .who-plan-name {
    font-weight: 700;
    color: var(--color-text-primary);
  }

  h1 {
    margin: 0;
    font-size: clamp(1.5rem, 1.2rem + 1.4vw, 1.875rem);
    font-weight: 800;
    line-height: 1.2;
  }

  .lede {
    margin: 0.5rem 0 0;
    color: var(--color-text-secondary);
  }

  .name-row {
    margin-top: 1.25rem;
    padding: 0.75rem 1rem;
    border: 1px solid var(--color-input-border);
    border-radius: 0.875rem;
  }

  .name-line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.25rem 1rem;
  }

  .name-line p {
    margin: 0;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .name-line strong {
    color: var(--color-text-primary);
  }

  .name-button {
    min-height: 44px;
    padding: 0;
    border: 0;
    background: none;
    color: var(--color-text-primary);
    font-weight: 700;
    font-size: 0.9375rem;
    text-decoration: underline;
    text-decoration-color: var(--color-primary);
    text-underline-offset: 4px;
    cursor: pointer;
  }

  .name-add {
    margin: 0.5rem 0 0.25rem;
  }

  h2 {
    margin: 2.25rem 0 0.75rem;
    font-size: 1.125rem;
    font-weight: 700;
  }

  h3 {
    margin: 0;
    font-size: 1rem;
    font-weight: 700;
  }

  .cook-text h3 {
    font-size: 1.125rem;
  }

  section p {
    margin: 0.25rem 0 0;
    font-size: 0.9375rem;
    line-height: 1.45;
    color: var(--color-text-secondary);
  }

  ul {
    list-style: none;
    margin: 0;
    padding: 0;
  }

  .emoji {
    font-size: 1.5rem;
    line-height: 1.2;
  }

  /* ── Cook with it ─────────────────────────────────────── */
  .cook-grid {
    display: grid;
    gap: 0.75rem;
  }

  .cook-card {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 0.75rem 1rem;
    padding: 1rem;
    border: 1px solid var(--color-input-border);
    border-radius: 1rem;
    background: color-mix(in srgb, var(--color-primary) 4%, var(--color-bg-primary));
  }

  .cook-emoji {
    font-size: 1.75rem;
  }

  .cook-button {
    grid-column: 1 / -1;
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 44px;
    padding: 0.5rem 1rem;
    border-radius: 0.75rem;
    background: var(--color-action);
    color: var(--color-on-action);
    font-weight: 700;
    text-align: center;
  }

  .cook-button:hover {
    background: var(--color-action-hover);
  }

  /* ── More that's yours ────────────────────────────────── */
  .fresh-card {
    padding: 1.25rem;
    border: 1px solid var(--color-input-border);
    border-radius: 1rem;
    background: var(--color-bg-secondary);
  }

  .fresh-links {
    display: flex;
    flex-wrap: wrap;
    gap: 0.625rem;
    margin-top: 1rem;
  }

  .fresh-links a {
    display: inline-flex;
    align-items: center;
    min-height: 44px;
    padding: 0.5rem 1rem;
    border: 1px solid var(--color-input-border);
    border-radius: 9999px;
    background: var(--color-bg-primary);
    color: var(--color-text-primary);
    font-weight: 700;
    font-size: 0.9375rem;
  }

  .fresh-links a:hover {
    border-color: var(--color-action);
  }

  .more-grid {
    display: grid;
    gap: 0.75rem;
    margin-top: 0.75rem;
  }

  .more-card {
    display: grid;
    grid-template-columns: auto 1fr;
    align-items: center;
    column-gap: 0.875rem;
    padding: 0.875rem 1rem;
    border: 1px solid var(--color-input-border);
    border-radius: 0.875rem;
  }

  .more-link {
    grid-column: 2;
    justify-self: start;
    display: inline-flex;
    align-items: center;
    min-height: 44px;
    font-weight: 700;
    font-size: 0.9375rem;
    color: var(--color-text-primary);
    text-decoration: underline;
    text-decoration-color: var(--color-primary);
    text-underline-offset: 4px;
  }

  .more-link:hover {
    text-decoration-thickness: 2px;
  }

  a:focus-visible,
  button:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 2px;
  }

  /* ── Manage or cancel ─────────────────────────────────── */
  .manage {
    margin-top: 2.25rem;
    padding-top: 1rem;
    border-top: 1px solid var(--color-input-border);
    font-size: 0.875rem;
    color: var(--color-text-secondary);
  }

  .manage p {
    margin: 0.25rem 0 0;
  }

  .manage > button,
  .manage a {
    color: inherit;
    text-decoration: underline;
    text-underline-offset: 3px;
  }

  .manage > button {
    min-height: 44px;
    padding: 0;
    border: 0;
    background: none;
    cursor: pointer;
  }

  .manage > button:disabled {
    opacity: 0.6;
    cursor: default;
  }

  .manage-unlock {
    margin-top: 0.75rem;
  }

  /* On phones the button is cut short to fit the header. Here there's room, and
     it has to say what it does. */
  .manage-unlock :global(.continue-chip) {
    max-width: 100%;
  }

  .manage-unlock :global(.continue-chip-prefix) {
    display: inline;
  }

  .manage-failed {
    color: var(--color-danger);
  }

  @media (min-width: 640px) {
    .cook-grid,
    .more-grid {
      grid-template-columns: 1fr 1fr;
    }

    .cook-card {
      grid-template-columns: 1fr;
      grid-template-rows: auto 1fr auto;
      padding: 1.25rem;
    }
  }

  @media (min-width: 1024px) {
    .cook-grid {
      grid-template-columns: repeat(4, 1fr);
    }

    .more-card {
      grid-template-columns: auto 1fr auto;
    }

    .more-link {
      grid-column: auto;
    }
  }
</style>
