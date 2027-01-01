<script lang="ts">
  /**
   * The step after getting a wallet: pick its Lightning address and put it on their profile,
   * with one button. Until it is there, nobody can zap them.
   */
  import { createEventDispatcher, onDestroy, onMount } from 'svelte';
  import { get } from 'svelte/store';
  import { ndk, userPublickey } from '$lib/nostr';
  import {
    checkLightningAddressAvailable,
    getLightningAddress,
    registerLightningAddress
  } from '$lib/spark';
  import { activeWallet } from '$lib/wallet';
  import { syncLightningAddressToProfile } from '$lib/spark/profileSync';
  import {
    addressNameIdeas,
    readZapProfile,
    sameAddress,
    toAddressName,
    zapProfileOf,
    type ZapProfile
  } from '$lib/wallet/zapAddress';
  import LightningIcon from 'phosphor-svelte/lib/Lightning';

  export let pubkey: string;
  /** The wallet's address, or null to pick one here (Spark only). */
  export let walletAddress: string | null = null;

  const dispatch = createEventDispatcher<{ published: { address: string; pubkey: string }; done: void }>();

  let busy = false;
  let registered: string | null = null;
  $: address = registered ?? walletAddress;
  let name = '';
  let available: boolean | null = null;
  let typed = false;
  /** On their profile now. Undefined until it has been read. */
  let published: string | null | undefined = undefined;
  /** It has the older kind, which can be zapped too. */
  let older = false;
  let preparing = true;
  /** The profile couldn't be read: it may well have an address. */
  let unread = false;
  /** The offer is for this wallet. */
  const wallet = get(activeWallet)?.id;
  let error = '';
  let finished = '';
  let gone = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  onDestroy(() => {
    gone = true;
    clearTimeout(timer);
  });

  onMount(async () => {
    const profile = await readZapProfile(get(ndk), pubkey).catch(() => null);
    if (gone) return;
    if (profile) show(profile);
    else unread = true;
    if (!address) {
      // A restored wallet may turn out to have one already.
      registered = await getLightningAddress();
      if (gone) return;
      if (!registered) await suggest(addressNameIdeas(profile?.names ?? [], pubkey));
    }
    preparing = false;
  });

  async function suggest(ideas: string[]) {
    for (const idea of ideas) {
      const free = await checkLightningAddressAvailable(idea).catch(() => null);
      if (gone || typed || free === null) return;
      if (free) {
        name = idea;
        available = true;
        return;
      }
    }
  }

  let checks = 0;
  function onType(e: Event & { currentTarget: HTMLInputElement }) {
    typed = true;
    error = '';
    available = null;
    name = toAddressName(e.currentTarget.value);
    e.currentTarget.value = name;
    clearTimeout(timer);
    const check = ++checks;
    if (name.length < 3) return;
    timer = setTimeout(async () => {
      try {
        const free = await checkLightningAddressAvailable(name);
        if (check === checks) available = free;
      } catch {
        if (check === checks) error = "Couldn't check that name. Try again.";
      }
    }, 400);
  }

  function show(profile: ZapProfile) {
    published = profile.address;
    older = !profile.address && profile.older;
    unread = false;
  }
  class Switched extends Error {}
  /** The profile isn't what they were shown: show that first. */
  class Changed extends Error {}
  function asShown(now: ZapProfile, mine: string | null) {
    const news = now.address
      ? !sameAddress(now.address, published) && !sameAddress(now.address, mine)
      : now.older && !older;
    const first = published === undefined;
    show(now);
    if (news) throw new Changed(first ? '' : 'Your profile has changed meanwhile. Check it, then press again.');
  }
  /** The wallet and the signer are the signed-in account's, whoever that is by now. */
  function stillThem() {
    const what = get(userPublickey) !== pubkey ? 'accounts' : get(activeWallet)?.id !== wallet ? 'wallets' : '';
    if (what) throw new Switched(`You switched ${what}, so your profile wasn't changed.`);
  }

  async function publish() {
    if (busy || !canPublish) return;
    busy = true;
    error = '';
    let mine = address;
    try {
      // No name is registered before they have seen what it replaces.
      if (!mine || published === undefined) asShown(await readZapProfile(get(ndk), pubkey), mine);
      stillThem();
      if (!mine) registered = mine = await registerLightningAddress(name);
      stillThem();
      const as = mine;
      await syncLightningAddressToProfile(as, pubkey, get(ndk), {
        loaded: (now) => {
          stillThem();
          asShown(zapProfileOf(now), as);
        },
        signed: stillThem
      });
      finished = mine;
      dispatch('published', { address: mine, pubkey });
    } catch (e) {
      const why = e instanceof Error ? e.message : 'Something went wrong. Try again.';
      error = mine && !(e instanceof Switched || e instanceof Changed) ? `It isn't on your profile yet, so you can't get zapped. ${why}` : why;
    } finally {
      busy = false;
    }
  }

  $: replaces = published && !sameAddress(published, address) ? published : null;
  $: replacing = !!replaces || older;
  $: canPublish = !!address || (name.length >= 3 && available === true);
  $: status = !name
    ? preparing
      ? 'Finding a free name'
      : 'At least 3 letters or numbers'
    : name.length < 3
      ? 'At least 3 letters or numbers'
      : available === null
        ? 'Checking'
        : available
          ? 'Available'
          : 'Already taken';
</script>

<form class="zap-setup" data-testid="wallet-zap-setup" on:submit|preventDefault={publish}>
  <span class="bolt"><LightningIcon size={56} weight="fill" /></span>
  {#if finished}
    <div role="status">
      <h3>You can get zapped!</h3>
      <p class="mine">{finished}</p>
    </div>
    <button type="button" class="wallet-big-btn main" on:click={() => dispatch('done')}>Go to my wallet</button>
  {:else}
    <h3>{replacing ? 'Zaps go to another wallet' : 'Get zapped for your recipes'}</h3>
    <p>
      {#if replaces}
        Your profile has <strong>{replaces}</strong>. It will be replaced with this wallet's address:
      {:else if older}
        Your profile has an older kind of address, so people can already zap you. Many apps will use this
        wallet's address instead:
      {:else}
        Put a Lightning address on your profile so people can zap you.
      {/if}
    </p>
    {#if address}
      <p class="mine">{address}</p>
    {:else}
      <label class="pick">
        <input
          type="text"
          value={name}
          on:input={onType}
          disabled={busy}
          placeholder="yourname"
          aria-label="Name for your Lightning address"
          aria-describedby="zap-name-status"
          autocomplete="off"
          autocapitalize="none"
          autocorrect="off"
          spellcheck="false"
        />
        <span>@sats.zap.cooking</span>
      </label>
      <p id="zap-name-status" class="status" class:free={available === true} class:taken={available === false} role="status">
        {status}
      </p>
    {/if}
    {#if unread}
      <p>We couldn't read your profile, so it may already have an address. We'll check again before changing it.</p>
    {/if}
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    <button type="submit" class="wallet-big-btn main" disabled={busy || preparing || !canPublish}>
      {busy ? 'Turning on zaps...' : replacing ? 'Use this address' : 'Turn on zaps'}
    </button>
    <button type="button" class="wallet-big-btn" disabled={busy} on:click={() => dispatch('done')}>
      {replacing ? 'Keep my other address' : 'Not now'}
    </button>
  {/if}
</form>

<style>
  .zap-setup {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 0.75rem;
    padding: 1rem 0.25rem;
    text-align: center;
  }
  .bolt {
    justify-self: center;
    color: var(--color-primary);
  }
  h3 {
    font-size: 1.25rem;
    font-weight: 700;
    color: var(--color-text-primary);
  }
  p {
    font-size: 0.9375rem;
    line-height: 1.4;
    color: var(--color-caption);
    text-wrap: balance;
    overflow-wrap: anywhere;
  }
  .mine {
    font-size: 1.0625rem;
    font-weight: 600;
    color: var(--color-text-primary);
  }
  .pick {
    display: flex;
    align-items: center;
    min-height: 3rem;
    padding: 0 0.875rem;
    border: 1px solid var(--color-input-border);
    border-radius: 0.875rem;
    background: var(--color-input-bg);
    cursor: text;
  }
  .pick:focus-within {
    outline: 2px solid var(--color-primary);
    outline-offset: 1px;
  }
  .pick input {
    flex: 1;
    min-width: 0;
    width: 100%;
    padding: 0;
    border: 0;
    box-shadow: none;
    /* Smaller, and iPhones zoom in. */
    font-size: 1rem;
    color: var(--color-text-primary);
    background: transparent;
    outline: none;
  }
  .pick span {
    flex-shrink: 0;
    font-size: 0.9375rem;
    color: var(--color-caption);
  }
  .status {
    margin-top: -0.375rem;
    font-size: 0.875rem;
  }
  .status.free {
    color: var(--color-success);
  }
  .status.taken,
  .error {
    color: var(--color-danger);
  }
</style>
