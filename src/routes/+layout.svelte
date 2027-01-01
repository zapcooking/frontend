<script lang="ts">
  import { onMount, onDestroy, setContext } from 'svelte';
  import '../app.css';
  import Header from '../components/Header.svelte';
  import { browser } from '$app/environment';
  import { derived, writable } from 'svelte/store';
  import { page, updated } from '$app/stores';
  import { goto, beforeNavigate } from '$app/navigation';
  import { userPublickey, ndk } from '$lib/nostr';
  import { lastFeedUrl } from '$lib/feedOrigin';
  import { isLandingRoute } from '$lib/landing/route';
  import { LANDING_AUTH_CONTEXT, type LandingAuthSnapshot } from '$lib/landing/authContext';
  import BottomNav from '../components/BottomNav.svelte';
  import DesktopSideNav from '../components/DesktopSideNav.svelte';
  import NotificationSubscriber from '../components/NotificationSubscriber.svelte';
  import Footer from '../components/Footer.svelte';
  import CreateButton from '../components/CreateButton.svelte';
  import ScrollToTopButton from '../components/ScrollToTopButton.svelte';
  import SignOutWarning from '../components/SignOutWarning.svelte';
  import ToastContainer from '../components/ToastContainer.svelte';
  import OtherTabAccountNotice from '../components/OtherTabAccountNotice.svelte';
  import PendingIndicator from '../components/PendingIndicator.svelte';
  import MiningIndicator from '../components/MiningIndicator.svelte';
  import {
    openProfilePreview,
    profilePreviewPubkey,
    closeProfilePreview
  } from '$lib/stores/profilePreview';
  import AccountNudgeController from '../components/AccountNudgeController.svelte';
  import VaultUnlockOutcomeDialog from '../components/VaultUnlockOutcomeDialog.svelte';
  import CookPlusPromoBar from '../components/CookPlusPromoBar.svelte';
  import AppBanner from '../components/AppBanner.svelte';
  import InboxNotice from '../components/InboxNotice.svelte';
  import RenewNotice from '../components/membership/RenewNotice.svelte';
  import { loginOverlayOpen } from '$lib/stores/loginOverlay';
  import { syncSignedIn } from '$lib/auth/requireAuth';
  import { bottomDockOccupied } from '$lib/stores/bottomDock';

  import { createAuthManager, type AuthState } from '$lib/authManager';
  import { detectSupport, getVaultRecord, isVaultUnconfirmed } from '$lib/passkeyVault';
  import {
    lockedVaultPubkey,
    shouldOfferContinue,
    isStrandedLockedVault,
    shouldSignInPastUnconfirmedVault
  } from '$lib/auth/lockedVault';
  import { stopMessageSubscription, clearMessages } from '$lib/stores/messages';
  import { resetInboxMove } from '$lib/inboxMove';
  import { clearDecryptCache } from '$lib/encryptionService';
  import { clearUnwrapCache } from '$lib/nip17';
  import { stopGroupSubscription, clearGroups } from '$lib/stores/groups';
  import { installNsecPasteGuard } from '$lib/nsecPasteGuard';
  import type { LayoutData } from './$types';
  import ErrorBoundary from '../components/ErrorBoundary.svelte';
  import OfflineIndicator from '../components/OfflineIndicator.svelte';
  import { theme, exploreStyle } from '$lib/themeStore';
  import {
    initializeWalletManager,
    watchForSparkBackgroundStart,
    activeWallet,
    rememberActiveWallet,
    autoRestoreWalletAtLogin,
    evaluateWalletSetupState,
    walletSetupCheckPending,
    walletModalOpen,
    closeWallet
  } from '$lib/wallet';
  import { offerKeptWallet } from '$lib/offerKeptWallet';
  import { disconnectWallet as disconnectSparkWallet, sweepLegacyMnemonic } from '$lib/spark';
  import { loadOneTapZapSettings } from '$lib/autoZapSettings';
  import {
    startSectionTarget,
    loadStartSectionSettings,
    rememberStartSectionAtSignIn
  } from '$lib/startSectionSettings';
  import { biteComposerOpen, bitePosting } from '$lib/bites/composerStore';
  import { monoComposerOpen, closeMonoComposer } from '$lib/monoComposerStore';
  import LazyLoadErrorDialog from '../components/LazyLoadErrorDialog.svelte';
  import { createLazyLoader, bindLazyLoaderToOpenState } from '$lib/lazyComponentLoader';
  import { trackLoadingPendingOp } from '$lib/lazyLoadFeedback';
  import { isCheffyRoute, cheffyMessengerWanted } from '$lib/cheffyRoutes';
  import { cookingToolsOpen, cookingToolsStore } from '$lib/stores/cookingToolsWidget';
  import { loadTimers, timerNeedsRinging } from '$lib/timerStore';
  import { streamPlayer, stopStream } from '$lib/stores/streamPlayer';
  import UserSidePanel from '../components/UserSidePanel.svelte';
  import MobileNavDrawer from '../components/MobileNavDrawer.svelte';
  import MobileSearchOverlay from '../components/MobileSearchOverlay.svelte';
  import { cheffyOpen, closeCheffy, syncCheffyRecipeRoute } from '$lib/stores/cheffyChat';
  // Import platform detection to initialize early
  import { detectPlatform } from '$lib/platform';
  // Startup coordination — defer non-critical services until feed renders
  import { feedInitialLoadDone } from '$lib/startupState';
  // Refresh engagement counts when the tab returns from background
  import { tabVisibleAfterHide } from '$lib/tabVisibility';
  import { refreshActiveEngagement, clearAllEngagementCaches } from '$lib/engagementCache';
  import { scrollActiveSurfaceToTop } from '$lib/activeScrollSurface';
  import { loadThemeUnlocks } from '$lib/stores/themeUnlocks';
  import {
    cheffyAutoMemoryFlag,
    kitchenProfileFlag,
    nourishCarbLineFlag,
    usualSwapsFlag
  } from '$lib/stores/kitchenProfile';
  import { sousChefCookFlag } from '$lib/souschef/cook/flag';
  import { keepersFlag } from '$lib/stores/keepers';
  import { cookingSyncFlag } from '$lib/cookingSync/flag';
  import { tasteTestFlag } from '$lib/tasteTest/state';
  import { askCheffyRecipeFlag } from '$lib/cheffyRecipeFlag';
  import { dinnerChangesFlag } from '$lib/mealplan/dinnerChange/flag';
  import { kitchenPagesFlag } from '$lib/stores/kitchenPages';
  import { blockedEventIds } from '$lib/blockedAccounts';
  import { startHiddenList } from '$lib/hiddenListClient';
  import { isBlockedLink } from '$lib/blockedLinks';
  import ContentUnavailable from '../components/ContentUnavailable.svelte';

  // ── Lazy-loaded overlays ─────────────────────────────────────────
  // Heavy overlay components load on first open instead of shipping in
  // the layout chunk every page pays for. Each has its own loader (see
  // $lib/lazyComponentLoader): one import attempt in flight, no automatic
  // retries, and a failed import surfaces an error dialog with Retry/Close
  // instead of latching shut. A failed chunk import also dispatches
  // vite:preloadError, which the load recovery in app.html turns into at most
  // one reload per session; the dialogs are what users see once that reload
  // has been used, or when they have typed something it would have lost.
  // Once loaded, a component stays mounted for the session (each renders
  // nothing while closed) so later opens are instant and close transitions
  // keep working.

  // Bite composer. What's being posted is saved per account ($lib/bites/draft),
  // so a failed import loses nothing.
  const biteComposerLoader = createLazyLoader(
    () => import('../components/bites/BiteComposer.svelte'),
    { enabled: browser, label: 'bite-composer' }
  );
  // Cheffy messenger: markdown-it. Wanted only while all three hold —
  // browser (loader is inert during SSR), route eligibility (the same
  // isCheffyRoute predicate as showCheffy) and $cheffyOpen. Opening Cheffy
  // on an excluded route (/login, /onboarding, /cheffy, …) therefore never
  // fetches the chunk, and navigating to one while loading releases the
  // request so a late-resolving import shows no UI there. Conversation,
  // composer draft and preview/membership state live in stores, so they
  // survive a failed import.
  const cheffyMessengerLoader = createLazyLoader(
    () => import('../components/CheffyMessenger.svelte'),
    { enabled: browser, label: 'cheffy-messenger' }
  );
  const cheffyMessengerRequested = cheffyMessengerWanted(
    derived(page, ($page) => $page.url.pathname),
    cheffyOpen
  );

  // Heavy modal/dock overlays deferred off the critical root layout chunk:
  const walletModalLoader = createLazyLoader(
    () => import('../components/wallet/WalletModal.svelte'),
    { enabled: browser, label: 'wallet-modal' }
  );

  const monoComposerLoader = createLazyLoader(
    () => import('../components/MonoComposerModal.svelte'),
    { enabled: browser, label: 'mono-composer' }
  );

  const streamDockLoader = createLazyLoader(
    () => import('../components/streams/StreamDock.svelte'),
    { enabled: browser, label: 'stream-dock' }
  );
  const streamDockRequested = derived(streamPlayer, ($s) => Boolean($s.item));

  const loginOverlayLoader = createLazyLoader(
    () => import('../components/LoginOverlay.svelte'),
    { enabled: browser, label: 'login-overlay' }
  );

  const profilePreviewLoader = createLazyLoader(
    () => import('../components/ProfilePreviewModal.svelte'),
    { enabled: browser, label: 'profile-preview' }
  );
  const profilePreviewRequested = derived(profilePreviewPubkey, ($pk) => Boolean($pk));

  const cookingToolsLoader = createLazyLoader(
    () => import('../components/CookingToolsWidget.svelte'),
    { enabled: browser, label: 'cooking-tools' }
  );
  // The panel is also what rings timers: one saved before a reload has to ring
  // without the panel being opened.
  const cookingToolsRequested = derived(
    [cookingToolsOpen, timerNeedsRinging],
    ([$open, $ringing]) => $open || $ringing
  );

  // What is hidden for everyone, before any page loads its posts.
  startHiddenList();

  const cookPlusDiscoveryLoader = createLazyLoader(
    () => import('../components/CookPlusDiscoveryModal.svelte'),
    { enabled: browser, label: 'cook-plus-discovery' }
  );
  const cookPlusDiscoveryRequested = derived(
    [userPublickey, feedInitialLoadDone],
    ([$pk, $done]) => Boolean($pk) && $done
  );

  onMount(() => {
    const cleanups = [
      bindLazyLoaderToOpenState(biteComposerLoader, biteComposerOpen),
      trackLoadingPendingOp(biteComposerLoader, biteComposerOpen, 'Loading editor…'),
      bindLazyLoaderToOpenState(cheffyMessengerLoader, cheffyMessengerRequested),
      trackLoadingPendingOp(cheffyMessengerLoader, cheffyMessengerRequested, 'Loading Cheffy…'),
      bindLazyLoaderToOpenState(walletModalLoader, walletModalOpen),
      trackLoadingPendingOp(walletModalLoader, walletModalOpen, 'Loading wallet…'),
      bindLazyLoaderToOpenState(monoComposerLoader, monoComposerOpen),
      trackLoadingPendingOp(monoComposerLoader, monoComposerOpen, 'Loading composer…'),
      bindLazyLoaderToOpenState(streamDockLoader, streamDockRequested),
      bindLazyLoaderToOpenState(loginOverlayLoader, loginOverlayOpen),
      trackLoadingPendingOp(loginOverlayLoader, loginOverlayOpen, 'Loading sign-in…'),
      bindLazyLoaderToOpenState(profilePreviewLoader, profilePreviewRequested),
      bindLazyLoaderToOpenState(cookingToolsLoader, cookingToolsRequested),
      bindLazyLoaderToOpenState(cookPlusDiscoveryLoader, cookPlusDiscoveryRequested),
      // Connect Spark WASM on demand the moment the user opens the wallet modal
      walletModalOpen.subscribe((open) => {
        if (open) void initializeWalletManager({ deferSpark: false });
      }),
      watchForSparkBackgroundStart()
    ];
    void loadTimers();

    // Defer offline sync service initialization until after initial paint
    const scheduleIdle = (fn: () => void, fallbackMs: number) => {
      if (typeof window !== 'undefined' && 'requestIdleCallback' in window) {
        const id = (window as any).requestIdleCallback(fn, { timeout: fallbackMs });
        return () => (window as any).cancelIdleCallback(id);
      }
      const id = setTimeout(fn, fallbackMs);
      return () => clearTimeout(id);
    };
    cleanups.push(
      scheduleIdle(() => {
        import('$lib/syncService').catch((err) =>
          console.warn('[layout] Deferred syncService load failed:', err)
        );
      }, 1500)
    );

    return () => {
      for (const cleanup of cleanups) cleanup();
    };
  });

  // Version-skew guard: when a new deploy is detected (kit.version
  // pollInterval in svelte.config.js), turn the next client-side navigation
  // into a full-page load. Cloudflare Pages removes the previous deploy's
  // immutable assets, so stale clients otherwise 404 on chunk imports when
  // navigating (broken tabs until a hard refresh).
  beforeNavigate(({ willUnload, to, cancel, from }) => {
    // Remember the feed URL (tab included) when leaving /feed so
    // "back to feed" affordances return to the tab the user was on.
    if (from?.url?.pathname === '/feed') {
      lastFeedUrl.set(from.url.pathname + from.url.search);
    }
    if ($updated && !willUnload && to?.url) {
      // Cancel the client-side navigation first so SvelteKit doesn't start
      // resolving (stale) route chunks before the full-page load takes over.
      cancel();
      location.href = to.url.href;
    }
  });

  onMount(() => {
    // Avatar clicks open the compact profile preview instead of
    // navigating away. Capture phase so this runs before per-site
    // handlers (some avatar links carry their own goto()); stopping
    // propagation replaces both the default link navigation and those
    // handlers for this click. Modified clicks (cmd/ctrl/shift/middle)
    // keep native behavior — new-tab to the full profile.
    const onAvatarClick = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
        return;
      const target = event.target as HTMLElement | null;
      if (!target?.closest) return;
      if (!target.closest('.avatar-wrapper')) return;
      const link = target.closest('a[href^="/user/"]');
      if (!link) return;
      const match = link.getAttribute('href')?.match(/^\/user\/(npub1[a-z0-9]+)/);
      if (!match) return;
      event.preventDefault();
      event.stopPropagation();
      openProfilePreview(match[1]);
    };
    document.addEventListener('click', onAvatarClick, true);

    return () => {
      document.removeEventListener('click', onAvatarClick, true);
    };
  });

  // Accept props from SvelteKit to prevent warnings
  export let data: LayoutData = {} as LayoutData;
  // Also reference it to satisfy svelte-check (it can be unused in markup)
  $: data;
  // Cooking preferences beta: off unless PUBLIC_KITCHEN_PROFILE_ENABLED is 'true'.
  $: kitchenProfileFlag.set(data?.kitchenProfileEnabled === 'true');
  // Cheffy automatic memory: off unless PUBLIC_CHEFFY_AUTO_MEMORY_ENABLED is
  // 'true' (any other or missing value is off), and only with the flag above.
  $: cheffyAutoMemoryFlag.set(data?.cheffyAutoMemoryEnabled === 'true');
  // Nourish carb line: off unless PUBLIC_NOURISH_CARB_LINE_ENABLED is 'true'.
  $: nourishCarbLineFlag.set(data?.nourishCarbLineEnabled === 'true');
  // "Swaps I always make": off unless PUBLIC_USUAL_SWAPS_ENABLED is 'true'.
  $: usualSwapsFlag.set(data?.usualSwapsEnabled === 'true');
  // Sous Chef cooking: off unless PUBLIC_SOUS_CHEF_COOK_ENABLED is 'true'.
  $: sousChefCookFlag.set(data?.sousChefCookEnabled === 'true');
  // Keepers: off unless PUBLIC_KEEPERS_ENABLED is 'true', and only with Sous Chef cooking.
  $: keepersFlag.set(data?.keepersEnabled === 'true' && data?.sousChefCookEnabled === 'true');
  // Syncing cooking preferences: off unless PUBLIC_COOKING_SYNC_ENABLED is 'true', and
  // only with cooking preferences. Nothing is started while it's off.
  $: cookingSyncFlag.set(
    data?.cookingSyncEnabled === 'true' && data?.kitchenProfileEnabled === 'true'
  );
  onMount(() => {
    let stop = () => {};
    let gone = false;
    const unsubscribe = cookingSyncFlag.subscribe((on) => {
      stop();
      stop = () => {};
      if (!on) return;
      void import('$lib/stores/cookingSync').then(({ startCookingSync }) => {
        if (!gone && $cookingSyncFlag) stop = startCookingSync(window);
      });
    });
    return () => {
      gone = true;
      unsubscribe();
      stop();
    };
  });
  // Dinner changes: off unless PUBLIC_DINNER_CHANGES_ENABLED is 'true'.
  $: dinnerChangesFlag.set(data?.dinnerChangesEnabled === 'true');
  // Taste Test: off unless PUBLIC_TASTE_TEST_ENABLED is 'true'.
  $: tasteTestFlag.set(data?.tasteTestEnabled === 'true');
  // Ask Cheffy about this recipe: off unless PUBLIC_ASK_CHEFFY_RECIPE_ENABLED is 'true'.
  $: askCheffyRecipeFlag.set(data?.askCheffyRecipeEnabled === 'true');
  // Drop an attached recipe as soon as the cook leaves it (keeping it while
  // moving between a recipe and its own Sous Chef cooking page).
  $: if (browser && $page?.url) syncCheffyRecipeRoute($page.url);
  // Cooks' public pages: off unless KITCHEN_PAGES_ENABLED is 'true'.
  $: kitchenPagesFlag.set(data?.kitchenPagesEnabled === true);

  // Site-wide meta tag defaults
  const siteUrl = 'https://zap.cooking';
  const title = 'Zap Cooking';
  const ogTitle = 'Zap Cooking - Food is Open Source';
  const description =
    'A place where food culture can live openly and grow naturally. Share recipes, support creators directly, no algorithms or ads.';
  const ogImage = `${siteUrl}/social-share.png`;
  $: canonical = `${siteUrl}${$page.url.pathname === '/' ? '' : $page.url.pathname}`;

  // Cheffy’s Table owns its compact HUD; shared authentication stays mounted.
  $: kitchenMode = $page.url.pathname.replace(/\/$/, '') === '/cheffys-table';

  // The footer (its top rule included) must match the page's content bounds —
  // never wider than the widest section, never stopping short of it. Most
  // pages live on the standard 42rem column; pages that run wider declare it
  // here and the footer follows (recipes' card grid is deliberately
  // full-width; explore's magazine caps at 1280px).
  const FOOTER_BOUNDS: Record<string, string> = {
    '/recipes': '100%',
    '/explore': 'min(1280px, 100%)'
  };
  $: footerMaxWidth = FOOTER_BOUNDS[$page.url.pathname] ?? '42rem';

  // Skip layout OG tags on pages that set their own (recipe pages, note pages,
  // pack pages). When a page provides custom OG tags AND the layout also
  // emits its generic ones, scrapers see two `og:title` etc. and most pick
  // the first occurrence — which would be the layout's generic tags. Adding
  // a path here ensures the page's own SSR OG meta is the only set scrapers
  // see.
  $: pathSegment = $page.url.pathname.split('/')[1] || '';
  // The persistent Cheffy messenger is hidden on the full Cheffy page
  // (redundant), the chrome-less messaging surfaces, and auth flows.
  $: showCheffy = isCheffyRoute($page.url.pathname);
  // The public magazine supplies its own metadata while sharing the same
  // hydrated navigation, account controls and wallet as the rest of the app.
  $: landing = isLandingRoute($page.route.id);
  $: hasCustomOgTags =
    landing ||
    $page.url.pathname.startsWith('/recipe/') ||
    $page.url.pathname.startsWith('/r/') ||
    $page.url.pathname.startsWith('/pack/') ||
    !!$page.data.kitchenPage ||
    pathSegment.startsWith('note1') ||
    pathSegment.startsWith('nevent1') ||
    /^[0-9a-f]{64}$/.test(pathSegment);

  let authManager: any = null;
  // Instance-scoped snapshots let landing invitations distinguish session
  // restoration from logout without sharing visitor state during SSR.
  const landingAuthState = writable<LandingAuthSnapshot>(null);
  setContext(LANDING_AUTH_CONTEXT, { subscribe: landingAuthState.subscribe });
  let authState: AuthState = {
    isAuthenticated: false,
    user: null,
    publicKey: '',
    authMethod: null,
    isLoading: false,
    error: null
  };
  let unsubscribe: (() => void) | null = null;
  // Whether the PREVIOUS auth callback saw a logged-in member. The auth
  // manager emits intermediate unauthenticated states during session
  // restore (authenticateWithNIP07's isLoading ping, NIP-46 reconnect) —
  // treating those as logout wiped the persisted wallets on every page
  // refresh, which forced the Nostr-backup auto-restore (a full wallet
  // rescan + "restored" toast) to run again every load.
  let wasAuthenticated = false;
  let feedInitialLoadTimeout: ReturnType<typeof setTimeout> | null = null;
  let oneTapZapLoadedForPubkey = '';
  let startSectionLoadedForPubkey = '';

  // Tap the header's empty padding area → smooth-scroll back to top. Only
  // fires on |self (the wrapper), so real header interactions (search, logo,
  // buttons) are unaffected. Mirrors the iOS/Twitter "tap status bar" habit.
  function scrollToTop() {
    if (!browser) return;
    scrollActiveSurfaceToTop(document.getElementById('app-scroll'));
  }

  function skipToContent(event: MouseEvent) {
    const content = document.getElementById('app-content');
    if (!content) return;
    event.preventDefault();
    // Outline the main area only when the skip link was used from the
    // keyboard (a keyboard-activated click has detail 0). Other focus on it
    // (a tap on plain content, which iPhone Safari routes to this focusable
    // area, or focus moved by script for screen readers) draws nothing.
    if (event.detail === 0) {
      content.setAttribute('data-skip-focus', '');
      content.addEventListener('blur', () => content.removeAttribute('data-skip-focus'), {
        once: true
      });
    }
    content.focus({ preventScroll: true });
    const scroller = document.getElementById('app-scroll');
    if (scroller) scroller.scrollTop = 0;
  }

  async function askAboutNotifications() {
    try {
      const { requestPermissionsOnAppLaunch } = await import('$lib/native/notifications');
      // A route change can finish while the module is downloading.
      if (!isLandingRoute($page.route.id)) await requestPermissionsOnAppLaunch();
    } catch (error) {
      console.error('[Layout] Error requesting notification permissions:', error);
    }
  }

  onMount(async () => {
    try {
      // Block accidental nsec pastes everywhere except the login/key-import
      // field (the one place a secret key belongs). Idempotent.
      installNsecPasteGuard();
      // Detect platform first (iOS, Android, or web)
      detectPlatform();

      // Initialize theme first to prevent FOUC
      theme.initialize();
      exploreStyle.initialize();

      // Public landing visits must not prompt for notification permission.
      // Other app routes keep their existing launch flow; timer notifications
      // still request permission from their own user-triggered controls.
      // Not awaited: the question can stay open for as long as the visitor likes,
      // and sign-in below must not wait for the answer.
      if (browser && !isLandingRoute($page.route.id)) void askAboutNotifications();

      // Initialize auth manager
      authManager = createAuthManager($ndk);
      authState = authManager.getState();
      landingAuthState.set({ state: authState, initial: true });
      syncSignedIn(authState);

      // A new account's profile that no relay has accepted yet: show it
      // locally from the start (the profile cache is in memory only).
      if (browser && localStorage.getItem('zapcooking_pending_kind0')) {
        void import('$lib/pendingKind0').then((m) => m.seedPendingKind0Locally());
      }

      // Locked passkey vault (record present, no plaintext key, no bunker):
      // nothing opens by itself. The header shows "Continue as {name}" and
      // one tap unlocks. Guarded on the other restore inputs so an in-flight
      // plaintext/NIP-46 restore doesn't flash the chip.
      if (browser && !authState.isAuthenticated && authManager.getVaultStatus?.() === 'locked') {
        const lockedInput = {
          isAuthenticated: false,
          vaultStatus: 'locked' as const,
          hasPlaintextKey: !!localStorage.getItem('nostrcooking_privateKey'),
          vaultUnconfirmed: isVaultUnconfirmed(),
          isNip46: localStorage.getItem('nostrcooking_authMethod') === 'nip46'
        };
        detectSupport().then((support) => {
          const input = { ...lockedInput, isAuthenticated: authState.isAuthenticated, support };
          if (shouldOfferContinue(input)) {
            lockedVaultPubkey.set(getVaultRecord()?.pubkey ?? null);
          } else if (shouldSignInPastUnconfirmedVault(input)) {
            // Unconfirmed setup in a browser that can't unlock it: the
            // plaintext key is still here, so just sign in.
            void authManager.signInPastUnconfirmedVault();
          } else if (isStrandedLockedVault(input)) {
            // Nothing here can unlock it: drop the cached pubkey so the
            // header offers Sign in / Join free, not an account menu with
            // no signer behind it.
            userPublickey.set('');
          }
          // Otherwise signed in meanwhile (another tab, a fast restore).
        });
      }

      // Subscribe to auth state changes
      unsubscribe = authManager.subscribe((state: AuthState) => {
        authState = state;
        landingAuthState.set({ state, initial: false });
        syncSignedIn(state);

        // Sync with legacy userPublickey store BEFORE clearing lockedVaultPubkey
        // so store subscribers never observe a transient state where both are
        // empty during passkey unlock.
        const isAuthenticatedNow = Boolean(state.isAuthenticated && state.publicKey);
        if (isAuthenticatedNow) {
          userPublickey.set(state.publicKey);
          lockedVaultPubkey.set(null);
          // Synchronously answer "does this account obviously have a
          // wallet?" so the sidebar card never flashes "Set up a Wallet"
          // while the deferred restore check / envelope decryption are
          // still ahead. autoRestoreWalletAtLogin holds the flag through
          // an actual restore and clears it on every outcome.
          // First, so this doesn't answer "no wallet" for someone who is coming back.
          offerKeptWallet(state.publicKey);
          evaluateWalletSetupState(state.publicKey);
          // A new account's first profile that no relay accepted yet keeps
          // retrying in the background across reloads ($lib/pendingKind0).
          if (localStorage.getItem('zapcooking_pending_kind0')) {
            void import('$lib/pendingKind0').then((m) => m.startPendingKind0Retry(state.publicKey));
          }
          // Upgrade a legacy V1 Spark mnemonic (key = sha256(pubkey), so
          // readable by anyone with localStorage access) without waiting
          // for the user to open the wallet. Deferred so it never competes
          // with first paint; no-ops when there's nothing to migrate.
          setTimeout(() => void sweepLegacyMnemonic(state.publicKey), 2500);
          // Message subscriptions are lazy — initialized when user navigates to /messages.
          // This avoids flooding browser signers with NIP-44 decrypt requests on login.
          // The pantry relay (Groups) connects when /groups needs it (nip29
          // ensurePantryConnected): a pre-connect here opened a socket, sent
          // REQs the relay refused, and asked NIP-07 signers for an AUTH on
          // every login. The Following feed's relay lists load when that tab
          // opens (followOutbox → relayListCache): a login-time prewarm of
          // every follow's list made NDK's outbox tracker fetch each follow's
          // kind-3 contact list too — 30 MB on one /feed load.
          // Logout wipes wallet data by design; put the last-used wallet
          // back from the user's Nostr backups. Deferred so first paint
          // and the feed win the relay/signer bandwidth — the restore can
          // prompt NIP-07 users for one decrypt.
          setTimeout(
            () =>
              void autoRestoreWalletAtLogin(state.publicKey).finally(() =>
                offerKeptWallet(state.publicKey, { restored: true })
              ),
            2500
          );
        } else {
          if (state.isAuthenticated) lockedVaultPubkey.set(null);
          // A settled unauthenticated state must never keep a pubkey around
          // (locked vault, failed NIP-07 restore): clear it before the
          // transition guard below. The isLoading ping while a NIP-07 or
          // NIP-46 session restores is not settled: clearing there flipped
          // the pubkey to '' and back, and every per-account screen reset as
          // if the account had switched (issue #1066: Cheffy's first message
          // vanished). A failed restore ends with isLoading false and still
          // clears it.
          if (!state.isLoading) userPublickey.set('');
          // Logout cleanup only on a genuine authenticated → logged-out
          // transition. Intermediate unauthenticated states (the isLoading
          // ping while a NIP-07/NIP-46 session restores on refresh) must
          // NOT run it: wiping the persisted wallets there forced the
          // Nostr-backup auto-restore — a full wallet rescan and a
          // "restored" toast — on every single page load.
          if (!wasAuthenticated) {
            return;
          }
          stopMessageSubscription();
          clearMessages();
          resetInboxMove();
          clearDecryptCache();
          clearUnwrapCache();
          stopGroupSubscription();
          clearGroups();
          // Release every note's engagement subscriptions/dedupe sets and
          // wipe the engagement localStorage cache — the next user must
          // not inherit any of it.
          clearAllEngagementCaches();
          disconnectSparkWallet().catch(() => {});
          walletSetupCheckPending.set(false);
          // Not the wallet list or the Spark recovery phrase: a sign-in that fails ends
          // the session too, and nobody was asked. Signing out deletes them, after asking
          // (okToSignOut). Another account signing in clears the list (sessionCleanup).
        }

        if (browser && state.isAuthenticated && state.publicKey) {
          if (oneTapZapLoadedForPubkey !== state.publicKey) {
            oneTapZapLoadedForPubkey = state.publicKey;
            // Defer non-critical settings load to avoid competing with feed for relay bandwidth
            setTimeout(() => loadOneTapZapSettings(), 3000);
          }
          if (startSectionLoadedForPubkey !== state.publicKey) {
            startSectionLoadedForPubkey = state.publicKey;
            // The cookie is written now, not after the defer: it is what
            // tells `/` this browser belongs to a member (visitors land on
            // /explore), and a reload inside the 3s window must not lose it.
            rememberStartSectionAtSignIn();
            // Same defer: the start-section choice syncs from the account's
            // NIP-78 record without competing with the feed for relays.
            setTimeout(() => loadStartSectionSettings(), 3000);
          }
        } else {
          oneTapZapLoadedForPubkey = '';
          startSectionLoadedForPubkey = '';
        }

        // The early return above leaves this untouched: intermediate
        // restore pings are pre-auth, so the next real state still compares
        // against the last settled one.
        wasAuthenticated = isAuthenticatedNow;
      });

      // Initialize wallet manager on idle to restore lightweight wallets (NWC/WebLN)
      // while leaving the ~5 MB gz Breez Spark WASM for watchForSparkBackgroundStart.
      if (browser && 'requestIdleCallback' in window) {
        (window as any).requestIdleCallback(
          () => void initializeWalletManager({ deferSpark: true }),
          { timeout: 2000 }
        );
      } else {
        setTimeout(() => void initializeWalletManager({ deferSpark: true }), 1500);
      }

      // Remember the active wallet whenever it changes so the next login
      // can auto-restore it from the Nostr backups (logout wipes the
      // wallet data itself; the record holds no secrets).
      if (browser) {
        activeWallet.subscribe((wallet) => {
          if (wallet) rememberActiveWallet(wallet);
        });
      }

      // Safety timeout: if user never visits the feed (e.g. lands on /recipe/*),
      // ensure notifications and other deferred services still start after 10s
      feedInitialLoadTimeout = setTimeout(() => feedInitialLoadDone.set(true), 10000);

      console.log('Layout mounted - auth manager initialized');
    } catch (error) {
      console.error('Failed to initialize auth manager:', error);
    }
  });

  onDestroy(() => {
    if (unsubscribe) {
      unsubscribe();
    }
    if (feedInitialLoadTimeout !== null) {
      clearTimeout(feedInitialLoadTimeout);
    }
  });

  // One-shot pass to clear legacy nourish_scan_* localStorage entries
  // left behind when scan caching was removed in PR 3 commit 6. Runs
  // via requestIdleCallback so it doesn't block initial paint; sentinel
  // flag ensures single-run per browser. Wrapped so a dynamic-import
  // failure (chunk not yet cached, network blip) can't surface as an
  // unhandled rejection during app boot.
  onMount(async () => {
    try {
      const { cleanupLegacyScanCache } = await import('$lib/nourish/scanCacheCleanup');
      cleanupLegacyScanCache();
    } catch (err) {
      console.warn('[nourish.scan-cleanup.import-failed]', err);
    }
  });

  // Drop the Garden feed's IndexedDB cache, orphaned when the garden
  // relay was decommissioned. Fire-and-forget: a failed or blocked
  // delete must never delay app init — it simply runs again on a
  // future load (deleting a nonexistent database is a no-op).
  onMount(() => {
    if (browser) {
      try {
        // Once per browser: the delete of a nonexistent database is a no-op,
        // but each attempt still opens IndexedDB during app boot.
        const DONE = 'zc:garden-cache-dropped';
        if (!localStorage.getItem(DONE)) {
          indexedDB.deleteDatabase('zapcooking-garden-cache');
          localStorage.setItem(DONE, '1');
        }
      } catch {
        // ignore — implicitly retried on the next app load
      }
    }
  });

  // When the tab returns from background (hidden ≥1s), refresh the
  // most-recently-touched engagement counts. batchFetchEngagement has its
  // own 5-min TTL so a near-zero-gap return is cheap.
  //
  // Edge-trigger on the counter increment — without this latch, an
  // unrelated change to userPublickey/ndk (login, reconnect) while the
  // counter is already > 0 would re-fire the refresh.
  let lastSeenTabVisible = 0;
  $: if ($tabVisibleAfterHide > lastSeenTabVisible) {
    lastSeenTabVisible = $tabVisibleAfterHide;
    if ($userPublickey && $ndk) {
      refreshActiveEngagement($ndk, $userPublickey).catch((err) =>
        console.warn('[tab-visible] engagement refresh failed:', err)
      );
    }
  }

  // Paid themes follow the signed-in account: load its unlocks on sign-in and
  // drop them on sign-out, which also re-renders a locked theme as Zap Original.
  let unlocksFor: string | null = null;
  $: if (browser && ($userPublickey || null) !== unlocksFor) {
    unlocksFor = $userPublickey || null;
    loadThemeUnlocks(unlocksFor);
  }
</script>

<svelte:head>
  {#if !hasCustomOgTags}
    <title>{title}</title>
    <meta name="description" content={description} />
    <link rel="canonical" href={canonical} />

    <meta property="og:title" content={ogTitle} />
    <meta property="og:description" content={description} />
    <meta property="og:type" content="website" />
    <meta property="og:url" content={canonical} />
    <meta property="og:image" content={ogImage} />

    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content={ogTitle} />
    <meta name="twitter:description" content={description} />
    <meta name="twitter:image" content={ogImage} />
  {/if}
</svelte:head>

<ErrorBoundary fallback="Something went wrong with the page layout. Please refresh the page.">
  <a class="skip-to-content" href="#app-content" on:click={skipToContent}>Skip to content</a>
  <div
    class="h-screen scroll-smooth overflow-hidden transition-colors duration-200 safe-area-container"
  >
    {#if !kitchenMode}<OfflineIndicator />{/if}
    <div class="flex flex-col h-full overflow-hidden">
      {#if $feedInitialLoadDone}
        <NotificationSubscriber />
      {/if}
      <!-- Fixed sidebar -->
      {#if !kitchenMode}
        <DesktopSideNav />
        <!-- Header. Fixed to the viewport (not sticky inside the scroll
           container) so it stays put while the page content scrolls and
           rubber-band-bounces behind it. -->
        <!-- ≥xl the strip is gone: search and the account controls nest
             in the sidebar (DesktopSideNav), and --header-h collapses to
             zero in app.css so no space is reserved. -->
        <div
          class="header-blur fixed top-0 left-0 right-0 lg:left-[calc(14rem_+_5px)] xl:left-[calc(20rem_+_5px)] z-30 py-3 px-4 xl:hidden"
          class:phone-hidden={$page.url.pathname === '/bites'}
          on:click|self={scrollToTop}
        >
          <Header />
        </div>
      {/if}
      <!-- Full-page scroll container: clip horizontal overflow to prevent Safari horizontal scroll/gap.
           Top padding clears the fixed header via the CSS-deterministic
           --header-h (defined in app.css); the same var lets sticky
           sub-headers sit directly below it. -->
      <div
        id="app-scroll"
        class:kitchen-scroll={kitchenMode}
        class="mood-canvas flex-1 min-h-0 min-w-0 overflow-y-auto overflow-x-hidden {kitchenMode
          ? ''
          : 'lg:ml-[calc(14rem_+_5px)] xl:ml-[calc(20rem_+_5px)]'}"
        style="background-color: var(--color-bg-primary); padding-top: {kitchenMode
          ? '0px'
          : 'var(--header-h)'};"
      >
        <div
          class="mood-sheet {kitchenMode
            ? ''
            : 'px-4 pt-3 lg:pl-[26px]'} min-w-0 max-w-full flex flex-col min-h-full {kitchenMode ||
          $page.url.pathname.startsWith('/messages') ||
          $page.url.pathname.startsWith('/groups')
            ? ''
            : 'pb-16 lg:pb-8'}"
          style="--footer-max: {footerMaxWidth};"
        >
          <!-- Grow the page content so the footer is pushed to the bottom on
               short pages instead of floating mid-viewport. -->
          <div id="app-content" tabindex="-1" class="flex-1 min-w-0 max-w-full">
            {#if isBlockedLink($page.url.pathname, $blockedEventIds)}
              <ContentUnavailable />
            {:else}
              <slot />
            {/if}
          </div>
          {#if !kitchenMode && !$page.url.pathname.startsWith('/messages') && !$page.url.pathname.startsWith('/groups')}
            <div class="contents" class:phone-hidden={$page.url.pathname === '/bites'}>
              <Footer />
            </div>
          {/if}
        </div>
      </div>
      <!-- Floating controls yield to a page-owned bottom bar (see
           $lib/stores/bottomDock) so nothing overlaps it.
           They also hide while the wallet is open: on phones they would cover
           the wallet's own buttons. In cooking preferences they'd cover what
           a button there just did. -->
      {#if !kitchenMode && !$page.url.pathname.startsWith('/messages') && !$page.url.pathname.startsWith('/groups') && !$page.url.pathname.startsWith('/my-kitchen/preferences') && !$monoComposerOpen && !$bottomDockOccupied && !$walletModalOpen}
        <CreateButton />
      {/if}
      {#if !kitchenMode && !$page.url.pathname.startsWith('/messages') && !$page.url.pathname.startsWith('/groups') && !$page.url.pathname.startsWith('/my-kitchen/preferences') && !$bottomDockOccupied && !$walletModalOpen}
        <ScrollToTopButton />
      {/if}
      {#if !kitchenMode}
        <BottomNav />
        {#if $cookingToolsLoader.component}
          <svelte:component this={$cookingToolsLoader.component} />
        {:else if $cookingToolsOpen && $cookingToolsLoader.status === 'failed'}
          <LazyLoadErrorDialog
            title="Couldn't load cooking tools"
            message="The cooking tools panel didn't download. Check your connection and try again."
            error={$cookingToolsLoader.error}
            onRetry={cookingToolsLoader.retry}
            onClose={() => cookingToolsStore.close()}
          />
        {/if}
      {/if}
      {#if showCheffy && $cheffyMessengerLoader.component}
        <!-- The floating launcher was retired (A2); Cheffy opens from the
             header Intelligence menu's "Ask Cheffy" item. The messenger
             stays gated here and on /explore's own entry points. -->
        <svelte:component this={$cheffyMessengerLoader.component} />
      {:else if $cheffyMessengerRequested && $cheffyMessengerLoader.status === 'failed'}
        <LazyLoadErrorDialog
          title="Couldn't load Cheffy"
          message="The Cheffy messenger didn't download. Check your connection and try again. Your conversation so far is kept. If this keeps happening, reload the page."
          error={$cheffyMessengerLoader.error}
          onRetry={cheffyMessengerLoader.retry}
          onClose={closeCheffy}
        />
      {/if}
      <MobileNavDrawer />
      <UserSidePanel />
      <MobileSearchOverlay />
      {#if $profilePreviewLoader.component}
        <svelte:component this={$profilePreviewLoader.component} />
      {:else if $profilePreviewRequested && $profilePreviewLoader.status === 'failed'}
        <LazyLoadErrorDialog
          title="Couldn't load profile"
          message="The profile preview didn't download. Check your connection and try again."
          error={$profilePreviewLoader.error}
          onRetry={profilePreviewLoader.retry}
          onClose={closeProfilePreview}
        />
      {/if}
      {#if $monoComposerLoader.component}
        <svelte:component this={$monoComposerLoader.component} />
      {:else if $monoComposerOpen && $monoComposerLoader.status === 'failed'}
        <LazyLoadErrorDialog
          title="Couldn't load composer"
          message="The composer didn't download. Check your connection and try again."
          error={$monoComposerLoader.error}
          onRetry={monoComposerLoader.retry}
          onClose={closeMonoComposer}
        />
      {/if}
      {#if $biteComposerOpen && $biteComposerLoader.component}
        <svelte:component this={$biteComposerLoader.component} />
      {:else if $biteComposerOpen && $biteComposerLoader.status === 'failed'}
        <LazyLoadErrorDialog
          title="Couldn't load the editor"
          message="The Bite editor didn't download. Check your connection and try again. If this keeps happening, reload the page."
          error={$biteComposerLoader.error}
          onRetry={biteComposerLoader.retry}
          onClose={() => biteComposerOpen.set(false)}
        />
      {/if}
      {#if $bitePosting}
        <!-- Already here: the composer, which starts every one, imports it too. -->
        {#await import('../components/bites/BitePostingStrip.svelte') then strip}
          <svelte:component this={strip.default} />
        {/await}
      {/if}
      {#if $walletModalLoader.component}
        <svelte:component this={$walletModalLoader.component} />
      {:else if $walletModalOpen && $walletModalLoader.status === 'failed'}
        <LazyLoadErrorDialog
          title="Couldn't load wallet"
          message="The wallet interface didn't download. Check your connection and try again."
          error={$walletModalLoader.error}
          onRetry={walletModalLoader.retry}
          onClose={closeWallet}
        />
      {/if}
      {#if $loginOverlayOpen && $loginOverlayLoader.component}
        <svelte:component this={$loginOverlayLoader.component} />
      {:else if $loginOverlayOpen && $loginOverlayLoader.status === 'failed'}
        <LazyLoadErrorDialog
          title="Couldn't load sign-in"
          message="The sign-in dialog didn't download. Check your connection and try again."
          error={$loginOverlayLoader.error}
          onRetry={loginOverlayLoader.retry}
          onClose={() => loginOverlayOpen.set(false)}
        />
      {/if}
      {#if authManager}
        <!-- The passkey/backup nudge shows only in Settings and Notifications
             (never floating); the dialog follows a failed one-prompt unlock. -->
        <AccountNudgeController />
        <VaultUnlockOutcomeDialog />
      {/if}
      {#if !kitchenMode}
        {#if $cookPlusDiscoveryLoader.component}
          <svelte:component
            this={$cookPlusDiscoveryLoader.component}
            membershipEnabled={data.membershipEnabled === 'true'}
          />
        {/if}
        <CookPlusPromoBar membershipEnabled={data.membershipEnabled === 'true'} />
        <AppBanner enabled={data.appBannerEnabled === 'true'} />
        <InboxNotice />
        <RenewNotice />
      {/if}
      <SignOutWarning />
      <OtherTabAccountNotice />
      <ToastContainer />
      <PendingIndicator />
      <MiningIndicator />
      {#if $streamDockLoader.component}
        <svelte:component this={$streamDockLoader.component} />
      {:else if $streamDockRequested && $streamDockLoader.status === 'failed'}
        <LazyLoadErrorDialog
          title="Couldn't load stream player"
          message="The stream player didn't download. Check your connection and try again."
          error={$streamDockLoader.error}
          onRetry={streamDockLoader.retry}
          onClose={stopStream}
        />
      {/if}
    </div>
  </div>
</ErrorBoundary>

<style>
  .skip-to-content {
    position: fixed;
    top: 1rem;
    left: 1rem;
    z-index: 10000;
    padding: 0.75rem 1rem;
    background: var(--color-bg-primary);
    color: var(--color-text-primary);
    border: 2px solid var(--color-primary);
    border-radius: 0.5rem;
    transform: translateY(calc(-100% - 2rem));
  }
  .skip-to-content:focus {
    transform: translateY(0);
  }
  #app-content {
    scroll-margin-top: calc(var(--header-h) + 0.75rem);
  }
  /* The main area is focusable (tabindex -1) only as the skip link's
     target. iPhone Safari also focuses it on a tap on plain content and
     then draws :focus-visible, which showed as an orange ring around the
     page (Go live host page, stream pages). Outline it only after a
     keyboard skip. */
  #app-content:focus {
    outline: none;
  }
  :global(#app-content[data-skip-focus]:focus) {
    outline: 2px solid var(--color-primary);
    outline-offset: 4px;
  }
  .kitchen-scroll {
    scrollbar-width: none;
  }
  .kitchen-scroll::-webkit-scrollbar {
    display: none;
  }
  /* Safe area support for Android/iOS edge-to-edge displays */
  /* /bites fills a phone's screen and brings its own menu button. */
  @media (max-width: 1023px) {
    .phone-hidden {
      display: none;
    }
  }

  .safe-area-container {
    padding-left: env(safe-area-inset-left, 0px);
    padding-right: env(safe-area-inset-right, 0px);
  }

  /* Extra bottom padding on mobile to account for bottom nav + safe area */
  @media (max-width: 1023px) {
    .safe-area-content {
      padding-bottom: env(safe-area-inset-bottom, 0px);
    }
  }

  /* The fixed header shows the page canvas: the solid background plus the mood's
     texture (none for flat moods), pinned to the viewport so it lines up exactly
     with the canvas behind the sidebar and content. It covers content scrolling
     beneath it, and a hairline marks its bottom edge. Every theme uses this one
     treatment; there is no frosted glass, pipe connector or sidebar separator.
     The texture sits on its own layer and fades out before the bottom edge, so
     motifs never get sliced in half where the header meets the solid content
     sheet; its left edge meets the sidebar canvas, which stays continuous. */
  .header-blur {
    background-color: var(--color-bg-primary);
  }
  .header-blur::before {
    content: '';
    position: absolute;
    inset: 0;
    z-index: -1;
    background-image: var(--mood-texture);
    background-size: var(--mood-texture-size);
    background-position: var(--mood-texture-position);
    background-attachment: fixed;
    -webkit-mask-image: linear-gradient(to bottom, #000 35%, transparent 92%);
    mask-image: linear-gradient(to bottom, #000 35%, transparent 92%);
    pointer-events: none;
  }
  /* Below desktop the header is packed edge to edge with controls and there is no
     sidebar canvas to continue, so it stays flat rather than showing motifs
     half-hidden behind the logo and buttons. */
  @media (max-width: 1023.98px) {
    .header-blur::before {
      display: none;
    }
  }
  /* On desktop, also clear the texture from behind the account controls at the
     right so no motif peeks out half-hidden under a button or icon. */
  @media (min-width: 1024px) {
    .header-blur::before {
      -webkit-mask-image:
        linear-gradient(to bottom, #000 35%, transparent 92%),
        linear-gradient(to left, transparent 300px, #000 380px);
      -webkit-mask-composite: source-in;
      mask-image:
        linear-gradient(to bottom, #000 35%, transparent 92%),
        linear-gradient(to left, transparent 300px, #000 380px);
      mask-composite: intersect;
    }
  }
  .header-blur::after {
    content: '';
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 1px;
    background: color-mix(in srgb, var(--color-input-border) 60%, transparent);
    pointer-events: none;
  }
  :global(.dark) .header-blur::after {
    background: color-mix(in srgb, var(--color-input-border) 30%, transparent);
  }

  /* Safe-area-aware top padding, applied at ALL widths so the painted header
     height always equals the CSS-computed --header-h (single source of truth
     in app.css — same max() expression). `env(safe-area-inset-top, 0px)` alone
     would collapse to 0 on non-notched browsers (regular Chrome/Safari/Firefox
     on mobile and desktop), making the avatar touch the viewport top; `max()`
     keeps the baseline 0.75rem (matching the wrapper's `py-3`) and grows for
     devices with a real notch inset. */
  .header-blur {
    padding-top: max(env(safe-area-inset-top, 0px), var(--header-gap));
  }
</style>
