<script lang="ts">
  import { browser } from '$app/environment';
  import { goto, afterNavigate } from '$app/navigation';
  import { standardRelays } from '$lib/consts';
  import TrashIcon from 'phosphor-svelte/lib/Trash';
  import GlobeIcon from 'phosphor-svelte/lib/Globe';
  import FlameIcon from 'phosphor-svelte/lib/Flame';
  import ForkKnifeIcon from 'phosphor-svelte/lib/ForkKnife';
  import CopyIcon from 'phosphor-svelte/lib/Copy';
  import CheckIcon from 'phosphor-svelte/lib/Check';
  import WalletIcon from 'phosphor-svelte/lib/Wallet';
  import CircleIcon from 'phosphor-svelte/lib/Circle';
  import BroadcastIcon from 'phosphor-svelte/lib/Broadcast';
  import PlugsIcon from 'phosphor-svelte/lib/Plugs';
  import SignOutIcon from 'phosphor-svelte/lib/SignOut';
  import ShieldCheckIcon from 'phosphor-svelte/lib/ShieldCheck';
  import WarningIcon from 'phosphor-svelte/lib/Warning';
  import ChatIcon from 'phosphor-svelte/lib/ChatCircle';
  import Button from '../../components/Button.svelte';
  import Modal from '../../components/Modal.svelte';
  import Accordion from '../../components/Accordion.svelte';
  import FreshSettings from '../../components/FreshSettings.svelte';
  import LazarusRecoverySection from '../../components/LazarusRecoverySection.svelte';
  import PasskeyVaultSection from '../../components/PasskeyVaultSection.svelte';
  import AccountNudgeItem from '../../components/AccountNudgeItem.svelte';
  import { markBackupSaved } from '$lib/accountNudge';
  import { resolveSecuritySections, resolveDisplayPubkey } from '$lib/securitySections';
  import { nip19 } from 'nostr-tools';
  import { theme, type Theme } from '$lib/themeStore';
  import LandingThemePicker from '../../components/landing/LandingThemePicker.svelte';
  import { displayCurrency, SUPPORTED_CURRENCIES, type CurrencyCode } from '$lib/currencyStore';
  import { getAuthManager, type NIP46ConnectionInfo } from '$lib/authManager';
  import { okToSignOut } from '$lib/signOutWarning';
  import { rememberOwnRecord } from '$lib/membership/renewNotice';
  import { signNip98AuthHeader } from '$lib/nip98';
  import {
    userPublickey,
    ndk,
    ndkReady,
    switchRelays,
    ndkSwitching,
    getCurrentRelays,
    type RelayMode
  } from '$lib/nostr';
  import { wallets, navBalanceVisible, setNavBalanceVisible } from '$lib/wallet/walletStore';
  import { openWallet } from '$lib/wallet/walletModalStore';
  import { bitcoinConnectEnabled, bitcoinConnectWalletInfo } from '$lib/wallet/bitcoinConnect';
  import { weblnConnected, weblnWalletName } from '$lib/wallet/webln';
  import {
    oneTapZapEnabled,
    oneTapZapAmount,
    defaultZapMessage,
    setOneTapZapEnabled,
    setOneTapZapAmount,
    setDefaultZapMessage,
    MAX_ONE_TAP_ZAP_AMOUNT,
    MAX_ZAP_MESSAGE_LENGTH
  } from '$lib/autoZapSettings';
  import { hellthreadThreshold } from '$lib/hellthreadFilterSettings';
  import { hideImagelessRecipesSetting } from '$lib/recipeImageFilterSettings';
  import { timerSettings, saveTimerSettings, loadTimerSettings } from '$lib/timerSettings';
  import {
    startSection,
    loadStartSectionSettings,
    saveStartSection,
    type StartSection
  } from '$lib/startSectionSettings';
  import { POW_LEVELS, POW_DEFAULT_BITS, powLevelFor } from '$lib/pow';
  import {
    fetchUserTrustProvider,
    publishTrustProvider,
    clearTrustProvider,
    type TrustProvider
  } from '$lib/marketplace/kitchens';
  import LightningIcon from 'phosphor-svelte/lib/Lightning';
  import ClockIcon from 'phosphor-svelte/lib/Clock';
  import HammerIcon from 'phosphor-svelte/lib/Hammer';
  import { getConnectionManager } from '$lib/connectionManager';
  import SparkLogo from '../../components/icons/SparkLogo.svelte';
  import NwcLogo from '../../components/icons/NwcLogo.svelte';
  import WeblnLogo from '../../components/icons/WeblnLogo.svelte';
  import BitcoinConnectLogo from '../../components/icons/BitcoinConnectLogo.svelte';
  import { onMount, tick } from 'svelte';
  import { get } from 'svelte/store';
  import MembershipBadge from '../../components/MembershipBadge.svelte';
  import type { MembershipTier } from '$lib/membershipStore';

  // Web of Trust state
  let wotProvider: TrustProvider | null = null;
  let wotLoading = false;
  let wotSaving = false;
  let wotMessage: { type: 'success' | 'error'; text: string } | null = null;
  let wotMode: 'global' | 'custom' = 'global';
  let wotPubkey = '';
  let wotRelay = '';
  let wotHasChanges: boolean = false;

  const KNOWN_WOT_PROVIDERS = [
    {
      name: 'Brainstorm',
      description: 'Web-of-trust scores via NIP-85 (brainstorm.world)',
      pubkey: '7f7e197e115741d021f2cf93666dc368ab97b2da63918daf436b8a4ea42d4e52',
      relay: 'wss://scores.brainstorm.world'
    }
  ];

  $: wotHasChanges = (() => {
    if (wotMode === 'global') return wotProvider !== null;
    if (!wotPubkey.trim()) return false;
    if (!wotProvider) return true;
    return (
      wotProvider.servicePubkey !== wotPubkey.trim() ||
      (wotProvider.relayHint || '') !== wotRelay.trim()
    );
  })();

  async function loadWotProvider() {
    if (!$userPublickey) return;
    wotLoading = true;
    try {
      wotProvider = await fetchUserTrustProvider($ndk, $userPublickey);
      if (wotProvider) {
        wotMode = 'custom';
        wotPubkey = wotProvider.servicePubkey;
        wotRelay = wotProvider.relayHint || '';
      } else {
        wotMode = 'global';
        wotPubkey = '';
        wotRelay = '';
      }
    } catch (e) {
      console.error('Failed to load WoT provider:', e);
    } finally {
      wotLoading = false;
    }
  }

  function selectWotProvider(provider: (typeof KNOWN_WOT_PROVIDERS)[0]) {
    wotMode = 'custom';
    wotPubkey = provider.pubkey;
    wotRelay = provider.relay;
  }

  async function saveWotProvider() {
    wotSaving = true;
    wotMessage = null;
    try {
      if (wotMode === 'global') {
        const result = await clearTrustProvider($ndk);
        if (result.success) {
          wotProvider = null;
          wotMessage = { type: 'success', text: 'Switched to global Web of Trust scoring' };
        } else {
          wotMessage = { type: 'error', text: result.error || 'Failed to save' };
        }
      } else {
        const pubkey = wotPubkey.trim();
        if (!pubkey || !/^[0-9a-f]{64}$/.test(pubkey)) {
          wotMessage = { type: 'error', text: 'Invalid pubkey — must be 64 hex characters' };
          wotSaving = false;
          return;
        }
        const provider: TrustProvider = {
          servicePubkey: pubkey,
          relayHint: wotRelay.trim() || undefined
        };
        const result = await publishTrustProvider($ndk, provider);
        if (result.success) {
          wotProvider = provider;
          wotMessage = { type: 'success', text: 'Trust provider saved' };
        } else {
          wotMessage = { type: 'error', text: result.error || 'Failed to save' };
        }
      }
    } catch {
      wotMessage = { type: 'error', text: 'Something went wrong' };
    } finally {
      wotSaving = false;
    }
  }

  // Relays state
  let relays: string[] = [];
  let newRelay = '';
  let connectedRelays: string[] = [];
  let savingRelays = false;

  // NIP-65 announced relays
  interface NIP65Relays {
    readWrite: string[];
    writeOnly: string[];
    readOnly: string[];
    lastUpdated: number | null;
  }
  let nip65Relays: NIP65Relays = { readWrite: [], writeOnly: [], readOnly: [], lastUpdated: null };
  let loadingNip65 = false;

  function removeRelay(index: number) {
    relays.splice(index, 1);
    relays = [...relays];
  }

  function addRelay() {
    if (newRelay && newRelay.startsWith('wss://')) {
      relays.push(newRelay);
      newRelay = '';
      relays = [...relays];
    }
  }

  async function saveRelays() {
    addRelay();
    if (relays.length === 0) {
      return;
    }

    savingRelays = true;
    try {
      // Use 'default' mode when switching relays from settings
      await switchRelays('default', relays);
      // Update connected relays after switch
      updateConnectedRelays();
    } catch (error) {
      console.error('Failed to switch relays:', error);
      if (browser) {
        alert('Failed to switch relays. Please check your relay URLs and try again.');
      }
    } finally {
      savingRelays = false;
    }
  }

  // Check relay connection status
  function updateConnectedRelays() {
    const cm = getConnectionManager();
    if (cm) {
      connectedRelays = cm.getConnectedRelays();
    }
  }

  // Fetch NIP-65 relay list (kind:10002)
  async function fetchNIP65Relays() {
    const pubkey = get(userPublickey);
    if (!pubkey) return;

    loadingNip65 = true;
    try {
      await ndkReady;
      const ndkInstance = get(ndk);

      const events = await ndkInstance.fetchEvents({
        kinds: [10002],
        authors: [pubkey],
        limit: 1
      });

      if (events.size > 0) {
        const event = Array.from(events)[0];
        const readWrite: string[] = [];
        const writeOnly: string[] = [];
        const readOnly: string[] = [];

        for (const tag of event.tags) {
          if (tag[0] !== 'r' || !tag[1]) continue;
          const relay = tag[1];
          const marker = tag[2]?.toLowerCase();

          if (!marker) {
            readWrite.push(relay);
          } else if (marker === 'write') {
            writeOnly.push(relay);
          } else if (marker === 'read') {
            readOnly.push(relay);
          }
        }

        nip65Relays = {
          readWrite,
          writeOnly,
          readOnly,
          lastUpdated: event.created_at ? event.created_at * 1000 : null
        };
      }
    } catch (err) {
      console.error('[Settings] Failed to fetch NIP-65 relays:', err);
    } finally {
      loadingNip65 = false;
    }
  }

  // Keys state
  let sk: string | null = null;
  let pk: string | null = null;
  let authMethod: string | null = null;
  let nip46Info: NIP46ConnectionInfo | null = null;
  let disconnectingBunker = false;
  let disconnectingSession = false;
  let showDisconnectConfirm = false;
  let privateKeyRevealed = false;

  // Live AuthManager session method ('nip07' | 'privateKey' | 'passkey' |
  // 'nip46' | null). Drives which per-method Security section renders — see
  // resolveSecuritySections. Distinct from `authMethod` (the persisted
  // localStorage flag, which only ever holds 'nip46').
  let sessionMethod: string | null = null;

  // The private key comes from the auth manager (in-memory signer first):
  // passkey-vault sessions keep the nsec ONLY in memory, so reading
  // localStorage alone would hide the reveal/export UI from enrolled users.
  function refreshKeyState() {
    if (!browser) return;
    const authManager = getAuthManager();
    const state = authManager?.getState();
    sk = authManager?.getSessionPrivateKeyHex() ?? localStorage.getItem('nostrcooking_privateKey');
    // Live state first: auth flows notify subscribers BEFORE persisting, so
    // a localStorage-only read here can race the write and miss the pubkey.
    pk = resolveDisplayPubkey(
      state?.publicKey,
      localStorage.getItem('nostrcooking_loggedInPublicKey')
    );
    authMethod = localStorage.getItem('nostrcooking_authMethod');
    sessionMethod = state?.authMethod ?? null;
  }

  $: securitySection = resolveSecuritySections({ sk, storedAuthMethod: authMethod, sessionMethod });

  if (browser) {
    relays = getCurrentRelays();
    refreshKeyState();

    const authManager = getAuthManager();
    if (authManager) {
      nip46Info = authManager.getNIP46Info();
    }
  }

  // The account nudge (and /settings#security links) open Security in place.
  let securityOpen = false;

  async function openSecurity() {
    securityOpen = true;
    await tick();
    document.getElementById('security')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // Runs on arrival and on same-page hash links (the bell's nudge).
  afterNavigate(({ to }) => {
    if (to?.url.hash === '#security') openSecurity();
  });

  onMount(() => {
    updateConnectedRelays();
    fetchNIP65Relays();
    fetchMembershipStatus();
    loadWotProvider();
    loadTimerSettings();
    loadStartSectionSettings();
    // Update connection status periodically
    const interval = setInterval(updateConnectedRelays, 5000);
    // Keep the key display in sync with auth changes (e.g. a passkey unlock
    // or enrollment happening while this page is mounted). On a HARD load of
    // /settings the page mounts before the layout's onMount has created the
    // AuthManager (Svelte mounts children first), so a one-shot subscribe
    // here silently attaches nothing and the post-unlock state change is
    // never observed — retry briefly until the manager exists.
    // TODO(follow-up): expose an AuthManager-ready signal from the layout
    // instead of polling for it here.
    let unsubAuth: (() => void) | null = null;
    let authRetry: ReturnType<typeof setInterval> | null = null;
    const attachAuthSubscription = (): boolean => {
      const am = getAuthManager();
      if (!am) return false;
      unsubAuth = am.subscribe(() => refreshKeyState());
      refreshKeyState();
      return true;
    };
    if (!attachAuthSubscription()) {
      let tries = 0;
      authRetry = setInterval(() => {
        if (attachAuthSubscription() || ++tries >= 20) {
          if (authRetry) clearInterval(authRetry);
          authRetry = null;
          if (!unsubAuth) {
            console.warn(
              '[Settings] AuthManager never became available — session key display may be stale'
            );
          }
        }
      }, 500);
    }
    return () => {
      clearInterval(interval);
      if (authRetry) clearInterval(authRetry);
      unsubAuth?.();
    };
  });

  async function disconnectBunker() {
    if (!browser) return;
    showDisconnectConfirm = false;
    if (!(await okToSignOut())) return;
    disconnectingBunker = true;

    try {
      const authManager = getAuthManager();
      if (authManager) {
        await authManager.disconnectNIP46();
      }
      userPublickey.set('');
      goto('/login');
    } catch (error) {
      console.error('Failed to disconnect bunker:', error);
    } finally {
      disconnectingBunker = false;
    }
  }

  async function disconnectSession() {
    if (!browser) return;
    showDisconnectConfirm = false;
    if (!(await okToSignOut())) return;
    disconnectingSession = true;
    try {
      const authManager = getAuthManager();
      if (authManager) {
        await authManager.logout();
      }
      userPublickey.set('');
      goto('/login');
    } catch (error) {
      console.error('Failed to disconnect session:', error);
    } finally {
      disconnectingSession = false;
      showDisconnectConfirm = false;
    }
  }

  let showPrivkey = false;
  let copiedKey = '';

  // Membership state
  let membershipLoading = false;
  /** The check itself failed (503/network): show a retry, not the free-tier pitch. */
  let membershipUnavailable = false;
  let membershipData: {
    found: boolean;
    owner?: boolean;
    isActive?: boolean;
    isExpired?: boolean;
    member?: {
      pubkey: string;
      tier: MembershipTier;
      status: string;
      subscription_end: string;
      subscription_start: string;
      payment_id: string;
      payment_method: string;
    };
  } | null = null;
  let portalLoading = false;

  async function copyToClipboard(text: string, keyType: string) {
    if (browser) {
      try {
        await navigator.clipboard.writeText(text);
        // A landed copy of the private key counts as a saved backup.
        if (keyType === 'private' && pk) markBackupSaved(pk);
        copiedKey = keyType;
        setTimeout(() => {
          copiedKey = '';
        }, 2000);
      } catch (err) {
        console.error('Failed to copy: ', err);
      }
    }
  }

  // Membership functions
  async function fetchMembershipStatus() {
    if (!pk) return;
    const pubkey = pk;
    membershipLoading = true;
    try {
      // NIP-98 auth proves we own this pubkey, unlocking the full
      // record (expiry, payment method). Without a signer we fall back
      // to the public shape — tier badge only.
      const bodyString = JSON.stringify({ pubkey });
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      try {
        headers.Authorization = await signNip98AuthHeader($ndk, {
          method: 'POST',
          url: `${location.origin}/api/membership/check-status`,
          bodyString
        });
      } catch {
        // No signer available — public shape is fine.
      }
      const res = await fetch('/api/membership/check-status', {
        method: 'POST',
        headers,
        body: bodyString
      });
      if (res.ok) {
        membershipData = await res.json();
        if (membershipData) rememberOwnRecord(pubkey, membershipData);
        membershipUnavailable = false;
      } else {
        membershipUnavailable = true;
      }
    } catch (error) {
      console.error('Failed to fetch membership status:', error);
      membershipUnavailable = true;
    } finally {
      membershipLoading = false;
    }
  }

  async function openCustomerPortal() {
    if (!pk) return;
    portalLoading = true;
    try {
      // NIP-98 auth proves we own this pubkey. Required, not optional:
      // the portal is the full billing console, so the endpoint refuses
      // an unsigned request rather than degrading like check-status.
      const bodyString = JSON.stringify({
        pubkey: pk,
        returnUrl: window.location.href
      });
      const res = await fetch('/api/stripe/create-portal-session', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: await signNip98AuthHeader($ndk, {
            method: 'POST',
            url: `${location.origin}/api/stripe/create-portal-session`,
            bodyString
          })
        },
        body: bodyString
      });
      if (res.ok) {
        const { url } = await res.json();
        window.location.href = url;
      }
    } catch (error) {
      console.error('Failed to open customer portal:', error);
    } finally {
      portalLoading = false;
    }
  }

  // Auto-subscribe so client navigation releases the appearance listener.
  $: selectedTheme = $theme;

  function handleThemeChange(newTheme: Theme) {
    selectedTheme = newTheme;
    theme.setTheme(newTheme);
  }

  // Currency state
  let selectedCurrency: CurrencyCode = 'USD';

  if (browser) {
    displayCurrency.subscribe((value) => {
      selectedCurrency = value;
    });
  }

  // Hellthread threshold state
  let currentThreshold = $hellthreadThreshold;

  function handleThresholdChange() {
    hellthreadThreshold.setThreshold(currentThreshold);
  }

  function handleCurrencyChange(newCurrency: CurrencyCode) {
    selectedCurrency = newCurrency;
    displayCurrency.setCurrency(newCurrency);
  }

  function getEncodedPrivateKey(): string {
    if (!sk) return '';
    try {
      const match = sk.match(/.{1,2}/g);
      if (!match) {
        return sk;
      }
      const bytes = new Uint8Array(match.map((byte) => parseInt(byte, 16)));
      return nip19.nsecEncode(bytes);
    } catch (error) {
      console.error('Error encoding private key:', error);
      return sk;
    }
  }

  // Helper to normalize relay URL for comparison
  function normalizeRelayUrl(url: string): string {
    return url
      .toLowerCase()
      .replace(/^wss?:\/\//, '')
      .replace(/\/+$/, '');
  }

  // Build a reactive Set of connected relay URLs for efficient lookup
  $: connectedRelaySet = new Set(connectedRelays.map(normalizeRelayUrl));

  // Wallet info
  $: connectedWallets = $wallets;
  $: activeWallet = connectedWallets.find((w) => w.active);
  // Check if user has an in-app wallet (Spark kind=4 or NWC kind=3) for auto-zap
  $: hasInAppWallet = $wallets.some((w) => w.kind === 3 || w.kind === 4);
  $: hasNavWallet =
    connectedWallets.length > 0 ||
    $weblnConnected ||
    ($bitcoinConnectEnabled && $bitcoinConnectWalletInfo.connected);

  function getWalletTypeName(kind: number): string {
    switch (kind) {
      case 1:
        return 'WebLN';
      case 3:
        return 'NWC';
      case 4:
        return 'Spark';
      default:
        return 'Unknown';
    }
  }

  // How the member paid, in the member's words rather than ours. Never render
  // the stored value: it carries our processor's name ('lightning_strike') and
  // internal states ('lightning_simulated') that mean nothing to the person
  // reading their own membership record.
  //
  // The vocabulary is the member-relay ledger's, not this repo's. Four of these
  // are writable by hand from the pantry admin's Payment Method dropdown
  // (member-relay admin/public/index.html:527-532), and 'lightning' is the
  // default parameter on POST /api/members (api/index.ts:205) — so it is the
  // likeliest value in the whole column, not an edge case. Labels here match
  // that dropdown's wording so a member and an admin read the same word off the
  // same record.
  function getPaymentMethodName(method: string | undefined | null): string {
    switch (method) {
      case 'stripe':
      case 'card':
        return 'Credit Card';
      case 'lightning_strike':
      case 'lightning':
        return 'Lightning';
      case 'onchain':
      case 'bitcoin':
        return 'On-chain';
      case 'gift':
        return 'Complimentary';
      case 'manual':
        // Says only what is certain: a person entered this record. It must not
        // read as 'Complimentary' — whether money moved is a separate question
        // and conflating them would erase the distinction the ledger needs.
        return 'Recorded manually';
      case 'lightning_simulated':
        // Deliberately not 'Lightning'. A record written by the simulation
        // endpoint must not tell a member they paid for something.
        return 'Lightning (simulated)';
      default:
        // Absent means no payment method; present-but-unmapped means one we
        // have no label for yet, which is not the same thing as none.
        return method ? 'Other' : 'None';
    }
  }
</script>

<svelte:head>
  <title>Settings - zap.cooking</title>
</svelte:head>

<div class="max-w-2xl">
  <h1 class="mb-6">Settings</h1>

  <div class="flex flex-col gap-4">
    <AccountNudgeItem where="settings" on:act={openSecurity} />

    <!-- Appearance Section -->
    <Accordion title="Appearance" open={true}>
      <div class="flex flex-col gap-4">
        <div>
          <p class="text-sm font-medium mb-3" style="color: var(--color-text-primary)">Theme</p>
          <p class="text-xs text-caption mb-3">Choose how Zap.Cooking looks to you.</p>
        </div>

        <div class="flex gap-2" role="group" aria-label="Color mode">
          <button
            type="button"
            class="px-4 py-2 rounded-full text-sm font-medium transition-colors
              {selectedTheme === 'light'
              ? 'bg-action text-on-action'
              : 'bg-secondary hover:bg-accent-gray'}"
            style={selectedTheme !== 'light' ? 'color: var(--color-text-primary)' : ''}
            aria-pressed={selectedTheme === 'light'}
            on:click={() => handleThemeChange('light')}
          >
            Light
          </button>
          <button
            type="button"
            class="px-4 py-2 rounded-full text-sm font-medium transition-colors
              {selectedTheme === 'dark'
              ? 'bg-action text-on-action'
              : 'bg-secondary hover:bg-accent-gray'}"
            style={selectedTheme !== 'dark' ? 'color: var(--color-text-primary)' : ''}
            aria-pressed={selectedTheme === 'dark'}
            on:click={() => handleThemeChange('dark')}
          >
            Dark
          </button>
          <button
            type="button"
            class="px-4 py-2 rounded-full text-sm font-medium transition-colors
              {selectedTheme === 'system'
              ? 'bg-action text-on-action'
              : 'bg-secondary hover:bg-accent-gray'}"
            style={selectedTheme !== 'system' ? 'color: var(--color-text-primary)' : ''}
            aria-pressed={selectedTheme === 'system'}
            on:click={() => handleThemeChange('system')}
          >
            System
          </button>
        </div>

        <LandingThemePicker label="Style" inApp />

        <!-- Start section: where the app opens on sign-in or a cold visit.
             Saved per account (NIP-78) with local + cookie mirrors, so the
             `/` redirect and post-login goto() both honor it — see
             $lib/startSectionSettings.ts. -->
        <div
          class="pt-4 flex flex-col gap-3"
          style="border-top: 1px solid var(--color-input-border);"
        >
          <div>
            <p class="text-sm font-medium mb-3" style="color: var(--color-text-primary)">Start section</p>
            <p class="text-xs text-caption mb-3">Where the app takes you when you sign in or open zap.cooking.</p>
          </div>

          <div class="flex flex-wrap gap-2" role="group" aria-label="Start section">
            <button
              type="button"
              aria-pressed={$startSection === 'explore'}
              class="flex items-center gap-1.5 px-4 py-2 rounded-full text-sm font-medium transition-colors
                {$startSection === 'explore'
                ? 'bg-action text-on-action'
                : 'bg-secondary hover:bg-accent-gray'}"
              style={$startSection !== 'explore' ? 'color: var(--color-text-primary)' : ''}
              on:click={() => saveStartSection('explore')}
            >
              <GlobeIcon size={16} />
              Explore
            </button>
            <button
              type="button"
              aria-pressed={$startSection === 'feed'}
              class="flex items-center gap-1.5 px-4 py-2 rounded-full text-sm font-medium transition-colors
                {$startSection === 'feed'
                ? 'bg-action text-on-action'
                : 'bg-secondary hover:bg-accent-gray'}"
              style={$startSection !== 'feed' ? 'color: var(--color-text-primary)' : ''}
              on:click={() => saveStartSection('feed')}
            >
              <FlameIcon size={16} />
              Feed
            </button>
            <button
              type="button"
              aria-pressed={$startSection === 'recipes'}
              class="flex items-center gap-1.5 px-4 py-2 rounded-full text-sm font-medium transition-colors
                {$startSection === 'recipes'
                ? 'bg-action text-on-action'
                : 'bg-secondary hover:bg-accent-gray'}"
              style={$startSection !== 'recipes' ? 'color: var(--color-text-primary)' : ''}
              on:click={() => saveStartSection('recipes')}
            >
              <ForkKnifeIcon size={16} />
              Recipes
            </button>
          </div>
        </div>
      </div>
    </Accordion>

    <!-- Posting Section -->
    <Accordion title="Posting" open={false}>
      <div class="flex flex-col gap-4">
        <p class="text-xs text-caption">Configure how notes are sent.</p>

        <div class="p-4 rounded-xl" style="border: 1px solid var(--color-input-border);">
          <div class="flex items-center justify-between">
            <div class="flex-1">
              <div class="flex items-center gap-2">
                <ClockIcon size={18} class="text-primary" />
                <span class="font-medium" style="color: var(--color-text-primary)">Send countdown</span>
              </div>
              <p class="text-sm text-caption mt-1">Shows a timer before posting so you can cancel or send immediately.</p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={$timerSettings.postCountdownEnabled}
              aria-label="Enable send countdown"
              class="relative w-12 h-7 rounded-full transition-colors cursor-pointer {$timerSettings.postCountdownEnabled ? 'bg-action' : 'bg-[var(--color-input-border)]'}"
              on:click={() => saveTimerSettings({ ...$timerSettings, postCountdownEnabled: !$timerSettings.postCountdownEnabled })}
            >
              <span class="absolute top-1 left-1 w-5 h-5 bg-on-action rounded-full shadow transition-transform {$timerSettings.postCountdownEnabled ? 'translate-x-5' : ''}"></span>
            </button>
          </div>

          {#if $timerSettings.postCountdownEnabled}
            <div class="mt-4 pt-4 border-t" style="border-color: var(--color-input-border);">
              <p class="text-sm font-medium mb-2" style="color: var(--color-text-primary)">Duration</p>
              <div class="flex gap-2 flex-wrap">
                {#each [5, 10, 15, 30] as secs}
                  <button
                    type="button"
                    aria-pressed={$timerSettings.postCountdownSecs === secs}
                    class="px-3 py-1.5 rounded-full text-sm font-medium transition-colors {$timerSettings.postCountdownSecs === secs ? 'bg-action text-on-action' : 'bg-secondary hover:bg-accent-gray'}"
                    style={$timerSettings.postCountdownSecs !== secs ? 'color: var(--color-text-primary)' : ''}
                    on:click={() => saveTimerSettings({ ...$timerSettings, postCountdownSecs: secs })}
                  >{secs}s</button>
                {/each}
              </div>
            </div>
            <div class="mt-3 pt-3 border-t" style="border-color: var(--color-input-border);">
              <div class="flex items-center justify-between">
                <div class="flex-1">
                  <p class="text-sm font-medium" style="color: var(--color-text-primary)">Include replies</p>
                  <p class="text-xs text-caption mt-0.5">Also apply countdown when posting replies.</p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={$timerSettings.postCountdownIncludesReplies}
                  aria-label="Apply countdown to replies"
                  class="relative w-12 h-7 rounded-full transition-colors cursor-pointer {$timerSettings.postCountdownIncludesReplies ? 'bg-action' : 'bg-[var(--color-input-border)]'}"
                  on:click={() => saveTimerSettings({ ...$timerSettings, postCountdownIncludesReplies: !$timerSettings.postCountdownIncludesReplies })}
                >
                  <span class="absolute top-1 left-1 w-5 h-5 bg-on-action rounded-full shadow transition-transform {$timerSettings.postCountdownIncludesReplies ? 'translate-x-5' : ''}"></span>
                </button>
              </div>
            </div>
          {/if}
        </div>

        <!-- Proof of work. Off by default, because unlike every other setting
             here this one spends the user's own time before each post rather
             than costing nothing. -->
        <div class="p-4 rounded-xl" style="border: 1px solid var(--color-input-border);">
          <div class="flex items-center justify-between">
            <div class="flex-1">
              <div class="flex items-center gap-2">
                <HammerIcon size={18} class="text-primary" />
                <span class="font-medium" style="color: var(--color-text-primary)"
                  >Proof of work</span
                >
              </div>
              <p class="text-sm text-caption mt-1">
                Mines a NIP-13 nonce into each note before it is signed. Relays and clients
                that weigh proof of work will rank or accept your notes accordingly.
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={$timerSettings.powBits !== null}
              aria-label="Enable proof of work"
              class="relative w-12 h-7 rounded-full transition-colors cursor-pointer {$timerSettings.powBits !==
              null
                ? 'bg-action'
                : 'bg-[var(--color-input-border)]'}"
              on:click={() =>
                saveTimerSettings({
                  ...$timerSettings,
                  powBits: $timerSettings.powBits === null ? POW_DEFAULT_BITS : null
                })}
            >
              <span
                class="absolute top-1 left-1 w-5 h-5 bg-on-action rounded-full shadow transition-transform {$timerSettings.powBits !==
                null
                  ? 'translate-x-5'
                  : ''}"
              ></span>
            </button>
          </div>

          {#if $timerSettings.powBits !== null}
            <div class="mt-4 pt-4 border-t" style="border-color: var(--color-input-border);">
              <p class="text-sm font-medium mb-2" style="color: var(--color-text-primary)">
                Difficulty
              </p>
              <div class="flex gap-2 flex-wrap">
                {#each POW_LEVELS as level (level.bits)}
                  <button
                    type="button"
                    aria-pressed={$timerSettings.powBits === level.bits}
                    class="px-3 py-1.5 rounded-full text-sm font-medium transition-colors {$timerSettings.powBits ===
                    level.bits
                      ? 'bg-action text-on-action'
                      : 'bg-secondary hover:bg-accent-gray'}"
                    style={$timerSettings.powBits !== level.bits
                      ? 'color: var(--color-text-primary)'
                      : ''}
                    on:click={() => saveTimerSettings({ ...$timerSettings, powBits: level.bits })}
                  >{level.bits} bits</button>
                {/each}
              </div>
              <!-- Each step is two bits, which is four times the work, so the
                   line under the chips carries what the rung costs — the half
                   a number cannot say. -->
              <p class="text-xs text-caption mt-2">
                {powLevelFor($timerSettings.powBits).cost} Each step up is four times the work,
                and the composer can still change it per note.
              </p>
            </div>
          {/if}
        </div>
      </div>
    </Accordion>

    <!-- Membership Section -->
    <Accordion title="Membership" open={false}>
      <div class="flex flex-col gap-4">
        {#if membershipLoading}
          <div class="text-sm text-caption italic">Loading membership status...</div>
        {:else if membershipData?.found && membershipData.member}
          {@const member = membershipData.member}
          {@const validTier = member.tier || 'open'}
          {@const expiryDate = new Date(member.subscription_end)}

          <!-- Current Plan + Details -->
          <div class="flex items-center gap-3 mb-2">
            <MembershipBadge tier={validTier} size="lg" showLabel />
            {#if membershipData.isActive}
              <span
                class="text-xs px-2 py-0.5 rounded-full bg-green-500/20 text-green-600 dark:text-green-400"
                >Active</span
              >
            {:else if membershipData.isExpired}
              <span class="text-xs px-2 py-0.5 rounded-full bg-red-500/20 text-red-500"
                >Expired</span
              >
            {/if}
          </div>

          <div class="flex flex-col gap-2 text-sm">
            <!-- Only present on the NIP-98 owner-tier response; the public shape carries no expiry -->
            {#if member.subscription_end}
              <div class="flex justify-between">
                <span class="text-caption">{membershipData.isExpired ? 'Expired' : 'Expires'}</span>
                <span style="color: var(--color-text-primary)">
                  {expiryDate.toLocaleDateString('en-US', {
                    year: 'numeric',
                    month: 'long',
                    day: 'numeric'
                  })}
                </span>
              </div>
            {/if}
            <div class="flex justify-between">
              <span class="text-caption">Payment</span>
              <span style="color: var(--color-text-primary)">
                {getPaymentMethodName(member.payment_method)}
              </span>
            </div>
          </div>

          <!-- Actions -->
          <div class="flex flex-col gap-2">
            {#if member.payment_method === 'stripe' && membershipData.isActive}
              <Button on:click={openCustomerPortal} disabled={portalLoading}>
                {portalLoading ? 'Opening...' : 'Manage Subscription'}
              </Button>
            {/if}
            {#if member.tier === 'cook_plus' && membershipData.isActive}
              <button
                type="button"
                class="w-full px-4 py-2 bg-secondary hover:bg-accent-gray rounded-lg text-sm font-medium transition-colors"
                style="color: var(--color-text-primary)"
                on:click={() => goto('/membership')}
              >
                Upgrade to Pro Kitchen
              </button>
            {/if}
          </div>

          {#if membershipData.isExpired}
            <div
              class="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg p-3"
            >
              <p class="text-xs text-red-700 dark:text-red-300">
                Your membership has expired. Renew to keep your benefits.
              </p>
            </div>
            <Button on:click={() => goto('/membership')}>Renew Membership</Button>
          {/if}
        {:else if membershipUnavailable}
          <div class="p-4 rounded-xl text-center" style="border: 1px solid var(--color-input-border);">
            <p class="text-sm" style="color: var(--color-text-secondary)">We couldn't load your membership right now.</p>
          </div>
          <Button on:click={fetchMembershipStatus}>Try again</Button>
        {:else}
          <!-- No membership / Free tier -->
          <div
            class="p-4 rounded-xl text-center"
            style="border: 1px solid var(--color-input-border);"
          >
            <p class="text-sm font-medium" style="color: var(--color-text-primary)">
              Welcome Table
            </p>
            <p class="text-xs text-caption mt-1">Free tier — browse, create, and share recipes.</p>
          </div>
          <Button on:click={() => goto('/membership')}>Explore Membership Plans</Button>
        {/if}
      </div>
    </Accordion>

    <!-- Relays Section -->
    <Accordion title="Relays" open={false}>
      <div class="flex flex-col gap-6">
        <!-- NIP-65 Announced Relays -->
        <div>
          <div class="flex items-center gap-2 mb-2">
            <BroadcastIcon size={18} class="text-primary" />
            <p class="text-sm font-medium" style="color: var(--color-text-primary)">
              Your Announced Relays (NIP-65)
            </p>
          </div>
          <p class="text-xs text-caption mb-3">
            These are your publicly announced relay preferences from your kind:10002 event.
          </p>

          {#if loadingNip65}
            <div class="text-sm text-caption italic">Loading...</div>
          {:else if nip65Relays.readWrite.length === 0 && nip65Relays.writeOnly.length === 0 && nip65Relays.readOnly.length === 0}
            <div class="bg-secondary p-3 rounded-lg text-sm text-caption italic">
              No NIP-65 relay list found. Your relay preferences aren't published yet.
            </div>
          {:else}
            {#if nip65Relays.lastUpdated}
              <div class="text-xs text-caption mb-3">
                Last updated: {new Date(nip65Relays.lastUpdated).toLocaleString()}
              </div>
            {/if}

            <div class="flex flex-col gap-3">
              {#if nip65Relays.readWrite.length > 0}
                <div>
                  <p class="text-xs font-medium text-caption mb-1.5">
                    Read & Write ({nip65Relays.readWrite.length})
                  </p>
                  <div class="flex flex-col gap-1">
                    {#each nip65Relays.readWrite as relay}
                      <div class="flex items-center gap-2 bg-secondary px-3 py-2 rounded-lg">
                        <CircleIcon
                          size={8}
                          weight="fill"
                          class={connectedRelaySet.has(normalizeRelayUrl(relay))
                            ? 'text-green-500'
                            : 'text-caption'}
                        />
                        <span
                          class="text-xs font-mono truncate"
                          style="color: var(--color-text-primary)">{relay}</span
                        >
                      </div>
                    {/each}
                  </div>
                </div>
              {/if}

              {#if nip65Relays.writeOnly.length > 0}
                <div>
                  <p class="text-xs font-medium text-caption mb-1.5">
                    Write Only ({nip65Relays.writeOnly.length})
                  </p>
                  <div class="flex flex-col gap-1">
                    {#each nip65Relays.writeOnly as relay}
                      <div class="flex items-center gap-2 bg-secondary px-3 py-2 rounded-lg">
                        <CircleIcon
                          size={8}
                          weight="fill"
                          class={connectedRelaySet.has(normalizeRelayUrl(relay))
                            ? 'text-green-500'
                            : 'text-caption'}
                        />
                        <span
                          class="text-xs font-mono truncate"
                          style="color: var(--color-text-primary)">{relay}</span
                        >
                      </div>
                    {/each}
                  </div>
                </div>
              {/if}

              {#if nip65Relays.readOnly.length > 0}
                <div>
                  <p class="text-xs font-medium text-caption mb-1.5">
                    Read Only ({nip65Relays.readOnly.length})
                  </p>
                  <div class="flex flex-col gap-1">
                    {#each nip65Relays.readOnly as relay}
                      <div class="flex items-center gap-2 bg-secondary px-3 py-2 rounded-lg">
                        <CircleIcon
                          size={8}
                          weight="fill"
                          class={connectedRelaySet.has(normalizeRelayUrl(relay))
                            ? 'text-green-500'
                            : 'text-caption'}
                        />
                        <span
                          class="text-xs font-mono truncate"
                          style="color: var(--color-text-primary)">{relay}</span
                        >
                      </div>
                    {/each}
                  </div>
                </div>
              {/if}
            </div>
          {/if}
        </div>

        <!-- Manual Relay Configuration -->
        <div class="border-t border-[var(--color-input-border)] pt-4">
          <div class="flex items-center gap-2 mb-2">
            <PlugsIcon size={18} class="text-primary" />
            <p class="text-sm font-medium" style="color: var(--color-text-primary)">
              Manual Relay Configuration
            </p>
          </div>
          <p class="text-xs text-caption mb-3">
            These are the relays this app uses directly. Green dot indicates connected.
          </p>

          <div class="flex flex-col gap-0.5 mb-3">
            {#each relays as relay, index}
              <div class="flex items-center gap-2 bg-secondary px-3 py-2 rounded-lg">
                <CircleIcon
                  size={8}
                  weight="fill"
                  class={connectedRelaySet.has(normalizeRelayUrl(relay))
                    ? 'text-green-500'
                    : 'text-caption'}
                />
                <span
                  class="flex-1 text-xs font-mono truncate"
                  style="color: var(--color-text-primary)">{relay}</span
                >
                <button
                  type="button"
                  class="p-1.5 text-caption hover:text-red-500 transition-colors"
                  on:click={() => removeRelay(index)}
                  aria-label="Remove relay"
                >
                  <TrashIcon size={18} />
                </button>
              </div>
            {/each}
          </div>

          <div class="flex gap-2">
            <input
              bind:value={newRelay}
              placeholder="wss://relay.example.com"
              class="flex-1 p-3 rounded-lg text-sm"
              style="background-color: var(--color-input-bg); color: var(--color-text-primary); border: 1px solid var(--color-input-border);"
              on:keydown={(e) => e.key === 'Enter' && addRelay()}
            />
            <button
              type="button"
              class="px-4 py-2 bg-secondary hover:bg-accent-gray rounded-lg text-sm font-medium transition-colors"
              style="color: var(--color-text-primary)"
              on:click={addRelay}
            >
              Add
            </button>
          </div>

          <div class="text-xs text-caption mt-4">
            {connectedRelays.length} of {relays.length} relays connected
          </div>

          <div class="mt-4">
            <Button on:click={saveRelays} disabled={savingRelays || $ndkSwitching}>
              {#if savingRelays || $ndkSwitching}
                Switching relays...
              {:else}
                Save Changes
              {/if}
            </Button>
          </div>
        </div>
      </div>
    </Accordion>

    <!-- Wallet Section -->
    <Accordion title="Wallet" open={false}>
      <div class="flex flex-col gap-4">
        <p class="text-xs text-caption">Manage your Lightning wallet for zaps.</p>

        <!-- WebLN External Wallet (takes priority) -->
        {#if $weblnConnected}
          <div
            class="flex items-center gap-4 p-4 rounded-xl"
            style="border: 1px solid var(--color-input-border);"
          >
            <div
              class="w-10 h-10 rounded-full bg-gradient-to-br from-orange-500 to-amber-500 flex items-center justify-center flex-shrink-0"
            >
              <WeblnLogo size={24} className="text-white" />
            </div>
            <div class="flex-1">
              <p class="font-medium" style="color: var(--color-text-primary)">
                {$weblnWalletName || 'Browser Wallet'}
              </p>
              <p class="text-sm text-caption">WebLN</p>
            </div>
            <span
              class="text-xs px-2 py-1 rounded-full bg-green-500/20 text-green-600 dark:text-green-400"
              >Active</span
            >
          </div>
        {/if}

        <!-- Embedded wallets -->
        {#if connectedWallets.length > 0}
          <div class="flex flex-col gap-2">
            {#each connectedWallets as wallet}
              <div
                class="flex items-center gap-4 p-4 rounded-xl"
                style="border: 1px solid var(--color-input-border);"
              >
                {#if wallet.kind === 4}
                  <div
                    class="w-10 h-10 rounded-full bg-orange-500/20 flex items-center justify-center"
                  >
                    <SparkLogo size={24} className="text-orange-500" />
                  </div>
                {:else if wallet.kind === 3}
                  <div
                    class="w-10 h-10 rounded-full bg-purple-500/20 flex items-center justify-center"
                  >
                    <NwcLogo size={28} />
                  </div>
                {:else}
                  <div
                    class="w-10 h-10 rounded-full bg-amber-500/20 flex items-center justify-center"
                  >
                    <WalletIcon size={24} class="text-amber-500" weight="fill" />
                  </div>
                {/if}
                <div class="flex-1">
                  <p class="font-medium" style="color: var(--color-text-primary)">
                    {wallet.name}
                  </p>
                  <p class="text-sm text-caption">{getWalletTypeName(wallet.kind)}</p>
                </div>
                {#if wallet.active && !$weblnConnected}
                  <span
                    class="text-xs px-2 py-1 rounded-full bg-green-500/20 text-green-600 dark:text-green-400"
                    >Active</span
                  >
                {:else if $weblnConnected}
                  <span class="text-xs px-2 py-1 rounded-full bg-input text-caption"
                    >Paused</span
                  >
                {/if}
              </div>
            {/each}
          </div>
        {:else if $bitcoinConnectEnabled && !$weblnConnected}
          <div
            class="flex items-center gap-4 p-4 rounded-xl"
            style="border: 1px solid var(--color-input-border);"
          >
            <div class="w-10 h-10 rounded-full bg-orange-500 flex items-center justify-center">
              <BitcoinConnectLogo size={20} className="text-white" />
            </div>
            <div class="flex-1">
              <p class="font-medium" style="color: var(--color-text-primary)">External Wallet</p>
              <p class="text-sm text-caption">Bitcoin Connect</p>
            </div>
            <span
              class="text-xs px-2 py-1 rounded-full bg-green-500/20 text-green-600 dark:text-green-400"
              >Connected</span
            >
          </div>
        {:else if !$weblnConnected}
          <div
            class="p-4 rounded-xl text-center"
            style="border: 1px solid var(--color-input-border);"
          >
            <p class="text-sm text-caption">No wallets connected</p>
          </div>
        {/if}

        <div
          class="p-4 rounded-xl {!hasNavWallet ? 'opacity-50' : ''}"
          style="border: 1px solid var(--color-input-border);"
        >
          <div class="flex items-center justify-between">
            <div class="flex-1">
              <div class="font-medium" style="color: var(--color-text-primary)">Wallet Widget</div>
              <p class="text-sm text-caption mt-1">Show the wallet widget in the sidebar.</p>
            </div>
            <button
              role="switch"
              aria-checked={$navBalanceVisible}
              disabled={!hasNavWallet}
              class="relative w-12 h-7 rounded-full transition-colors {hasNavWallet
                ? 'cursor-pointer'
                : 'cursor-not-allowed'} {$navBalanceVisible
                ? 'bg-action'
                : 'bg-[var(--color-input-border)]'}"
              on:click={() => hasNavWallet && setNavBalanceVisible(!$navBalanceVisible)}
            >
              <span
                class="absolute top-1 left-1 w-5 h-5 bg-on-action rounded-full shadow transition-transform {$navBalanceVisible
                  ? 'translate-x-5'
                  : ''}"
              ></span>
            </button>
          </div>
          {#if !hasNavWallet}
            <p class="text-xs text-amber-500 mt-3">Connect a wallet to enable this setting.</p>
          {/if}
        </div>

        <Button on:click={() => openWallet()}>Manage Wallets</Button>
      </div>
    </Accordion>

    <!-- Zap Settings Section -->
    <Accordion title="Zap Settings" open={false}>
      <div class="flex flex-col gap-4">
        <p class="text-xs text-caption">Configure one-tap zap behavior for in-app wallets.</p>

        <!-- One-Tap Zap Toggle -->
        <div
          class="p-4 rounded-xl {!hasInAppWallet ? 'opacity-50' : ''}"
          style="border: 1px solid var(--color-input-border);"
        >
          <div class="flex items-center justify-between">
            <div class="flex-1">
              <div class="flex items-center gap-2">
                <LightningIcon size={18} weight="fill" class="text-amber-500" />
                <span class="font-medium" style="color: var(--color-text-primary)"
                  >One-Tap Zaps</span
                >
              </div>
              <p class="text-sm text-caption mt-1">Zap a preset amount instantly.</p>
            </div>
            <button
              role="switch"
              aria-checked={$oneTapZapEnabled}
              disabled={!hasInAppWallet}
              class="relative w-12 h-7 rounded-full transition-colors {hasInAppWallet
                ? 'cursor-pointer'
                : 'cursor-not-allowed'} {$oneTapZapEnabled && hasInAppWallet
                ? 'bg-action'
                : 'bg-[var(--color-input-border)]'}"
              on:click={() => hasInAppWallet && setOneTapZapEnabled(!$oneTapZapEnabled)}
            >
              <span
                class="absolute top-1 left-1 w-5 h-5 bg-on-action rounded-full shadow transition-transform {$oneTapZapEnabled
                  ? 'translate-x-5'
                  : ''}"
              ></span>
            </button>
          </div>

          <!-- Amount Setting -->
          {#if $oneTapZapEnabled && hasInAppWallet}
            <div class="mt-4 pt-4 border-t" style="border-color: var(--color-input-border);">
              <label
                class="block text-sm font-medium mb-2"
                style="color: var(--color-text-primary)"
              >
                Default zap amount
              </label>
              <div class="flex items-center gap-3">
                <input
                  type="number"
                  min="1"
                  max={MAX_ONE_TAP_ZAP_AMOUNT}
                  value={$oneTapZapAmount}
                  on:change={(e) => setOneTapZapAmount(parseInt(e.currentTarget.value) || 21)}
                  class="input w-32 text-center"
                />
                <span class="text-caption">sats</span>
              </div>
              <p class="text-xs text-caption mt-2">
                Your preferred zap amount. Pressing the zap button will instantly zap this amount.
              </p>
            </div>
          {/if}

          <!-- No in-app wallet warning -->
          {#if !hasInAppWallet}
            <p class="text-xs text-amber-500 mt-3">
              Connect a Spark or NWC wallet to enable one-tap zaps.
            </p>
          {/if}
        </div>

        <!-- Default Zap Message — applies to ALL zaps (both ZapModal and
             one-tap), not just one-tap, so it sits outside the one-tap
             wallet-gating block. Pre-fills the ZapModal message textarea
             on open; users can override per-zap. -->
        <div class="p-4 rounded-xl" style="border: 1px solid var(--color-input-border);">
          <label for="default-zap-message" class="block">
            <div class="flex items-center gap-2 mb-1">
              <ChatIcon size={18} weight="fill" class="text-amber-500" />
              <span class="font-medium" style="color: var(--color-text-primary)"
                >Default zap message</span
              >
            </div>
            <p class="text-sm text-caption mb-3">
              Pre-fills the zap message field. You can edit or clear it before each zap.
            </p>
          </label>
          <!-- bind:value keeps the store + localStorage in sync on every
               keystroke (the autoZapSettings subscriber persists). on:change
               (which fires on blur) handles the NIP-78 relay publish so we
               don't spam relays during typing. -->
          <textarea
            id="default-zap-message"
            rows="2"
            maxlength={MAX_ZAP_MESSAGE_LENGTH}
            bind:value={$defaultZapMessage}
            on:change={() => setDefaultZapMessage($defaultZapMessage)}
            placeholder="e.g. Thanks for the great recipe!"
            class="input w-full resize-none"
          ></textarea>
          <p class="text-xs text-caption mt-2 text-right">
            {$defaultZapMessage.length}/{MAX_ZAP_MESSAGE_LENGTH}
          </p>
        </div>
      </div>
    </Accordion>

    <!-- Currency Section -->
    <Accordion title="Currency" open={false}>
      <div class="flex flex-col gap-4">
        <div>
          <p class="text-sm font-medium mb-3" style="color: var(--color-text-primary)">
            Display Currency
          </p>
          <p class="text-xs text-caption mb-3">
            Choose a currency to display alongside your sats balance in the wallet.
          </p>
        </div>

        <div class="flex flex-wrap gap-2">
          {#each SUPPORTED_CURRENCIES as currency}
            <button
              type="button"
              class="px-3 py-1.5 rounded-full text-sm font-medium transition-colors
                {selectedCurrency === currency.code
                ? 'bg-action text-on-action'
                : 'bg-secondary hover:bg-accent-gray'}"
              style={selectedCurrency !== currency.code ? 'color: var(--color-text-primary)' : ''}
              on:click={() => handleCurrencyChange(currency.code)}
            >
              {currency.code}
            </button>
          {/each}
        </div>

        <p class="text-xs text-caption">
          Your balance will show sats as the primary amount with the selected currency shown below.
        </p>
      </div>
    </Accordion>

    <!-- Content Filters Section -->
    <Accordion title="Content Filters" open={false}>
      <div class="flex flex-col gap-4">
        <!-- Hellthread Filter -->
        <div class="flex flex-col gap-2">
          <label class="text-sm font-medium" style="color: var(--color-text-primary)">
            Hellthread Threshold
          </label>
          <p class="text-xs" style="color: var(--color-caption)">
            Hide notes with too many mentions (common in spam threads). Set to 0 to disable.
          </p>
          <div class="flex items-center gap-3">
            <input
              type="range"
              min="0"
              max="100"
              step="5"
              bind:value={currentThreshold}
              on:change={handleThresholdChange}
              class="flex-1"
            />
            <input
              type="number"
              min="0"
              max="500"
              bind:value={currentThreshold}
              on:change={handleThresholdChange}
              class="w-20 px-2 py-1 rounded text-sm"
              style="background-color: var(--color-input-bg); color: var(--color-text-primary); border: 1px solid var(--color-input-border);"
            />
          </div>
          <div class="flex justify-between text-xs" style="color: var(--color-caption)">
            <span>Disabled</span>
            <span>Current: {currentThreshold} mentions</span>
            <span>Very strict</span>
          </div>
        </div>

        <!-- Hide recipes without images -->
        <div
          class="p-4 rounded-xl"
          style="border: 1px solid var(--color-input-border);"
        >
          <div class="flex items-center justify-between">
            <div class="flex-1 pr-4">
              <span class="font-medium" style="color: var(--color-text-primary)"
                >Hide recipes without images</span
              >
              <p class="text-sm text-caption mt-1">
                Keep recipe grids to recipes with a working cover photo. Cards whose cover fails
                to load are removed too.
              </p>
            </div>
            <button
              role="switch"
              aria-checked={$hideImagelessRecipesSetting}
              aria-label="Hide recipes without images"
              class="relative w-12 h-7 rounded-full transition-colors cursor-pointer {$hideImagelessRecipesSetting
                ? 'bg-action'
                : 'bg-[var(--color-input-border)]'}"
              on:click={() =>
                hideImagelessRecipesSetting.setEnabled(!$hideImagelessRecipesSetting)}
            >
              <span
                class="absolute top-1 left-1 w-5 h-5 bg-on-action rounded-full shadow transition-transform {$hideImagelessRecipesSetting
                  ? 'translate-x-5'
                  : ''}"
              ></span>
            </button>
          </div>
        </div>
      </div>
    </Accordion>

    <!-- Fresh Section: special-card choices (device-local) -->
    <Accordion title="Fresh" open={false}>
      <FreshSettings />
    </Accordion>

    <!-- Web of Trust Section -->
    <Accordion title="Web of Trust" open={false}>
      <div class="flex flex-col gap-4">
        <p class="text-xs" style="color: var(--color-caption)">
          Trust scores help identify reputable sellers in The Market. Choose a provider to
          personalize scores based on your social graph, or use the global default.
          <a href="/market/trust" class="hover:underline" style="color: var(--color-accent)"
            >Learn more</a
          >
        </p>

        {#if !$userPublickey}
          <p class="text-sm" style="color: var(--color-text-secondary)">
            Sign in to manage your trust provider.
          </p>
        {:else if wotLoading}
          <p class="text-sm" style="color: var(--color-text-secondary)">Loading...</p>
        {:else}
          <!-- Current status -->
          <div
            class="flex items-center gap-2 px-3 py-2 rounded-lg"
            style="border: 1px solid var(--color-input-border);"
          >
            {#if wotProvider}
              <ShieldCheckIcon size={16} weight="fill" class="text-green-500" />
              <span class="text-sm" style="color: var(--color-text-primary)"
                >Personalized scoring active</span
              >
            {:else}
              <ShieldCheckIcon size={16} weight="fill" class="text-blue-400" />
              <span class="text-sm" style="color: var(--color-text-primary)"
                >Using global scores</span
              >
            {/if}
          </div>

          <!-- Mode selection -->
          <div class="flex flex-col gap-2">
            <label class="flex items-start gap-3 p-3 rounded-lg cursor-pointer">
              <input
                type="radio"
                bind:group={wotMode}
                value="global"
                class="mt-1"
                style="accent-color: var(--color-accent);"
              />
              <div>
                <span class="block text-sm font-medium" style="color: var(--color-text-primary)"
                  >Global Web of Trust</span
                >
                <span class="block text-xs" style="color: var(--color-caption)"
                  >Default scoring — same for everyone</span
                >
              </div>
            </label>

            <label class="flex items-start gap-3 p-3 rounded-lg cursor-pointer">
              <input
                type="radio"
                bind:group={wotMode}
                value="custom"
                class="mt-1"
                style="accent-color: var(--color-accent);"
              />
              <div>
                <span class="block text-sm font-medium" style="color: var(--color-text-primary)"
                  >Personalized</span
                >
                <span class="block text-xs" style="color: var(--color-caption)"
                  >Scores based on your social graph</span
                >
              </div>
            </label>
          </div>

          <!-- Provider selection (when personalized) -->
          {#if wotMode === 'custom'}
            <div class="flex flex-col gap-2">
              <label class="text-xs font-medium" style="color: var(--color-text-secondary)"
                >Provider</label
              >
              {#each KNOWN_WOT_PROVIDERS as provider}
                <button
                  type="button"
                  class="flex items-center gap-2 p-3 rounded-lg text-left transition-colors"
                  style="background-color: var(--color-input-bg); border: 1px solid {wotPubkey ===
                  provider.pubkey
                    ? 'var(--color-accent)'
                    : 'transparent'};"
                  on:click={() => selectWotProvider(provider)}
                >
                  <ShieldCheckIcon size={16} weight="fill" class="text-green-500 flex-shrink-0" />
                  <div>
                    <span class="block text-sm font-medium" style="color: var(--color-text-primary)"
                      >{provider.name}</span
                    >
                    <span class="block text-xs" style="color: var(--color-caption)"
                      >{provider.description}</span
                    >
                  </div>
                </button>
              {/each}

              <div class="flex flex-col gap-2 mt-1">
                <label class="text-xs font-medium" style="color: var(--color-text-secondary)"
                  >Or enter a custom provider</label
                >
                <input
                  type="text"
                  bind:value={wotPubkey}
                  placeholder="Provider pubkey (64 hex characters)"
                  class="w-full px-3 py-2 rounded-lg text-xs"
                  style="background-color: var(--color-input-bg); color: var(--color-text-primary); border: 1px solid var(--color-input-border); font-family: monospace;"
                />
                <input
                  type="text"
                  bind:value={wotRelay}
                  placeholder="Relay URL (optional, e.g. wss://...)"
                  class="w-full px-3 py-2 rounded-lg text-xs"
                  style="background-color: var(--color-input-bg); color: var(--color-text-primary); border: 1px solid var(--color-input-border); font-family: monospace;"
                />
              </div>
            </div>
          {/if}

          <!-- Save -->
          {#if wotHasChanges}
            <button
              type="button"
              class="w-full py-2 rounded-lg font-medium text-sm transition-colors"
              style="background-color: var(--color-action); color: var(--color-on-action);"
              on:click={saveWotProvider}
              disabled={wotSaving}
            >
              {wotSaving ? 'Saving...' : 'Save preference'}
            </button>
          {/if}

          {#if wotMessage}
            <p
              class="text-xs px-3 py-2 rounded-lg"
              style="color: {wotMessage.type === 'success'
                ? '#16a34a'
                : '#ef4444'}; background-color: {wotMessage.type === 'success'
                ? 'rgba(22,163,74,0.1)'
                : 'rgba(239,68,68,0.1)'};"
            >
              {wotMessage.text}
            </p>
          {/if}
        {/if}
      </div>
    </Accordion>

    <!-- Data Recovery (Lazarus): relay-history recovery of clobbered lists -->
    <Accordion title="Data Recovery" open={false}>
      <LazarusRecoverySection />
    </Accordion>

    <!-- Security Section -->
    <Accordion id="security" title="Security" bind:open={securityOpen}>
      <div class="flex flex-col gap-5">
        <!-- Public Key -->
        <div>
          <p class="text-sm font-medium mb-1" style="color: var(--color-text-primary)">
            Public Key (npub)
          </p>
          <p class="text-xs text-caption mb-3">Your public identity. Safe to share.</p>
          {#if pk}
            <div class="flex gap-2">
              <div
                class="flex-1 bg-secondary p-2.5 rounded-lg font-mono text-xs break-all"
                style="color: var(--color-text-primary)"
              >
                {nip19.npubEncode(pk)}
              </div>
              <button
                type="button"
                class="px-3 py-2 bg-secondary hover:bg-accent-gray rounded-lg text-sm transition-colors flex items-center gap-1.5"
                style="color: var(--color-text-primary)"
                on:click={() => pk && copyToClipboard(nip19.npubEncode(pk), 'public')}
              >
                {#if copiedKey === 'public'}
                  <CheckIcon size={16} class="text-green-500" />
                {:else}
                  <CopyIcon size={16} />
                {/if}
              </button>
            </div>
          {:else}
            <p class="text-caption text-sm italic">No public key found</p>
          {/if}
        </div>

        <!-- Passkey Vault: enroll/enrolled UI for nsec sessions; a one-line explanation when gated
             (native, off-domain, no WebAuthn/PRF, extension/bunker session, foreign record);
             nothing only when logged out -->
        <PasskeyVaultSection on:changed={refreshKeyState} />

        <!-- Private Key (legacy plaintext OR unlocked passkey session) -->
        {#if securitySection === 'privateKey'}
          <div class="border-t border-[var(--color-input-border)] pt-5">
            <p class="text-sm font-medium mb-1 text-red-500">Private Key (nsec)</p>
            <p class="text-xs text-caption mb-3">Never share this with anyone. Keep it secret.</p>

            {#if !privateKeyRevealed}
              <button
                type="button"
                class="px-4 py-2 bg-red-500/10 hover:bg-red-500/20 text-red-500 rounded-lg text-sm font-medium transition-colors"
                on:click={() => (privateKeyRevealed = true)}
              >
                Reveal Private Key
              </button>
            {:else}
              <div
                class="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg p-3 mb-3"
              >
                <p class="text-xs text-red-700 dark:text-red-300 font-medium">
                  Warning: Your private key is visible. Make sure no one can see your screen.
                </p>
              </div>

              <div class="flex gap-2">
                <div
                  class="flex-1 bg-secondary p-2.5 rounded-lg font-mono text-xs break-all"
                  style="color: var(--color-text-primary)"
                >
                  {#if showPrivkey}
                    {getEncodedPrivateKey()}
                  {:else}
                    <span class="text-caption">••••••••••••••••••••••••••••••••</span>
                  {/if}
                </div>
                <div class="flex flex-col gap-1.5">
                  <button
                    type="button"
                    class="px-3 py-2 bg-secondary hover:bg-accent-gray rounded-lg text-xs font-medium transition-colors"
                    style="color: var(--color-text-primary)"
                    on:click={() => (showPrivkey = !showPrivkey)}
                  >
                    {showPrivkey ? 'Hide' : 'Show'}
                  </button>
                  {#if showPrivkey}
                    <button
                      type="button"
                      class="px-3 py-2 bg-secondary hover:bg-accent-gray rounded-lg text-xs transition-colors flex items-center justify-center gap-1"
                      style="color: var(--color-text-primary)"
                      on:click={() => copyToClipboard(getEncodedPrivateKey(), 'private')}
                    >
                      {#if copiedKey === 'private'}
                        <CheckIcon size={14} class="text-green-500" />
                      {:else}
                        <CopyIcon size={14} />
                      {/if}
                    </button>
                  {/if}
                </div>
              </div>

              <button
                type="button"
                class="mt-3 text-xs text-caption hover:text-primary transition-colors"
                on:click={() => {
                  privateKeyRevealed = false;
                  showPrivkey = false;
                }}
              >
                Hide this section
              </button>
            {/if}
          </div>
        {:else if securitySection === 'nip46'}
          <div class="border-t border-[var(--color-input-border)] pt-5">
            <div class="flex items-center gap-2 mb-2">
              <ShieldCheckIcon size={18} class="text-green-500" weight="fill" />
              <p class="text-sm font-medium" style="color: var(--color-text-primary)">
                Remote Signer (NIP-46)
              </p>
            </div>
            <p class="text-xs text-caption">
              Your private key is securely held by your remote signer. It is never exposed to this
              app.
            </p>
          </div>
        {:else if securitySection === 'nip07'}
          <div class="border-t border-[var(--color-input-border)] pt-5">
            <div class="flex items-center gap-2 mb-2">
              <ShieldCheckIcon size={18} class="text-green-500" weight="fill" />
              <p class="text-sm font-medium" style="color: var(--color-text-primary)">
                Browser Extension (NIP-07)
              </p>
            </div>
            <p class="text-xs text-caption mb-4">
              Your private key is securely held by your browser extension. It is never exposed to
              this app.
            </p>

            <button
              type="button"
              on:click={() => (showDisconnectConfirm = true)}
              class="flex items-center gap-1.5 px-4 py-2 bg-red-500/10 hover:bg-red-500/20 text-red-500 rounded-lg text-sm font-medium transition-colors"
            >
              <SignOutIcon size={16} />
              Disconnect
            </button>
          </div>
        {/if}

        <!-- NIP-46 Bunker Section -->
        {#if authMethod === 'nip46' && nip46Info}
          <div class="border-t border-[var(--color-input-border)] pt-5">
            <p class="text-sm font-medium mb-1" style="color: var(--color-text-primary)">
              Bunker Connection
            </p>
            <div class="flex items-center gap-2 text-sm mb-3">
              <CircleIcon size={10} weight="fill" class="text-green-500" />
              <span class="text-green-600 dark:text-green-400">Connected to bunker</span>
            </div>

            <div class="text-xs space-y-1.5 mb-4 bg-secondary p-3 rounded-lg">
              <div>
                <span class="text-caption">Signer:</span>
                <span class="font-mono" style="color: var(--color-text-primary)">
                  {nip19.npubEncode(nip46Info.signerPubkey).slice(0, 24)}...
                </span>
              </div>
              <div>
                <span class="text-caption">Relays:</span>
                <span style="color: var(--color-text-primary)">
                  {nip46Info.relays.join(', ')}
                </span>
              </div>
            </div>

            <button
              type="button"
              on:click={() => (showDisconnectConfirm = true)}
              disabled={disconnectingBunker}
              class="flex items-center gap-1.5 px-4 py-2 bg-red-500 hover:bg-red-600 text-white rounded-lg text-sm font-medium transition-colors disabled:opacity-50"
            >
              <SignOutIcon size={16} />
              {disconnectingBunker ? 'Disconnecting...' : 'Disconnect Bunker'}
            </button>
          </div>
        {/if}

        <!-- Account deletion. Moved here from the site footer, where it sat
             between "Safety" and "Disclosure" as an ordinary utility link —
             an irreversible account action doesn't belong next to the terms
             and privacy links, and it's what people look for in Settings. -->
        <div class="border-t border-[var(--color-input-border)] pt-5">
          <p class="text-sm font-medium mb-1" style="color: var(--color-text-primary)">
            Delete Account
          </p>
          <p class="text-xs text-caption mb-3">
            Request removal of your account data from zap.cooking. Your Nostr identity and any
            notes already published to relays are not affected — they aren't ours to delete.
          </p>
          <a
            href="/delete-account"
            class="inline-flex items-center gap-1.5 px-4 py-2 bg-red-500/10 hover:bg-red-500/20 text-red-500 rounded-lg text-sm font-medium transition-colors"
          >
            <TrashIcon size={16} />
            Delete Account
          </a>
        </div>
      </div>
    </Accordion>
  </div>
</div>

<!-- Disconnect Confirmation Modal -->
<Modal bind:open={showDisconnectConfirm} cleanup={() => (showDisconnectConfirm = false)}>
  <span slot="title">Disconnect Session</span>

  <div class="flex flex-col gap-4">
    <div
      class="p-3 rounded-lg flex items-start gap-2 text-sm"
      style="background-color: rgba(239, 68, 68, 0.1); border: 1px solid rgba(239, 68, 68, 0.3);"
    >
      <WarningIcon size={18} class="text-red-500 flex-shrink-0 mt-0.5" weight="fill" />
      <div class="text-xs" style="color: var(--color-text-primary);">
        <p class="font-medium text-red-500 mb-1">You will be signed out of zap.cooking</p>
        <p class="text-caption">
          {#if authMethod === 'nip46'}
            Your private key remains safe in your remote signer. You can reconnect anytime.
          {:else}
            Your private key remains safe in your Nostr signer (for example, your browser
            extension). You can sign back in anytime.
          {/if}
        </p>
      </div>
    </div>

    <div class="flex gap-2">
      <button
        type="button"
        class="flex-1 px-4 py-2.5 rounded-xl text-sm font-medium transition-colors"
        style="background-color: var(--color-bg-secondary); color: var(--color-text-primary); border: 1px solid var(--color-input-border);"
        on:click={() => (showDisconnectConfirm = false)}
      >
        Cancel
      </button>
      <button
        type="button"
        class="flex-1 flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl text-sm font-medium transition-colors bg-red-500 hover:bg-red-600 text-white disabled:opacity-50"
        disabled={disconnectingSession || disconnectingBunker}
        on:click={async () => {
          try {
            if (authMethod === 'nip46') {
              await disconnectBunker();
            } else {
              await disconnectSession();
            }
          } finally {
            showDisconnectConfirm = false;
          }
        }}
      >
        <SignOutIcon size={16} />
        {disconnectingSession || disconnectingBunker ? 'Disconnecting...' : 'Disconnect'}
      </button>
    </div>
  </div>
</Modal>
