<script lang="ts">
  import { goto } from '$app/navigation';
  import { onDestroy, onMount, tick } from 'svelte';
  import { get } from 'svelte/store';
  import { browser } from '$app/environment';
  import { userPublickey } from '$lib/nostr';
  import { recordNudgeMoment } from '$lib/accountNudge';
  import { portal } from '../Modal.svelte';
  import { getAuthManager } from '$lib/authManager';
  import {
    legacyBackupNoticePending,
    claimLegacyBackupNotice
  } from '$lib/wallet/legacyBackupNotice';
  import { stackedDialog, suspendWallet } from '$lib/wallet/stackedDialog';
  import Button from '../Button.svelte';
  import {
    wallets,
    activeWallet,
    walletBalance,
    walletConnected,
    walletLoading,
    balanceVisible,
    toggleBalanceVisibility,
    type Wallet
  } from '$lib/wallet';
  import {
    connectWallet,
    disconnectWallet,
    refreshBalance,
    createInvoice,
    lookupInvoice,
    sendPayment,
    isValidNwcUrl,
    getPaymentHistory,
    pendingTransactions,
    addPendingTransaction,
    updatePendingTransaction,
    removePendingTransaction,
    reconcilePendingWithHistory,
    transactionsNeedRefresh,
    ensurePendingTransactionsLoaded,
    type Transaction
  } from '$lib/wallet/walletManager';
  import { sanitizeSatsInput, satsFromInput } from '$lib/wallet/satsInput';
  import { closeWallet as closeWalletModal, walletModalOpen } from '$lib/wallet/walletModalStore';
  import {
    parseNwcUrl,
    getNwcInfo,
    connectNwc,
    isNwcConnectedTo,
    getNwcLud16
  } from '$lib/wallet/nwc';
  import {
    backupNwcToNostr,
    restoreNwcFromAnyApp,
    type RestoredNwc,
    hasNwcBackupInNostr,
    isNwcConnectionBackedUp,
    isOurNwcBackupOf,
    deleteBackupFromNostr as deleteNwcBackupFromNostr
  } from '$lib/wallet/nwcBackup';
  import { assertStillSignedInAs } from '$lib/otherTabAccount';
  import { askAgain } from '$lib/askAgain';
  import {
    createAndConnectWallet as createSparkWallet,
    restoreFromMnemonic,
    backupWalletToNostr,
    listSparkBackups,
    findSparkBackups,
    restoreSparkBackup,
    loadMnemonic,
    lightningAddress as sparkLightningAddressStore,
    walletInitialized as sparkWalletInitialized,
    sparkSyncing,
    checkLightningAddressAvailable,
    registerLightningAddress,
    deleteLightningAddress,
    onSparkEvent,
    recentSparkPayments,
    deleteBackupFromNostr as deleteSparkBackupFromNostr,
    getSparkWalletId,
    getSparkWalletInfo,
    receiveOnchain,
    prepareOnchainSend,
    onchainWallet,
    listUnclaimedDeposits,
    claimDeposit,
    quoteLnurlPayment,
    claimDepositWithNetworkFee,
    refundDeposit,
    stableBalance,
    setStableBalanceEnabled,
    isBitcoinAddress,
    type SparkBackupEntry,
    type UnclaimedDeposit,
    type ClaimDepositResult,
    type RefundDepositResult
  } from '$lib/spark';
  import { formatStableBalance } from '$lib/spark/format';
  import { hasEncryptionSupport } from '$lib/encryptionService';
  import { syncLightningAddressToProfile } from '$lib/spark/profileSync';
  import { readZapProfile } from '$lib/wallet/zapAddress';
  import { isUnsaved, setUnsaved } from '$lib/wallet/unsavedWallets';
  import { qr } from '@svelte-put/qr/svg';
  import { ndk, ndkReady } from '$lib/nostr';
  import { nip19 } from 'nostr-tools';
  import { signedWords, type SignedWords } from '$lib/wallet/messageParts';
  import { extensionPayment, trackExtensionPayment } from '$lib/wallet/extensionPayment';
  import ZapIcon from '../icons/ZapIcon.svelte';
  import PlusIcon from 'phosphor-svelte/lib/Plus';
  import TrashIcon from 'phosphor-svelte/lib/Trash';
  import CloudArrowUpIcon from 'phosphor-svelte/lib/CloudArrowUp';
  import ArrowUpIcon from 'phosphor-svelte/lib/ArrowUp';
  import ArrowDownIcon from 'phosphor-svelte/lib/ArrowDown';
  import ClockIcon from 'phosphor-svelte/lib/Clock';
  import CheckCircleIcon from 'phosphor-svelte/lib/CheckCircle';
  import WarningIcon from 'phosphor-svelte/lib/Warning';
  import LightningIcon from 'phosphor-svelte/lib/Lightning';
  import EyeIcon from 'phosphor-svelte/lib/Eye';
  import EyeSlashIcon from 'phosphor-svelte/lib/EyeSlash';
  import RefreshIcon from '../icons/RefreshIcon.svelte';
  import KeyIcon from 'phosphor-svelte/lib/Key';
  import DownloadSimpleIcon from 'phosphor-svelte/lib/DownloadSimple';
  import CopyIcon from 'phosphor-svelte/lib/Copy';
  import InfoIcon from 'phosphor-svelte/lib/Info';
  import LinkIcon from 'phosphor-svelte/lib/Link';
  import QrCodeIcon from 'phosphor-svelte/lib/QrCode';
  import CheckIcon from 'phosphor-svelte/lib/Check';
  import XIcon from 'phosphor-svelte/lib/X';
  import UserCirclePlusIcon from 'phosphor-svelte/lib/UserCirclePlus';
  import SparkLogo from '../icons/SparkLogo.svelte';
  import ArrowLeftIcon from 'phosphor-svelte/lib/ArrowLeft';
  import WalletHeader from './WalletHeader.svelte';
  import WalletBar from './WalletBar.svelte';
  import WalletAdd from './WalletAdd.svelte';
  import WalletSwitcher from './WalletSwitcher.svelte';
  import WalletActivityItem from './WalletActivityItem.svelte';
  import WalletZaps from './WalletZaps.svelte';
  import WalletBackups from './WalletBackups.svelte';
  import WalletZapSetup from './WalletZapSetup.svelte';
  import BitcoinIcon from '../icons/BitcoinIcon.svelte';
  import NwcLogo from '../icons/NwcLogo.svelte';
  import BitcoinConnectLogo from '../icons/BitcoinConnectLogo.svelte';
  import CustomAvatar from '../CustomAvatar.svelte';
  import CustomName from '../CustomName.svelte';
  import ShieldCheckIcon from 'phosphor-svelte/lib/ShieldCheck';
  import WalletRecoveryHelpModal from '../WalletRecoveryHelpModal.svelte';
  import CheckRelayBackupsModal from '../CheckRelayBackupsModal.svelte';
  import BrantaBadge from '../BrantaBadge.svelte';
  import {
    bitcoinConnectEnabled,
    bitcoinConnectWalletInfo,
    bitcoinConnectBalance,
    bitcoinConnectBalanceLoading,
    enableBitcoinConnect,
    disableBitcoinConnect,
    refreshBitcoinConnectBalance
  } from '$lib/wallet/bitcoinConnect';

  import {
    weblnConnected,
    weblnWalletName,
    weblnBalance,
    weblnBalanceLoading,
    isWeblnAvailable,
    knownExtension,
    enableWebln,
    disableWebln,
    readWeblnBalance
  } from '$lib/wallet/webln';
  import {
    payer,
    payWithOutside,
    payWithWallet,
    settlePayer,
    type OutsideWallet
  } from '$lib/wallet/payer';
  import { backupDay } from '$lib/wallet/backupDay';
  import { savedBackups } from '$lib/wallet/walletBackupSearch';
  import { lightningService } from '$lib/lightningService';
  import { isNofferString, decodeNoffer } from '$lib/clink/noffer';
  import {
    createOnchainQuotes,
    preparedFor,
    type OnchainAsk,
    type OnchainQuote
  } from '$lib/wallet/onchainQuote';
  import {
    UNSETTLED_PREFIX,
    isDamaged,
    onchainSends,
    ONCHAIN_PENDING_TITLE,
    type Kept,
    type OnchainResult,
    type Unsettled,
    type WalletPayment
  } from '$lib/wallet/onchainSend';
  import OnchainPending from './OnchainPending.svelte';
  import {
    formatOfferSats,
    offerAmountDiffers,
    offerNeedsAmount,
    payOffer,
    payOfferInvoice,
    type OfferInvoice
  } from '$lib/clink/payOffer';
  import OfferQuestion from '../clink/OfferQuestion.svelte';
  import { PENDING_MESSAGE, type PaymentResult } from '$lib/wallet/paymentOutcome';
  import { NofferError, type NofferData } from '$lib/clink/types';
  import { displayCurrency } from '$lib/currencyStore';
  import CurrencySelector from '../CurrencySelector.svelte';
  import DenominatedBalance from '../DenominatedBalance.svelte';
  import Spinner from '../Spinner.svelte';

  // Pull-to-refresh refs

  let showAddWallet = false;
  /** A step of adding one: null is where they pick how. */
  let addStep: 'phrase' | 'nwc' | null = null;
  let nwcConnectionString = '';
  let isConnecting = false;
  /** Asking relays for the wallet backup, which can take several seconds. */
  let isFindingNwcBackup = false;
  let errorMessage = '';
  let successMessage = '';
  let mnemonicVisible = false;

  let restoreMnemonicInput = '';
  let sparkLoadingMessage = ''; // Status message during Spark operations

  // Delete confirmation state
  let walletToDelete: { id: number; name: string; kind: number; data: string } | null = null;
  let deleteRelayBackups = false; // Checkbox state for also deleting relay backups
  let isDeletingWallet = false;
  /** A backup of the Spark wallet being removed was seen on Nostr. */
  let removalSaved = false;
  /** There is one NWC backup: is it of the wallet being removed, or of another? */
  let removalBackup: 'this' | 'other' | 'maybe' | 'unanswered' | 'unsure' = 'unsure';
  let removalLook = 0;
  $: void lookAtRemoval(walletToDelete);
  async function lookAtRemoval(wallet: typeof walletToDelete) {
    const look = ++removalLook;
    removalBackup = 'unsure';
    // Known already, for the wallet that pays: no question that goes away again.
    removalSaved = wallet?.kind === 4 && wallet.data === $activeWallet?.data && activeBackup.is === 'saved';
    const pubkey = $userPublickey;
    if (wallet?.kind === 4) {
      const spark = (await savedBackups(pubkey).catch(() => null))?.spark ?? {};
      if (look === removalLook && spark[wallet.data]) removalSaved = true;
    }
    if (wallet?.kind !== 3) return;
    const ours = await isOurNwcBackupOf(pubkey, wallet.data).catch(() => null);
    const saved = ours ? null : await savedBackups(pubkey).catch(() => null);
    const there = saved?.nwc;
    if (look !== removalLook) return;
    if (ours) removalBackup = 'this';
    else if (there) removalBackup = ours === false ? 'other' : 'maybe';
    else if (!saved?.complete) removalBackup = 'unanswered';
  }
  /** Removing it may leave nothing but the phrase, which they haven't said they wrote down.
      After the look, which may know at once. */
  $: phraseIsAll =
    walletToDelete?.kind === 4 &&
    writtenFor !== walletToDelete.data &&
    (!removalSaved || deleteRelayBackups);
  let phraseKept = false;
  $: if (!phraseIsAll) phraseKept = false;

  // Wallet options (shared between Spark and NWC)
  let revealedMnemonic: string | null = null;
  /** An NWC connection string, shown in the same window as a recovery phrase. */
  let revealedConnection: string | null = null;

  // One-time "save your recovery phrase" notice for a Spark wallet whose
  // backup only opened through the legacy decrypt fallback (#897). Driven
  // by store subscriptions rather than `$:` (see the reactive-slot note on
  // the Nostr-backup gate below).
  let legacyNoticeWalletId: string | null = null;

  function checkLegacyBackupNotice(pending: string[], list: { kind: number; data: string }[]) {
    if (legacyNoticeWalletId || pending.length === 0) return;
    legacyNoticeWalletId = claimLegacyBackupNotice(pending, list);
  }

  onMount(() => {
    let pending: string[] = [];
    let list: { kind: number; data: string }[] = [];
    const unsubPending = legacyBackupNoticePending.subscribe((value) => {
      pending = value;
      checkLegacyBackupNotice(pending, list);
    });
    const unsubWallets = wallets.subscribe((value) => {
      list = value;
      checkLegacyBackupNotice(pending, list);
    });
    return () => {
      unsubPending();
      unsubWallets();
    };
  });

  async function showLegacyNoticePhrase() {
    legacyNoticeWalletId = null;
    await handleRevealMnemonic();
  }

  async function copyRevealedMnemonic() {
    const secret = revealedConnection ?? revealedMnemonic;
    if (secret && (await copyToClipboard(secret))) {
      successMessage = revealedConnection ? 'Connection string copied' : 'Recovery phrase copied';
    } else {
      errorMessage = 'Failed to copy to clipboard';
    }
  }
  let isBackingUp = false;

  /** What settings say about the wallet that is on, once asked, and for which wallet. */
  type InfoLine = { name: string; value: string; code?: boolean };
  let walletInfo: { of: number; lines: InfoLine[]; methods?: string[] } | null = null;
  let isLoadingWalletInfo = false;

  // Portal target for modals (renders at body level to fix positioning)
  $: portalTarget = browser ? document.body : null;

  // Lightning address state
  let newLightningUsername = '';
  let isCheckingAvailability = false;
  let isUsernameAvailable: boolean | null = null;
  let isRegisteringAddress = false;
  let isDeletingAddress = false;
  let isSyncingProfile = false;
  let showSyncConfirmModal = false;
  let showNwcSyncConfirmModal = false;
  /** A backup that was found, but may since have been deleted. Connected only if they say so. */
  let uncertainNwcBackup:
    | (RestoredNwc & {
        pubkey: string;
        /** Some relays may still answer, and settle it. */
        checking: boolean;
      })
    | null = null;
  // Closed: nothing is to be connected any more.
  let closed = false;
  onDestroy(() => {
    closed = true;
    uncertainNwcBackup = null;
    resumeWallet?.();
  });
  // It isn't the next account's.
  $: if (uncertainNwcBackup && uncertainNwcBackup.pubkey !== $userPublickey) uncertainNwcBackup = null;
  let secretsOf = $userPublickey;
  $: if ($userPublickey !== secretsOf) {
    secretsOf = $userPublickey;
    closeRevealMnemonicModal();
    profileLud16 = null;
    noZapAddress = false;
    void fetchProfileLud16();
  }
  let showDeleteAddressConfirmModal = false;
  let showRecoveryHelpModal = false;
  let showCheckRelayBackupsModal = false;
  let checkRelayBackupsWalletType: 'spark' | 'nwc' = 'spark';
  // They look after their own keys, and focus.
  let resumeWallet: (() => void) | null = null;
  $: if (showRecoveryHelpModal || showCheckRelayBackupsModal) resumeWallet ??= suspendWallet();
  else resumeWallet = (resumeWallet?.(), null);
  let availabilityCheckTimeout: ReturnType<typeof setTimeout> | null = null;
  let showSparkCreateConfirmModal = false;

  // User's profile lud16 (from Nostr kind 0)
  let profileLud16: string | null = null;
  let isLoadingProfileLud16 = false;
  /** Their profile has no address, for certain: relays that didn't answer don't count. */
  let noZapAddress = false;
  let profileReads = 0;

  // Check if profile lud16 matches Spark wallet address
  $: isProfileSynced =
    profileLud16 &&
    $sparkLightningAddressStore &&
    profileLud16.toLowerCase().trim() === $sparkLightningAddressStore.toLowerCase().trim();

  // NWC Lightning address from connection string
  $: nwcLud16 =
    $activeWallet?.kind === 3 && $activeWallet?.data ? getNwcLud16($activeWallet.data) : null;

  // Check if NWC lud16 matches profile
  $: isNwcProfileSynced =
    nwcLud16 && profileLud16 && nwcLud16.toLowerCase().trim() === profileLud16.toLowerCase().trim();

  // Check if a Spark wallet already exists (only one allowed at a time)
  $: hasExistingSparkWallet = $wallets.some((w) => w.kind === 4);

  // Get the active Spark wallet (for on-chain features)
  $: activeSparkWallet = $wallets.find((w) => w.kind === 4) || null;

  // Check if an NWC wallet already exists (only one allowed at a time)
  $: hasExistingNwcWallet = $wallets.some((w) => w.kind === 3);

  $: hasAnyWallet = $wallets.length > 0 || $weblnConnected || $bitcoinConnectEnabled;
  $: showPicker = showAddWallet || !hasAnyWallet;

  // Tracks whether the wallet modal body has been scrolled. Drives the
  // sticky/compact balance header so the user can always see their
  // balance even after scrolling into the transaction list.
  let isPanelScrolled = false;
  let panelScrollEl: HTMLElement | null = null;

  function backFromPicker() {
    if (isConnecting) return;
    if (addStep) {
      addStep = null;
      restoreMnemonicInput = '';
      nwcConnectionString = '';
      errorMessage = '';
    } else {
      closePicker();
    }
  }

  function closePicker() {
    showAddWallet = false;
    addStep = null;
    nwcConnectionString = '';
    restoreMnemonicInput = '';
  }

  // Backups found on the relays, for the screen that adds a wallet. Relays are still
  // connecting when the page has just loaded, so an unsure answer is asked for again.
  const LOOK_AGAIN_MS = [3000, 8000, 14000];
  const LOOK_LIMIT_MS = 8000;
  /** Once one kind has answered, how long the other gets, so that both show up together. */
  const TOGETHER_MS = 1200;
  let foundSpark: SparkBackupEntry[] | null = null;
  let foundNwc = false;
  let isLooking = false;
  /** Asked again by itself, which the screen doesn't show. */
  let isLookingAgain = false;
  let lookedUnsure = false;
  let lookedFor = '';
  let looks = 0;

  const inTime = <T,>(asked: Promise<T>): Promise<T | null> =>
    Promise.race([
      asked.catch(() => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), LOOK_LIMIT_MS))
    ]);

  async function lookForBackups(pubkey: string, turn = 0) {
    const look = ++looks;
    const stale = () => closed || look !== looks || $userPublickey !== pubkey;
    isLooking = true;
    isLookingAgain = turn > 0;
    const got: { spark?: Awaited<ReturnType<typeof findSparkBackups>> | null; nwc?: boolean | null } = {};
    const show = () => {
      if (stale()) return;
      if (got.spark?.backups.length) foundSpark = got.spark.backups;
      else if (got.spark?.complete) foundSpark = [];
      if (typeof got.nwc === 'boolean') foundNwc = got.nwc;
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const soon = () => (timer ??= setTimeout(show, TOGETHER_MS));
    await Promise.all([
      inTime(findSparkBackups(pubkey)).then((found) => {
        got.spark = found;
        soon();
      }),
      inTime(hasNwcBackupInNostr(pubkey)).then((there) => {
        got.nwc = there;
        soon();
      })
    ]);
    clearTimeout(timer);
    if (stale()) return;
    show();
    const unsure = typeof got.nwc !== 'boolean' || !(got.spark?.backups.length || got.spark?.complete);
    isLooking = false;
    lookedUnsure = unsure;
    const wait = LOOK_AGAIN_MS[turn];
    if (!unsure || wait === undefined) return;
    setTimeout(() => {
      if (!stale() && showPicker) void lookForBackups(pubkey, turn + 1);
    }, wait);
  }

  // A browser wallet's own balance. Sidecar and Coaster ask before sharing it.
  // Once each time the wallet opens, not when the extension comes and goes meanwhile.
  let readOnOpening = false;
  $: if (!$walletModalOpen) readOnOpening = false;
  $: if ($walletModalOpen && $payer === 'webln' && $weblnConnected && !readOnOpening) {
    readOnOpening = true;
    void readWeblnBalance('open');
  }

  // Auto-fetch the Bitcoin Connect balance when the wallet modal opens
  // and it's the one that pays — otherwise the user lands on a sparse
  // "Balance unavailable" screen and has to click Refresh manually.
  let bcBalanceFetched = false;
  $: if (
    $walletModalOpen &&
    $payer === 'bitcoin-connect' &&
    $bitcoinConnectWalletInfo.connected &&
    $bitcoinConnectBalance === null &&
    !$bitcoinConnectBalanceLoading &&
    !bcBalanceFetched
  ) {
    bcBalanceFetched = true;
    refreshBitcoinConnectBalance();
  }
  $: if (!$walletModalOpen) bcBalanceFetched = false;

  // Check if signer extension supports encryption (NIP-44 or NIP-04)
  // Required for wallet backup functionality
  let encryptionSupported: boolean = false;
  let isNip46User: boolean = false;

  function checkEncryptionSupport() {
    encryptionSupported = hasEncryptionSupport();

    // Check if user is logged in via NIP-46 (remote signer)
    const authManager = getAuthManager();
    isNip46User = authManager?.getState()?.authMethod === 'nip46';
  }

  // Nostr-relay backup is unavailable for NIP-46 remote signers. Some
  // NIP-46 remote signers may encrypt under their session/auth key
  // rather than the user's real identity key, producing ciphertext no
  // future session can decrypt. Since we can't reliably tell which
  // remote signers do this, the conservative default is to allow new
  // backups only from nsec / NIP-07 users.
  //
  // NOTE: the gate is deliberately NOT a `$:` derived. In this
  // component (large enough to exceed 192 reactive slots) the compiled
  // dirty-bitmask guard for `$: canShowNostrBackup = …` stopped
  // matching the slots its dependencies invalidate, so the derived
  // latched its initial `false` even after encryptionSupported flipped
  // true — and the backup buttons never appeared. Template gates
  // inline the expression (`encryptionSupported && !isNip46User`)
  // instead, which tracks the two plain variables directly and updates
  // reliably.

  // Re-check encryption support when NDK signer changes (reactive).
  // Note: this only fires when the $ndk STORE re-emits — authManager
  // attaches the signer by mutating the existing NDK instance, which
  // the store never re-emits, so this alone can latch a too-early
  // "false" for the whole session (e.g. checked before a NIP-07
  // extension injected window.nostr).
  $: {
    const signer = $ndk?.signer;
    if (browser) {
      checkEncryptionSupport();
    }
  }

  // …so also re-check every time the wallet panel opens. By the time a
  // user can open the wallet, the extension/signer is up, which makes
  // the Backup-to-Nostr buttons appear reliably for NIP-07 sessions.
  $: if (browser && $walletModalOpen) {
    checkEncryptionSupport();
  }

  // After the checks above: what those change isn't seen by blocks before them.
  $: if (!showPicker) lookedFor = '';
  $: if (showPicker && $userPublickey && encryptionSupported && lookedFor !== $userPublickey) {
    lookedFor = $userPublickey;
    foundSpark = null;
    foundNwc = false;
    void lookForBackups($userPublickey);
  }

  // Filter pending transactions to only show those for the active wallet
  $: filteredPendingTransactions = $pendingTransactions.filter(
    (tx) => !tx.walletId || tx.walletId === $activeWallet?.id
  );

  // Transaction history state
  let transactions: Transaction[] = [];
  let isLoadingHistory = false;
  let hasMoreTransactions = false;
  let oldestTransactionTimestamp: number | undefined = undefined; // Cursor for pagination
  const TRANSACTIONS_PER_PAGE = 30;

  // Transaction history detail drawers
  let copiedTxId: string | null = null;
  let expandedTxIds = new Set<string>();

  $: pendingTxsFromSDK = transactions.filter((tx) => tx.status === 'pending');
  $: completedTxs = transactions.filter((tx) => tx.status !== 'pending');

  function toggleTxDetails(id: string) {
    if (expandedTxIds.has(id)) {
      expandedTxIds.delete(id);
    } else {
      expandedTxIds.add(id);
    }
    expandedTxIds = expandedTxIds;
  }

  // Send/Receive view state — these flows render INLINE inside the
  // wallet modal's scroll area instead of as stacked sub-modals. The
  // existing `showSendModal` / `showReceiveModal` flags are retained as
  // the source of truth so all the existing reset/close call sites keep
  // working unchanged. `dashboardView` is a derived label for the
  // markup guards and the back-bar / button visibility logic.
  let showSendModal = false;
  let showReceiveModal = false;
  type SettingsView = 'settings' | 'backups' | 'address' | 'switch' | 'zaps';
  /** Any other screen, or null for activity. Kept while a wallet's removal is open. */
  let settingsView: SettingsView | null = null;
  /** Where the arrow of that screen leads. */
  let backTo: 'settings' | null = null;
  type DashboardView = 'home' | 'send' | 'receive' | 'remove-wallet' | SettingsView;
  /**
   * Send and Receive are for the wallet they were opened with. How a payment ended stays up.
   * Before `dashboardView`: what this closes isn't seen by blocks above it.
   */
  let openedWith: typeof $payer = null;
  $: sendBusy = isSending || isSendingOnchain || sendPending || !!sendSuccess;
  $: if ($payer && openedWith && $payer !== openedWith && (showSendModal || showReceiveModal) && !sendBusy) {
    closeOverlayView();
  }
  // The offer of an address is for one account and one wallet: it ends when either changes.
  // Before `dashboardView` too.
  $: endOffer(`${$userPublickey} ${$activeWallet?.id}`);
  function endOffer(_whose: string) {
    if (settingsView === 'zaps') backToActivity();
  }
  // Order matters: more specific overlays win over the dashboard.
  $: dashboardView = (
    showSendModal
      ? 'send'
      : showReceiveModal
        ? 'receive'
        : walletToDelete
          ? 'remove-wallet'
          : (settingsView ?? 'home')
  ) as DashboardView;
  $: hasOverlayView = dashboardView !== 'home';
  $: if (walletInfo && (dashboardView !== 'settings' || walletInfo.of !== $activeWallet?.id)) walletInfo = null;

  function openSendView() {
    // Closed while the extension was asked: its answer first.
    if ($extensionPayment?.state === 'waiting' && $payer === 'webln') return;
    openedWith = $payer;
    // What a check found out when the wallet opened is still news here.
    const outcome = onchainOutcome;
    resetSendModal();
    onchainOutcome = outcome;
    showReceiveModal = false;
    showSendModal = true;
  }

  function openReceiveView() {
    openedWith = $payer;
    resetReceiveModal();
    showSendModal = false;
    showReceiveModal = true;
  }

  // Closes whichever overlay view is currently active. Used by the
  // back-bar in send / receive / remove-wallet views.
  function closeOverlayView() {
    if (showSendModal) {
      showSendModal = false;
      resetSendModal();
      return;
    }
    if (showReceiveModal) {
      showReceiveModal = false;
      resetReceiveModal();
      return;
    }
    if (walletToDelete) {
      walletToDelete = null;
      deleteRelayBackups = false;
      return;
    }
    if (isDeletingBackup) return;
    settingsView = backTo;
    backTo = null;
  }

  function show(view: SettingsView) {
    backTo = settingsView === 'settings' ? 'settings' : null;
    settingsView = view;
  }

  /** Runs `done` once what it is on has been shown long enough to read. */
  function after(_: HTMLElement, done: () => void) {
    const timer = setTimeout(done, 5000);
    return { destroy: () => clearTimeout(timer) };
  }

  /** The wallet made while this was open, until it is backed up. It has no backup, whatever relays say. */
  let justCreated = '';
  /** It still has to be asked which address it gets. */
  let askForZaps = false;
  $: if (dashboardView === 'home' && activeBackup.is === 'saved') justCreated = '';

  function backToActivity() {
    // Each screen is left as its own arrow would leave it.
    while (showSendModal || showReceiveModal || walletToDelete) {
      closeOverlayView();
    }
    settingsView = null;
    backTo = null;
  }

  /** On from a wallet's first screen: its address next, once, then the wallet. */
  function afterFirstBackup() {
    if (askForZaps) openView('zaps');
    else backToActivity();
    askForZaps = false;
  }

  function openView(view: SettingsView) {
    if (isDeletingWallet || isSending || isSendingOnchain) return;
    backToActivity();
    settingsView = view;
  }

  // When the wallet modal is closed entirely, reset whatever overlay
  // is active so re-opening lands on the dashboard rather than stale
  // remove-wallet / send / receive content.
  $: if (!$walletModalOpen && hasOverlayView) backToActivity();
  let sendInput = ''; // Invoice or Lightning address
  let brantaVerifyTriggered = false;
  let rawQrText = ''; // Raw QR text for QR-based branta verification
  let onchainAddressBrantaSecret = '';
  let onchainAddressBrantaEncryptedDestination = '';
  let generatedInvoiceBrantaSecret = '';
  let generatedInvoiceBrantaEncryptedDestination = '';
  let nwcLud16BrantaSecret = '';
  let nwcLud16BrantaEncryptedDestination = '';
  let sparkLightningAddressBrantaSecret = '';
  let sparkLightningAddressBrantaEncryptedDestination = '';
  // Amount for Lightning-address / on-chain sends: a digits-only text
  // field, empty until typed (see $lib/wallet/satsInput for why it is no
  // longer a number input).
  let sendAmountInput = '';
  $: sendAmount = satsFromInput(sendAmountInput);
  let sendComment = ''; // Optional message for Lightning address sends

  // Spark Lightning-address fee preview: the recipient gets the amount
  // entered, the fee is paid on top. Debounced; each quote fetches an
  // invoice from the recipient's server, so it waits for typing to pause.
  let lnurlQuote: { recipientSats: number; feeSats: number; totalSats: number } | null = null;
  let lnurlQuoteError = '';
  let lnurlQuoteLoading = false;
  let lnurlQuoteTimer: ReturnType<typeof setTimeout> | null = null;
  let lnurlQuoteSeq = 0;
  $: scheduleLnurlQuote(
    $activeWallet?.kind === 4 && isLightningAddress && !isBtcAddress ? sendInput.trim() : '',
    sendAmount
  );
  function scheduleLnurlQuote(destination: string, amount: number) {
    if (lnurlQuoteTimer) clearTimeout(lnurlQuoteTimer);
    const seq = ++lnurlQuoteSeq;
    lnurlQuote = null;
    lnurlQuoteError = '';
    lnurlQuoteLoading = false;
    if (!destination || !amount || amount <= 0) return;
    lnurlQuoteTimer = setTimeout(async () => {
      lnurlQuoteLoading = true;
      try {
        const quote = await quoteLnurlPayment(destination, amount);
        if (seq === lnurlQuoteSeq) lnurlQuote = quote;
      } catch (e) {
        if (seq === lnurlQuoteSeq) lnurlQuoteError = e instanceof Error ? e.message : String(e);
      } finally {
        if (seq === lnurlQuoteSeq) lnurlQuoteLoading = false;
      }
    }, 600);
  }
  let receiveAmount = 0;
  let customReceiveAmount = '';
  let generatedInvoice = '';
  let invoiceCreatedAt: number = 0; // Unix timestamp when invoice was created
  let generatedPaymentHash = '';
  let invoicePollInterval: ReturnType<typeof setInterval> | null = null;
  let invoicePaid = false;
  let balanceBeforeInvoice: number | null = null; // For Spark balance-based detection
  let showLightningAddressQr: string | null = null; // Lightning address to show QR for
  let isSending = false;
  let isGeneratingInvoice = false;
  let sendError = '';
  let receiveError = '';
  let sendSuccess = '';
  /** The payment may still go through: no other try until this screen is opened again. */
  let sendPending = false;

  // On-chain Bitcoin state
  let receiveMode: 'lightning' | 'onchain' = 'lightning';
  let onchainAddress: string | null = null;
  let isGeneratingOnchainAddress = false;
  let unclaimedDeposits: UnclaimedDeposit[] = [];
  let isLoadingDeposits = false;
  let isClaimingDeposit = false;
  let claimingTxid: string | null = null;

  // Mempool fee estimates from mempool.space API
  interface MempoolFees {
    fastestFee: number; // sat/vB for next block
    halfHourFee: number; // sat/vB for ~30 min
    hourFee: number; // sat/vB for ~1 hour
    economyFee: number; // sat/vB for low priority
    minimumFee: number; // sat/vB minimum relay fee
  }
  let mempoolFees: MempoolFees | null = null;
  let isLoadingMempoolFees = false;

  async function fetchMempoolFees(): Promise<void> {
    if (isLoadingMempoolFees) return;
    isLoadingMempoolFees = true;
    try {
      const response = await fetch('https://mempool.space/api/v1/fees/recommended');
      if (response.ok) {
        mempoolFees = await response.json();
      }
    } catch (e) {
      console.warn('Failed to fetch mempool fees:', e);
    } finally {
      isLoadingMempoolFees = false;
    }
  }

  // On-chain send state
  const onchainQuotes = createOnchainQuotes(prepareOnchainSend);
  type PreparedOnchain = Awaited<ReturnType<typeof prepareOnchainSend>>['prepareResponse'];
  let onchainQuote: OnchainQuote<PreparedOnchain> | null = null;
  // Each prepared payment is sent once. A failed one may be tried again.
  const usedOnchain = new WeakSet<PreparedOnchain>();
  $: onchainTotalSats = onchainQuote
    ? onchainQuote.recipientSats + onchainQuote.feeQuote.fast.feeSats
    : 0;
  let selectedFeeSpeed: 'fast' | 'medium' | 'slow' = 'medium';
  let isPreparingOnchain = false;
  let isSendingOnchain = false;
  let showOnchainConfirmation = false; // Show address verification step before sending
  /** An earlier one nobody knows the outcome of. Until that's clear, no new one starts. */
  let onchainPending: Kept | null = null;
  let onchainOutcome: 'sent' | 'failed' | null = null;
  let sendingMaxBalance = false; // Track if user wants to send full balance (fee will be deducted)
  let stableBalanceConfirmation = false;
  let isUpdatingStableBalance = false;
  $: hasStableBalance = $stableBalance.balance > 0n;
  $: showStableBalanceAsPrimary = $stableBalance.active || hasStableBalance;
  /** Held in dollars, but not synced: neither that 0 nor the sats are the balance. */
  $: unsureDollars = $payer === 'spark' && showStableBalanceAsPrimary && !!$stableBalance.unsure;

  async function updateStableBalance(enabled: boolean) {
    isUpdatingStableBalance = true;
    try {
      await setStableBalanceEnabled(enabled);
      stableBalanceConfirmation = false;
      await refreshAll();
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : 'Unable to update USD balance';
    } finally {
      isUpdatingStableBalance = false;
    }
  }

  // QR scan state
  let showQrCamera = false;
  let qrVideoElement: HTMLVideoElement;
  let qrCameraStream: MediaStream | null = null;
  let qrAnimFrame: number | null = null;
  let jsQRModule: typeof import('jsqr').default | null = null;
  let qrScanError = '';

  // Check if send input is a Bitcoin address
  $: isBtcAddress = isBitcoinAddress(sendInput);

  // Preset amounts for receiving (matching jumble-spark)
  const RECEIVE_PRESETS = [1000, 5000, 10000, 20000, 50000, 100000];

  // Check if input is a Lightning address (contains @)
  $: isLightningAddress = sendInput.includes('@') && !sendInput.toLowerCase().startsWith('lnbc');

  // Check if input is a CLINK noffer1… offer string. Users can paste an
  // offer string (or scan a `lightning:noffer1…` QR, which the scanner
  // strips down to the bare token) directly into the Send field. We
  // decode it here so the amount UI and pay button can react; the actual
  // RPC + bolt11 payment happens in handleSend → handleSendNoffer.
  $: isNoffer = isNofferString(sendInput);
  $: nofferData = (() => {
    if (!isNoffer) return null;
    try {
      return decodeNoffer(sendInput);
    } catch {
      return null;
    }
  })();
  // Variable / Spontaneous offers need the user to enter an amount; Fixed
  // offers carry their price in the offer (TLV-4) so the amount is read-only.
  $: nofferNeedsAmount = nofferData ? offerNeedsAmount(nofferData) : false;
  /** An offer's invoice for another amount than the one shown or typed: paid only after a yes. */
  let offerToConfirm: OfferInvoice | null = null;
  $: forgetOffer(sendInput, sendAmountInput, showSendModal);
  function forgetOffer(_input: string, _amount: string, _open: boolean) {
    offerToConfirm = null;
  }

  // Breez API key (should be in environment variable)
  const BREEZ_API_KEY = import.meta.env.VITE_BREEZ_API_KEY || '';

  // Transaction metadata storage (for persisting descriptions across page reloads)
  const TX_METADATA_KEY = 'zapcooking_tx_metadata';

  interface TransactionMetadata {
    description?: string;
    recipient?: string; // Lightning address or npub
    pubkey?: string; // Nostr pubkey for zap sender/recipient
    comment?: string; // Zap comment
    txid?: string;
  }

  function getTransactionMetadata(txId: string): TransactionMetadata | null {
    if (typeof localStorage === 'undefined') return null;
    try {
      const stored = localStorage.getItem(TX_METADATA_KEY);
      if (stored) {
        const all = JSON.parse(stored) as Record<string, TransactionMetadata>;
        return all[txId] || null;
      }
    } catch (e) {
      console.error('[Wallet] Failed to load tx metadata:', e);
    }
    return null;
  }

  function saveTransactionMetadata(txId: string, metadata: TransactionMetadata): void {
    if (typeof localStorage === 'undefined') return;
    try {
      const stored = localStorage.getItem(TX_METADATA_KEY);
      const all: Record<string, TransactionMetadata> = stored ? JSON.parse(stored) : {};
      all[txId] = { ...all[txId], ...metadata };

      // Keep only last 100 entries to avoid unbounded growth
      const entries = Object.entries(all);
      if (entries.length > 100) {
        const trimmed = Object.fromEntries(entries.slice(-100));
        localStorage.setItem(TX_METADATA_KEY, JSON.stringify(trimmed));
      } else {
        localStorage.setItem(TX_METADATA_KEY, JSON.stringify(all));
      }
    } catch (e) {
      console.error('[Wallet] Failed to save tx metadata:', e);
    }
  }

  // Cache for profile lookups to avoid repeated fetches
  const profileCache = new Map<string, { name: string; fetchedAt: number }>();

  /**
   * Parse zap request from invoice description
   * Returns the relevant pubkey (recipient for outgoing, sender for incoming) and comment
   */
  /** Who a zap request is from or to. Only when it's signed: a description can name anyone. */
  function zapOf(request: { tags?: string[][] }, isIncoming: boolean) {
    const signed = signedWords(request);
    const pubkey = isIncoming ? signed?.by : request.tags?.find((t) => t[0] === 'p')?.[1];
    return signed && pubkey ? { pubkey, isZap: true, comment: signed.said || undefined, signed } : null;
  }

  function parseZapFromDescription(
    description: string,
    isIncoming: boolean
  ): { pubkey: string; isZap: boolean; comment?: string; signed?: SignedWords } | null {
    if (!description) return null;

    try {
      // Try to parse as JSON (zap request event)
      const parsed = JSON.parse(description);

      return zapOf(parsed, isIncoming);
    } catch {
      // Not JSON, might be a plain description with embedded JSON
      // Try to find JSON object in the string (more permissive regex for nested objects)
      const jsonMatch = description.match(/\{[^{}]*"kind"\s*:\s*9734[\s\S]*?\}/);
      if (jsonMatch) {
        try {
          const parsed = JSON.parse(jsonMatch[0]);
          return zapOf(parsed, isIncoming);
        } catch {
          // Ignore nested parse errors
        }
      }
    }

    return null;
  }

  /**
   * Look up profile display name for a pubkey
   */
  async function getProfileName(pubkey: string): Promise<string | null> {
    if (!pubkey) return null;

    // Check cache first (cache for 5 minutes)
    const cached = profileCache.get(pubkey);
    if (cached && Date.now() - cached.fetchedAt < 300000) {
      return cached.name;
    }

    try {
      await ndkReady;
      const ndkInstance = $ndk;

      const user = ndkInstance.getUser({ pubkey });
      await user.fetchProfile();

      const name = user.profile?.displayName || user.profile?.name || null;
      if (name) {
        profileCache.set(pubkey, { name, fetchedAt: Date.now() });
      }
      return name;
    } catch (e) {
      console.error('[Wallet] Failed to fetch profile for', pubkey.slice(0, 8), e);
      return null;
    }
  }

  /**
   * Format pubkey as truncated npub for display
   */
  function formatPubkeyShort(pubkey: string): string {
    try {
      const npub = nip19.npubEncode(pubkey);
      return npub.slice(0, 8) + '...' + npub.slice(-4);
    } catch {
      return pubkey.slice(0, 8) + '...';
    }
  }

  onMount(() => {
    if ($userPublickey === '') {
      goto('/login');
      return;
    }

    // Initialize currency preference
    displayCurrency.initialize();

    // Ensure pending transactions are loaded from localStorage
    ensurePendingTransactionsLoaded();

    // Fetch user's profile lud16
    fetchProfileLud16();

    // Check if signer extension supports encryption for backup features
    // Wait for NDK to be ready (signer may not be set immediately)
    ndkReady.then(() => {
      checkEncryptionSupport();
    });

    // Load backup status
    loadWrittenDown();

    // Load transaction history if wallet is already connected
    if ($walletConnected && $activeWallet) {
      loadTransactionHistory(true);
    }

    const handleStorageChange = (event: StorageEvent) => {
      if (
        event.key === 'zapcooking_tx_refresh' &&
        $walletConnected &&
        $activeWallet
      ) {
        setTimeout(async () => {
          await refreshBalance();
          loadTransactionHistory(true);
        }, 1000);
      }
    };

    window.addEventListener('storage', handleStorageChange);

    const unsubscribeSparkEvents = onSparkEvent(async (event) => {
      if (
        event.type === 'paymentSucceeded' ||
        event.type === 'paymentFailed' ||
        event.type === 'synced'
      ) {
        await refreshBalance();
        loadTransactionHistory(true);

        if (event.type === 'paymentSucceeded' && generatedInvoice && !invoicePaid) {
          const payment = event.payment;
          const isReceived =
            payment?.paymentType === 'receive' || payment?.paymentType === 'received';
          const paid = payment?.details?.invoice;
          // A zap can come in meanwhile.
          if (isReceived && (!paid || paid.toLowerCase() === generatedInvoice.toLowerCase())) {
            invoicePaid = true;
            stopInvoicePolling();
            successMessage = `Payment received: ${receiveAmount.toLocaleString()} sats!`;
            setTimeout(() => {
              showReceiveModal = false;
              resetReceiveModal();
            }, 2000);
          }
        }
      }
    });

    const fallbackPollInterval = setInterval(async () => {
      if ($walletConnected && $activeWallet?.kind === 4) {
        await refreshBalance();
      }
    }, 30000);

    let previousRecentCount = 0;
    const unsubscribeRecentPayments = recentSparkPayments.subscribe((recent) => {
      if (recent.length > previousRecentCount && $walletConnected && $activeWallet?.kind === 4) {
        loadTransactionHistory(true);
      }
      previousRecentCount = recent.length;
    });

    // panelScrollEl is bound to .wallet-scroll via bind:this in the
    // template; attach the listener once it's available.

    return () => {
      window.removeEventListener('storage', handleStorageChange);
      unsubscribeSparkEvents();
      unsubscribeRecentPayments();
      clearInterval(fallbackPollInterval);
      attachedScrollEl?.removeEventListener('scroll', handlePanelScroll);
    };
  });

  function handlePanelScroll() {
    if (!panelScrollEl) return;
    const { scrollTop, scrollHeight, clientHeight } = panelScrollEl;
    // The smaller header leaves more room to scroll in. With little to scroll that would end
    // the scrolling, bring the big header back, and so on.
    isPanelScrolled = isPanelScrolled
      ? scrollTop > 4
      : scrollTop > 20 && scrollHeight - clientHeight > 160;
  }

  // Attach/detach the scroll listener whenever .wallet-scroll mounts or
  // unmounts (e.g. when the user toggles between picker and dashboard).
  let attachedScrollEl: HTMLElement | null = null;
  $: if (panelScrollEl !== attachedScrollEl) {
    attachedScrollEl?.removeEventListener('scroll', handlePanelScroll);
    attachedScrollEl = panelScrollEl;
    if (attachedScrollEl) {
      attachedScrollEl.addEventListener('scroll', handlePanelScroll, { passive: true });
      handlePanelScroll();
    } else {
      isPanelScrolled = false;
    }
  }

  /**
   * Fetch the user's profile lud16 from Nostr (kind 0)
   */
  async function fetchProfileLud16() {
    const pubkey = $userPublickey;
    if (!pubkey) return;

    const read = ++profileReads;
    const current = () => read === profileReads && pubkey === $userPublickey;
    isLoadingProfileLud16 = true;
    try {
      await ndkReady;
      const ndkInstance = $ndk;

      const filter = {
        kinds: [0],
        authors: [pubkey],
        limit: 1
      };

      const events = await ndkInstance.fetchEvents(filter, { closeOnEose: true });

      if (events && events.size > 0) {
        // Get the most recent profile event
        let latestEvent: any = null;
        for (const event of events) {
          if (
            !latestEvent ||
            (event.created_at &&
              latestEvent.created_at &&
              event.created_at > latestEvent.created_at)
          ) {
            latestEvent = event;
          }
        }

        if (latestEvent && latestEvent.content && current()) {
          try {
            const profile = JSON.parse(latestEvent.content);
            profileLud16 = profile.lud16 || null;
          } catch (e) {
            console.error('[Wallet] Failed to parse profile:', e);
          }
        }
      }
      if (!profileLud16 && current()) {
        // Nothing to say before it is certain.
        const sure = await readZapProfile(ndkInstance, pubkey).catch(() => null);
        if (sure && current()) {
          profileLud16 = sure.address;
          noZapAddress = !sure.address && !sure.older;
        }
      }
    } catch (e) {
      console.error('[Wallet] Failed to fetch profile:', e);
    } finally {
      if (current()) isLoadingProfileLud16 = false;
    }
  }

  /** It is on their profile now. Relays may still show the old one for a while. */
  function zapAddressPublished(address: string, pubkey: string) {
    if (pubkey !== $userPublickey) return;
    askForZaps = false;
    profileReads += 1;
    isLoadingProfileLud16 = false;
    profileLud16 = address;
    noZapAddress = false;
  }

  // Load transaction history when wallet connects or changes
  $: if ($walletConnected && $activeWallet) {
    loadTransactionHistory(true);
  }

  // Load unclaimed deposits when Spark wallet connects
  $: if ($walletConnected && $activeWallet?.kind === 4 && $sparkWalletInitialized) {
    loadUnclaimedDeposits();
  }

  // Auto-refresh transaction history when a payment completes (signaled by transactionsNeedRefresh)
  $: if (
    $transactionsNeedRefresh > 0 &&
    $walletConnected &&
    $activeWallet
  ) {
    // Small delay to allow the payment to be indexed
    setTimeout(async () => {
      await refreshBalance(); // AWAIT this first
      loadTransactionHistory(true); // THEN load transactions
    }, 1000);
  }

  // Refresh both balance and transaction history in one call. Wired to
  // the unified refresh button in the dashboard header.
  async function refreshAll() {
    if (!$walletConnected || !$activeWallet) return;
    try {
      // User-triggered: fail fast on a dead NWC wallet (single attempt)
      // instead of holding the spinner through the retry backoff.
      await refreshBalance(false, { fastFailNwc: true });
      await loadTransactionHistory(true);
    } catch (error) {
      console.error('[Wallet] Refresh error:', error);
    }
  }

  /** The wallet whose history is loading, and which load it is: a switch starts another. */
  let historyOf: number | undefined;
  let historyLoad = 0;

  async function loadTransactionHistory(reset = false) {
    const of = $activeWallet?.id;
    if (isLoadingHistory && historyOf === of) return;
    historyOf = of;
    const load = ++historyLoad;
    isLoadingHistory = true;
    try {
      // Build existing IDs set for deduplication
      const existingIds = reset ? new Set<string>() : new Set(transactions.map((tx) => tx.id));

      // For pagination: use toTimestamp (oldest - 1) to fetch older payments
      // For reset: no toTimestamp to get newest payments
      const toTimestamp = reset
        ? undefined
        : oldestTransactionTimestamp
          ? oldestTransactionTimestamp - 1
          : undefined;

      // For NWC, we still use offset-based pagination
      const offset = reset ? 0 : transactions.length;

      const result = await getPaymentHistory({
        limit: TRANSACTIONS_PER_PAGE,
        offset,
        toTimestamp,
        existingIds
      });
      if (load !== historyLoad || $activeWallet?.id !== of) return;

      if (reset) {
        transactions = result.transactions;
        oldestTransactionTimestamp = undefined; // Reset cursor
      } else {
        // Append new transactions, filtering duplicates
        const newTxs = result.transactions.filter((tx) => !existingIds.has(tx.id));
        transactions = [...transactions, ...newTxs];
      }

      hasMoreTransactions = result.hasMore;

      // Update oldest timestamp cursor for next pagination
      if (result.oldestTimestamp !== undefined) {
        oldestTransactionTimestamp = result.oldestTimestamp;
      } else if (transactions.length > 0) {
        // Fallback: calculate from transactions
        oldestTransactionTimestamp = Math.min(...transactions.map((tx) => tx.timestamp));
      }

      // Deduplicate transactions by ID (safety net)
      const seenIds = new Set<string>();
      transactions = transactions.filter((tx) => {
        if (seenIds.has(tx.id)) return false;
        seenIds.add(tx.id);
        return true;
      });

      // Remove pending transactions that now appear in real history
      const pending = $pendingTransactions;
      const now = Math.floor(Date.now() / 1000);

      // Match window for migrating pending tx metadata onto the SDK
      // history row. Has to be wide enough that an SDK timestamp that
      // drifts a bit from when we sent still matches. Orphan cleanup
      // uses the same window so a completed pending tx that never gets
      // an SDK counterpart eventually drops out instead of lingering
      // forever. Kept in sync with PENDING_TX_TTL_SECS in walletManager.
      const PENDING_MIGRATION_WINDOW_SECS = 30 * 60;

      // Rows tied to an SDK payment match by its id (whatever their status,
      // so a Lightning-address send that settled after returning doesn't
      // stay at "Sending…"); untied completed rows match by amount.
      const { migrate, remove } = reconcilePendingWithHistory(
        pending,
        transactions,
        now,
        PENDING_MIGRATION_WINDOW_SECS
      );
      for (const { pending: pendingTx, realIndex } of migrate) {
        const matchingReal = transactions[realIndex];
        // Transfer description, pubkey, and comment from pending to real transaction
        transactions[realIndex] = {
          ...matchingReal,
          description: pendingTx.description || matchingReal.description,
          pubkey: pendingTx.pubkey || matchingReal.pubkey,
          comment: pendingTx.comment || matchingReal.comment
        };
        // Save metadata for persistence (keyed by real transaction ID)
        saveTransactionMetadata(matchingReal.id, {
          description: pendingTx.description,
          pubkey: pendingTx.pubkey,
          comment: pendingTx.comment
        });
      }
      for (const id of remove) removePendingTransaction(id);

      // Apply any saved metadata to transactions (description, pubkey, comment)
      transactions = transactions.map((tx) => {
        const savedMeta = getTransactionMetadata(tx.id);
        if (savedMeta) {
          return {
            ...tx,
            description:
              savedMeta.description &&
              (!tx.description || tx.description === 'Sent' || tx.description === 'Received')
                ? savedMeta.description
                : tx.description,
            pubkey: savedMeta.pubkey || tx.pubkey,
            comment: savedMeta.comment || tx.comment
          };
        }
        return tx;
      });

      // Enrich transactions with zap info (async, updates UI as profiles load)
      enrichTransactionsWithZapInfo();
    } catch (e) {
      console.error('Failed to load transaction history:', e);
    } finally {
      if (load === historyLoad) isLoadingHistory = false;
    }
  }

  /**
   * Enrich transactions with zap sender/recipient names
   * Runs asynchronously to not block UI
   */
  async function enrichTransactionsWithZapInfo() {
    for (let i = 0; i < transactions.length; i++) {
      const tx = transactions[i];

      // Skip if already has a good description (not generic) and no comment needed
      const needsEnrichment =
        !tx.description ||
        tx.description === 'Sent' ||
        tx.description === 'Received' ||
        tx.description.startsWith('lnbc');

      // Check if transaction description contains zap info
      const zapInfo = parseZapFromDescription(tx.description || '', tx.type === 'incoming');

      if (zapInfo?.isZap && zapInfo.pubkey) {
        // Try to get profile name
        const profileName = await getProfileName(zapInfo.pubkey);
        if (transactions[i]?.id !== tx.id) return; // another list by now
        const displayName = profileName || formatPubkeyShort(zapInfo.pubkey);

        // Update transaction with zap description and comment
        const zapDescription =
          tx.type === 'incoming' ? `⚡ Zap from ${displayName}` : `⚡ Zap to ${displayName}`;

        // Update the transaction in place (always update to capture comment and pubkey)
        transactions[i] = {
          ...tx,
          description: needsEnrichment ? zapDescription : tx.description,
          comment: zapInfo.comment,
          pubkey: zapInfo.pubkey,
          signed: zapInfo.signed
        };
        // Trigger Svelte reactivity
        transactions = transactions;

        // Save to metadata for persistence (always save pubkey and comment)
        saveTransactionMetadata(tx.id, {
          description: needsEnrichment ? zapDescription : tx.description,
          pubkey: zapInfo.pubkey,
          comment: zapInfo.comment
        });
      }
    }
  }

  function formatBalance(balance: number | null): string {
    if (balance === null) return '---';
    return balance.toLocaleString();
  }

  function formatAmount(amount: number): string {
    if (amount >= 1000) {
      return (amount / 1000).toLocaleString() + 'k';
    }
    return amount.toLocaleString();
  }

  let walletHeader: WalletHeader | undefined;

  // Copy text to clipboard
  async function copyToClipboard(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (e) {
      console.error('Failed to copy:', e);
      return false;
    }
  }

  async function copyTxId(id: string) {
    const ok = await copyToClipboard(id);
    if (ok) {
      copiedTxId = id;
      setTimeout(() => { copiedTxId = null; }, 1500);
    }
  }

  // Reset send modal state
  function resetSendModal() {
    sendInput = '';
    sendAmountInput = '';
    sendComment = '';
    sendError = '';
    sendSuccess = '';
    sendPending = false;
    onchainOutcome = null;
    isSending = false;
    qrScanError = '';
    stopQrCamera();
    // Reset on-chain state
    resetOnchainSendState();
  }

  async function startQrCamera() {
    qrScanError = '';
    showQrCamera = true;
    await tick();
    try {
      if (!jsQRModule) jsQRModule = (await import('jsqr')).default;
      qrCameraStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' }
      });
      qrVideoElement.srcObject = qrCameraStream;
      await qrVideoElement.play();
      scanQrFrame();
    } catch {
      stopQrCamera();
      qrScanError = 'Camera access denied.';
    }
  }

  let qrCanvas: HTMLCanvasElement | null = null;
  let qrCtx: CanvasRenderingContext2D | null = null;

  function scanQrFrame() {
    if (!showQrCamera || !qrVideoElement || !jsQRModule) return;
    if (isPreparingOnchain || isSendingOnchain) {
      stopQrCamera();
      return;
    }
    if (qrVideoElement.readyState === qrVideoElement.HAVE_ENOUGH_DATA) {
      const w = qrVideoElement.videoWidth;
      const h = qrVideoElement.videoHeight;
      if (!qrCanvas) {
        qrCanvas = document.createElement('canvas');
        qrCtx = qrCanvas.getContext('2d')!;
      }
      if (qrCanvas.width !== w) qrCanvas.width = w;
      if (qrCanvas.height !== h) qrCanvas.height = h;
      qrCtx!.drawImage(qrVideoElement, 0, 0);
      const imageData = qrCtx!.getImageData(0, 0, w, h);
      const result = jsQRModule(imageData.data, imageData.width, imageData.height);
      if (result) {
        const raw = result.data.trim();
        let decoded = raw;
        let shouldAutoVerify = false;

        if (decoded.toLowerCase().startsWith('lightning:')) {
          decoded = decoded.slice('lightning:'.length);
          shouldAutoVerify = true;
        } else if (decoded.toLowerCase().startsWith('bitcoin:')) {
          const withoutPrefix = decoded.slice('bitcoin:'.length);
          const params = new URLSearchParams(
            withoutPrefix.includes('?') ? withoutPrefix.split('?')[1] : ''
          );
          if (params.has('branta_id') && params.has('branta_secret')) {
            shouldAutoVerify = true;
          }
          decoded = withoutPrefix.split('?')[0];
        }

        sendInput = decoded;
        rawQrText = shouldAutoVerify ? raw : '';
        sendingMaxBalance = false;
        brantaVerifyTriggered = shouldAutoVerify;
        dropOnchainQuote();
        stopQrCamera();
        return;
      }
    }
    qrAnimFrame = requestAnimationFrame(scanQrFrame);
  }

  function stopQrCamera() {
    showQrCamera = false;
    if (qrAnimFrame) {
      cancelAnimationFrame(qrAnimFrame);
      qrAnimFrame = null;
    }
    if (qrCameraStream) {
      qrCameraStream.getTracks().forEach((t) => t.stop());
      qrCameraStream = null;
    }
    qrCanvas = null;
    qrCtx = null;
  }

  /** What a fee is asked for now. A prepared payment is only sent for the same. */
  const onchainAsk = (): OnchainAsk => ({
    address: sendInput.trim(),
    amountSats: satsFromInput(sendAmountInput),
    sendAll: sendingMaxBalance,
    walletId: $activeWallet?.id ?? null
  });

  /** Drop the prepared payment, and any fee still on its way. */
  function dropOnchainQuote() {
    onchainQuotes.forget();
    onchainQuote = null;
    isPreparingOnchain = false;
    showOnchainConfirmation = false;
  }
  // It belongs to the wallet it was prepared with.
  let onchainWalletId = $activeWallet?.id;
  $: dropOnchainQuoteOnSwitch($activeWallet?.id);
  function dropOnchainQuoteOnSwitch(walletId: number | undefined) {
    if (walletId === onchainWalletId) return;
    onchainWalletId = walletId;
    dropOnchainQuote();
  }

  // Reset on-chain send state (defined above resetSendModal call)
  function resetOnchainSendState() {
    dropOnchainQuote();
    selectedFeeSpeed = 'medium';
    isSendingOnchain = false;
    sendingMaxBalance = false;
  }

  // Format Bitcoin address into segments for easier verification
  function formatAddressSegments(address: string): string[] {
    const segmentSize = 4;
    const segments: string[] = [];
    for (let i = 0; i < address.length; i += segmentSize) {
      segments.push(address.slice(i, i + segmentSize));
    }
    return segments;
  }

  // Register a payment address/invoice with Branta Guardrail
  async function registerWithBranta(
    paymentString: string,
    description?: string,
    destinationType?: string
  ): Promise<{ secret?: string; encryptedDestination?: string; verifyUrl?: string }> {
    try {
      const res = await fetch('/api/branta/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentString,
          description,
          ttl: 86400, // 24 hours
          destinationType
        })
      });
      if (!res.ok) {
        console.warn('[Branta] Registration returned non-OK status:', res.status);
        return {};
      }
      const data = await res.json().catch(() => ({}));
      if (data?.success !== true) {
        console.warn('[Branta] Registration unsuccessful:', data?.error);
        return {};
      }
      return {
        secret: data.secret,
        encryptedDestination: data.encryptedDestination,
        verifyUrl: data.verifyUrl
      };
    } catch (e) {
      // Silent fail - Branta registration is optional
      console.warn('[Branta] Registration failed:', e);
    }
    return {};
  }

  // Reset receive modal state
  function resetReceiveModal() {
    stopInvoicePolling();
    receiveAmount = 0;
    customReceiveAmount = '';
    generatedInvoice = '';
    generatedPaymentHash = '';
    invoicePaid = false;
    generatedInvoiceBrantaSecret = '';
    generatedInvoiceBrantaEncryptedDestination = '';
    onchainAddressBrantaSecret = '';
    onchainAddressBrantaEncryptedDestination = '';
    receiveError = '';
    isGeneratingInvoice = false;
    balanceBeforeInvoice = null;
    invoiceCreatedAt = 0;
    // Reset on-chain state
    receiveMode = 'lightning';
    onchainAddress = null;
  }

  // Generate on-chain Bitcoin address for receiving
  async function handleGenerateOnchainAddress() {
    if ($activeWallet?.kind !== 4) return;

    isGeneratingOnchainAddress = true;
    receiveError = '';

    try {
      const result = await receiveOnchain();
      // Register with Branta (ZK for on-chain addresses)
      const brantaResult = await registerWithBranta(
        result.address,
        'zap.cooking Bitcoin deposit address',
        'bitcoin_address'
      );
      onchainAddressBrantaSecret = brantaResult.secret ?? '';
      onchainAddressBrantaEncryptedDestination = brantaResult.encryptedDestination ?? '';
      onchainAddress = result.address;
      // Also load any pending deposits
      await loadUnclaimedDeposits();
    } catch (e) {
      receiveError = e instanceof Error ? e.message : 'Failed to generate Bitcoin address';
    } finally {
      isGeneratingOnchainAddress = false;
    }
  }

  // Load unclaimed on-chain deposits
  async function loadUnclaimedDeposits() {
    if ($activeWallet?.kind !== 4) return;

    isLoadingDeposits = true;
    try {
      unclaimedDeposits = await listUnclaimedDeposits();
    } catch (e) {
      console.error('Failed to load unclaimed deposits:', e);
    } finally {
      isLoadingDeposits = false;
    }
  }

  // Claim an on-chain deposit (uses network-recommended fee by default)
  async function handleClaimDeposit(txid: string, vout: number, maxFeeSats?: number) {
    isClaimingDeposit = true;
    claimingTxid = txid;

    try {
      // If no max fee specified, use network-recommended fee with 2 sat/vbyte leeway
      if (maxFeeSats !== undefined) {
        await claimDeposit(txid, vout, maxFeeSats);
      } else {
        await claimDepositWithNetworkFee(txid, vout, 2);
      }
      successMessage = 'Deposit claimed successfully!';
      // Refresh deposits list
      await loadUnclaimedDeposits();
      await refreshBalance();
    } catch (e) {
      errorMessage = e instanceof Error ? e.message : 'Failed to claim deposit';
    } finally {
      isClaimingDeposit = false;
      claimingTxid = null;
    }
  }

  // Refund modal state
  let showRefundModal = false;
  let refundDeposit_: UnclaimedDeposit | null = null;
  let refundAddress = '';
  let refundFeeRate = 10; // Default 10 sat/vbyte
  let isRefunding = false;

  function openRefundModal(deposit: UnclaimedDeposit) {
    refundDeposit_ = deposit;
    refundAddress = '';
    // Use medium fee from mempool if available, otherwise default to 10
    refundFeeRate = mempoolFees?.halfHourFee || 10;
    showRefundModal = true;
    // Fetch latest fees
    fetchMempoolFees();
  }

  async function handleRefundDeposit() {
    if (!refundDeposit_) return;
    if (!refundAddress.trim()) {
      errorMessage = 'Please enter a Bitcoin address for the refund';
      return;
    }
    if (!isBitcoinAddress(refundAddress.trim())) {
      errorMessage = 'Invalid Bitcoin address';
      return;
    }

    isRefunding = true;
    try {
      await refundDeposit(
        refundDeposit_.txid,
        refundDeposit_.vout,
        refundAddress.trim(),
        refundFeeRate
      );
      successMessage = 'Deposit refunded successfully!';
      showRefundModal = false;
      refundDeposit_ = null;
      // Refresh deposits list
      await loadUnclaimedDeposits();
    } catch (e) {
      errorMessage = e instanceof Error ? e.message : 'Failed to refund deposit';
    } finally {
      isRefunding = false;
    }
  }

  // Prepare on-chain send (get fee quotes)
  async function handlePrepareOnchainSend() {
    // Not while one is being sent, or was just sent: the window is about to reset.
    if (isSendingOnchain || onchainPending || sendSuccess) return;
    if (!sendInput.trim() || sendAmount <= 0) {
      sendError = 'Please enter a Bitcoin address and amount';
      return;
    }

    stopQrCamera();
    dropOnchainQuote();
    isPreparingOnchain = true;
    sendError = '';

    const answer = await onchainQuotes.get(onchainAsk(), onchainAsk);
    if (!answer) return;
    isPreparingOnchain = false;
    if (answer.kind === 'quote') onchainQuote = answer.quote;
    if (answer.kind === 'error') sendError = answer.message;
  }

  /** The history row of an on-chain send. */
  const onchainRowId = (record: Unsettled) => `pending-onchain-${record.startedAt}`;

  const unsettledRows = (walletId?: number) =>
    $pendingTransactions.filter((tx) => tx.unsettled && tx.walletId === walletId);

  /** Keeps its row in the history for as long as nobody knows what happened to it. */
  function keepOnchainRow(record: Kept, walletId: number, description: string) {
    if (isDamaged(record)) return;
    const id = onchainRowId(record);
    const row = $pendingTransactions.find((tx) => tx.id === id);
    if (row?.walletId === walletId) {
      updatePendingTransaction(id, { description, unsettled: true });
      return;
    }
    // It was removed at logout, or the wallet was removed and added again.
    if (row) removePendingTransaction(id);
    addPendingTransaction({
      id,
      type: 'outgoing',
      amount: record.recipientSats,
      description,
      timestamp: Math.floor(record.startedAt / 1000),
      walletId,
      sdkPaymentId: record.key ?? undefined,
      unsettled: true
    });
  }

  function onchainSent(record: Unsettled, payment: WalletPayment) {
    const txid = payment.details?.txId || undefined;
    updatePendingTransaction(onchainRowId(record), {
      status: 'completed',
      description: 'On-chain payment',
      sdkPaymentId: payment.id,
      unsettled: false,
      txid
    });
    if (txid) saveTransactionMetadata(payment.id, { txid });
  }

  // Also after a reload, a wallet switch, or a change in another tab.
  let onchainLook = 0;
  let onchainLookedAt: number | undefined;
  let onchainCheckedAt: number | undefined;
  async function lookForOnchainPending() {
    const mine = ++onchainLook;
    // For the same wallet it stays up meanwhile, so nothing it is doing stops.
    if ($activeWallet?.id !== onchainLookedAt) onchainPending = onchainOutcome = null;
    onchainLookedAt = $activeWallet?.id;
    if ($activeWallet?.kind !== 4 || !$sparkWalletInitialized) return;
    const walletId = $activeWallet.id;
    const wallet = await onchainWallet().catch(() => null);
    if (mine !== onchainLook || !wallet) return;
    const record = onchainSends.read(wallet.identity);
    // Settled in another tab: its row goes the usual way. A damaged record can't
    // say which row is its own, so they stay.
    if (!record || !isDamaged(record))
      for (const tx of unsettledRows(walletId))
        if (!record || tx.id !== onchainRowId(record))
          updatePendingTransaction(tx.id, { unsettled: false });
    if (record && !isSendingOnchain) keepOnchainRow(record, walletId, ONCHAIN_PENDING_TITLE);
    onchainPending = record;

    // Once each time the wallet opens. In the Send window, OnchainPending does it.
    if (!record || onchainCheckedAt === walletId) return;
    onchainCheckedAt = walletId;
    if (showSendModal) return;
    const result = await onchainSends.check(wallet);
    if ($activeWallet?.id !== walletId || !onchainPending || result.kind === 'error') return;
    if (result.kind === 'pending') onchainPending = result.record;
    else await onchainSettled(record, result);
  }
  $: lookOnChange($activeWallet?.id, $sparkWalletInitialized, showSendModal);
  function lookOnChange(..._: unknown[]) {
    if (browser) void lookForOnchainPending();
  }
  onMount(() => {
    const changed = ({ key }: StorageEvent) => {
      if (key?.startsWith(UNSETTLED_PREFIX)) void lookForOnchainPending();
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  });

  const handleOnchainSettled = ({ detail }: OnchainPending['$$events_def']['settled']) =>
    onchainSettled(detail.record, detail.result);
  async function onchainSettled(
    record: Kept,
    result: Exclude<OnchainResult, { kind: 'pending' | 'error' }>
  ) {
    onchainPending = null;
    if (isDamaged(record))
      for (const tx of unsettledRows($activeWallet?.id)) removePendingTransaction(tx.id);
    else if (result.kind === 'sent') onchainSent(record, result.payment);
    else removePendingTransaction(onchainRowId(record));
    onchainOutcome = result.kind === 'none' ? null : result.kind;
    await refreshBalance();
    loadTransactionHistory(true);
  }

  // Send on-chain payment
  async function handleSendOnchain() {
    if (isSendingOnchain) return;
    const prepared = preparedFor(onchainQuote, onchainAsk());
    if (!prepared || !onchainQuote) {
      dropOnchainQuote();
      sendError = 'Please prepare the payment first';
      return;
    }
    if (usedOnchain.has(prepared)) return;
    usedOnchain.add(prepared);

    isSendingOnchain = true;
    sendError = '';
    onchainOutcome = null;
    const walletId = $activeWallet!.id;
    const quote = {
      address: onchainQuote.ask.address,
      recipientSats: onchainQuote.recipientSats,
      feeSats: onchainQuote.feeQuote.fast.feeSats,
      prepareResponse: prepared
    };
    let saved: Unsettled | null = null;

    try {
      const wallet = await onchainWallet();
      const result = await onchainSends.send(wallet, quote, (record) => {
        saved = record;
        keepOnchainRow(record, walletId, 'Sending on-chain payment...');
      });
      if (result.kind === 'pending') {
        // It may still have gone through. OnchainPending takes it from here.
        dropOnchainQuote();
        if ($activeWallet?.id === walletId) {
          onchainLook++;
          onchainPending = result.record;
          keepOnchainRow(result.record, walletId, ONCHAIN_PENDING_TITLE);
        }
        return;
      }
      if (result.kind === 'sent' && saved) {
        dropOnchainQuote();
        onchainSent(saved, result.payment);
        void lookForOnchainPending();
        sendSuccess = 'On-chain payment sent!';
        await refreshBalance();
        loadTransactionHistory(true);
        setTimeout(() => {
          showSendModal = false;
          resetSendModal();
        }, 1500);
        return;
      }
      usedOnchain.delete(prepared);
      if (saved) removePendingTransaction(onchainRowId(saved));
      void lookForOnchainPending();
      if (result.kind === 'failed') {
        dropOnchainQuote();
        onchainOutcome = 'failed';
      } else sendError = result.kind === 'error' ? result.message : 'Failed to send on-chain payment';
    } catch (e) {
      usedOnchain.delete(prepared);
      sendError = e instanceof Error ? e.message : 'Failed to send on-chain payment';
    } finally {
      isSendingOnchain = false;
    }
  }

  function trackSend() {
    if ($payer !== 'webln') return null;
    const amount = sendAmount > 0 ? `${sendAmount.toLocaleString()} sats` : 'a payment';
    return trackExtensionPayment(isLightningAddress ? `${amount} to ${sendInput.trim()}` : amount);
  }

  // Handle sending payment
  async function handleSend() {
    if (!sendInput.trim()) {
      sendError = 'Please enter an invoice or Lightning address';
      return;
    }

    // CLINK noffer offer string: run the kind-21001 RPC to fetch a bolt11,
    // then pay that. Handled in a dedicated path because it requires a
    // round-trip to the offer's relay before there's anything to pay.
    if (isNoffer) {
      await handleSendNoffer();
      return;
    }

    // For Lightning addresses, require amount
    if (isLightningAddress && sendAmount <= 0) {
      sendError = 'Please enter an amount for Lightning address';
      return;
    }

    isSending = true;
    sendError = '';
    sendSuccess = '';
    const settled = trackSend();
    let unclear = false;

    try {
      // For Lightning addresses, we need to pass the amount
      // For invoices, amount is encoded in the invoice
      const invoice = sendInput.trim();

      // Note: Pending transactions are managed by walletManager.sendPayment
      const result = await sendPayment(invoice, {
        amount: isLightningAddress ? sendAmount : undefined,
        description: isLightningAddress ? `Payment to ${sendInput}` : undefined,
        comment: isLightningAddress && sendComment ? sendComment : undefined
      });

      if (result.success) {
        sendSuccess = 'Payment sent successfully!';
        await refreshBalance();
        loadTransactionHistory(true);
        // Close modal after short delay
        setTimeout(() => {
          showSendModal = false;
          resetSendModal();
        }, 1500);
      } else if (result.status === 'pending') {
        unclear = sendPending = true;
      } else {
        sendError = result.error || 'Payment failed';
      }
    } catch (e) {
      sendError = e instanceof Error ? e.message : 'Payment failed';
    } finally {
      settled?.(unclear);
      isSending = false;
    }
  }

  // The question has its own buttons: "Pay Offer" never turns into the yes.
  function payAskedOffer() {
    if (offerToConfirm && !isSending) handleSendNoffer(offerToConfirm);
  }

  // It can open below the fold or behind the pinned button.
  function showQuestion(node: HTMLElement) {
    node.scrollIntoView?.({ block: 'center' });
  }

  // Pay a CLINK noffer1… offer string pasted (or QR-scanned) into the
  // Send field. Decodes the offer, runs the kind-21001 RPC against the
  // offer's relay to obtain a bolt11, then pays it via the active wallet.
  // `agreed` is the invoice the member said yes to, when they were asked.
  async function handleSendNoffer(agreed: OfferInvoice | null = null) {
    let data: NofferData;
    try {
      data = decodeNoffer(sendInput);
    } catch (e) {
      sendError = e instanceof Error ? e.message : "Couldn't read this offer";
      return;
    }

    if (offerNeedsAmount(data) && sendAmount <= 0) {
      sendError = 'Please enter an amount for this offer';
      return;
    }

    isSending = true;
    sendError = '';
    sendSuccess = '';
    const settled = trackSend();
    let unclear = false;
    offerToConfirm = null;

    try {
      // Checks the invoice's amount before the wallet sees it. When the service
      // sets the price and it isn't the one shown, it asks first.
      let result: PaymentResult;
      if (agreed) {
        result = await payOfferInvoice(data, agreed);
      } else {
        const forInput = sendInput;
        const step = await payOffer(data, sendAmount);
        if (step.kind === 'ask') {
          if (showSendModal && sendInput === forInput) offerToConfirm = step.invoice;
          return;
        }
        result = step.result;
      }

      if (result.success) {
        sendSuccess = 'Payment sent successfully!';
        await refreshBalance();
        loadTransactionHistory(true);
        setTimeout(() => {
          showSendModal = false;
          resetSendModal();
        }, 1500);
      } else if (result.status === 'pending') {
        unclear = sendPending = true;
      } else {
        sendError = result.error || 'Payment failed';
      }
    } catch (e) {
      // Map the most common CLINK failures to friendly copy; fall back to
      // the raw message otherwise.
      if (e instanceof NofferError) {
        switch (e.code) {
          case 1:
            sendError = 'This offer is no longer valid.';
            break;
          case 2:
            sendError = "The service couldn't complete the request. Try again in a moment.";
            break;
          case 3:
            sendError = e.latest
              ? 'This offer has a newer version. Ask the recipient for an updated offer.'
              : 'This offer has been retired by the recipient.';
            break;
          case 4:
            sendError = "The service doesn't support this kind of payment request.";
            break;
          case 5:
            sendError = e.range
              ? `Pick an amount between ${e.range.min.toLocaleString()} and ${e.range.max.toLocaleString()} sats.`
              : "The amount is outside the offer's allowed range.";
            break;
          default:
            sendError = e.message;
        }
      } else {
        const msg = (e instanceof Error ? e.message : String(e)).toLowerCase();
        if (msg.includes('timed out') || msg.includes('timeout')) {
          sendError = "The service didn't respond in time. Check your connection and try again.";
        } else if (msg.includes('sign in')) {
          sendError = 'Sign in to pay an offer.';
        } else {
          sendError = e instanceof Error ? e.message : 'Payment failed';
        }
      }
    } finally {
      settled?.(unclear);
      isSending = false;
    }
  }

  // Handle generating invoice for receiving
  async function handleGenerateInvoice(amount?: number) {
    const amountToUse = amount || parseInt(customReceiveAmount) || 0;

    if (amountToUse <= 0) {
      receiveError = 'Please enter a valid amount';
      return;
    }

    isGeneratingInvoice = true;
    receiveError = '';
    generatedInvoice = '';
    generatedPaymentHash = '';
    invoicePaid = false;
    receiveAmount = amountToUse;

    balanceBeforeInvoice = $walletBalance;
    invoiceCreatedAt = Math.floor(Date.now() / 1000);

    try {
      const result = await createInvoice(amountToUse, 'Payment via zap.cooking');
      if (!result || !result.invoice) {
        throw new Error('Failed to generate invoice - no invoice returned');
      }
      generatedPaymentHash = result.paymentHash || '';
      // Register with Branta (bolt11 type for Lightning invoices)
      const brantaInvoiceResult = await registerWithBranta(
        result.invoice,
        `zap.cooking invoice for ${amountToUse} sats`,
        'bolt11'
      );
      generatedInvoiceBrantaSecret = brantaInvoiceResult.secret ?? '';
      generatedInvoiceBrantaEncryptedDestination = brantaInvoiceResult.encryptedDestination ?? '';
      generatedInvoice = result.invoice;

      if (openedWith === 'webln') {
        void watchWeblnInvoice(result.invoice);
        return;
      }
      setTimeout(() => {
        if (generatedInvoice && !invoicePaid) startInvoicePolling();
      }, 2000);
    } catch (e) {
      receiveError = e instanceof Error ? e.message : 'Failed to generate invoice';
    } finally {
      isGeneratingInvoice = false;
    }
  }

  /** The balance is being watched for this invoice. */
  let watchingInvoice = false;
  /** What was in it before the invoice is paid. Null when it can't be told that way. */
  let balanceBefore: number | null = null;
  let checkingPayment = false;
  let paymentCheck = '';
  /** Sidecar and Coaster lock after five idle minutes at the earliest, and reading the balance
      then opens their PIN card. Making the invoice was a sign of life, so stop before that. */
  const WATCH_MS = 4 * 60_000;
  const invoiceWaits = (invoice: string) => !closed && showReceiveModal && generatedInvoice === invoice;
  /** A browser wallet doesn't say when an invoice is paid: its balance goes up by exactly that much. */
  async function watchWeblnInvoice(invoice: string) {
    const waiting = () => invoiceWaits(invoice);
    const until = Date.now() + WATCH_MS;
    let last = Date.now();
    paymentCheck = '';
    balanceBefore = null;
    const first = await readWeblnBalance('watch');
    if (!waiting()) return;
    balanceBefore = first;
    watchingInvoice = first !== null;
    while (watchingInvoice && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 4000));
      if (!waiting() || invoicePaid) return;
      // The computer was asleep: they lock then, too.
      if (Date.now() - last > 90_000) break;
      last = Date.now();
      if (document.hidden) continue;
      const now = await readWeblnBalance('watch');
      if (!waiting() || invoicePaid) return;
      if (now === null) break;
      if (wentUp(invoice, now)) return;
    }
    watchingInvoice = false;
  }

  function wentUp(invoice: string, now: number): boolean {
    const paid = balanceBefore !== null && now - balanceBefore === receiveAmount;
    balanceBefore = now;
    if (!paid) return false;
    invoicePaid = true;
    successMessage = `Payment received: ${receiveAmount.toLocaleString()} sats!`;
    setTimeout(() => {
      if (!invoiceWaits(invoice)) return;
      showReceiveModal = false;
      resetReceiveModal();
    }, 2000);
    return true;
  }

  /** Pressed, so the extension may ask for the PIN. */
  async function checkWeblnPayment(invoice: string) {
    checkingPayment = true;
    paymentCheck = '';
    const now = await readWeblnBalance('press');
    checkingPayment = false;
    if (!invoiceWaits(invoice) || invoicePaid) return;
    if (now === null) paymentCheck = `${$weblnWalletName || 'Your wallet'} didn't share its balance.`;
    else if (!wentUp(invoice, now)) paymentCheck = 'Not paid yet.';
  }

  function startInvoicePolling() {
    stopInvoicePolling();

    invoicePollInterval = setInterval(async () => {
      if (invoicePaid) {
        stopInvoicePolling();
        return;
      }

      try {
        if ($activeWallet?.kind === 4) {
          const { transactions: latestTxs } = await getPaymentHistory({ limit: 5, offset: 0 });
          const matchingTx = latestTxs.find(
            (tx) =>
              tx.type === 'incoming' &&
              tx.amount === receiveAmount &&
              tx.timestamp > (invoiceCreatedAt || 0)
          );

          if (matchingTx) {
            invoicePaid = true;
            stopInvoicePolling();
            successMessage = `Payment received: ${receiveAmount.toLocaleString()} sats!`;
            await refreshBalance();
            loadTransactionHistory(true);
            setTimeout(() => {
              showReceiveModal = false;
              resetReceiveModal();
            }, 2000);
            return;
          }
        } else if (generatedPaymentHash) {
          const result = await lookupInvoice(generatedPaymentHash);
          if (result.paid) {
            invoicePaid = true;
            stopInvoicePolling();
            successMessage = `Payment received: ${receiveAmount.toLocaleString()} sats!`;
            await refreshBalance();
            await loadTransactionHistory();
            setTimeout(() => {
              showReceiveModal = false;
              resetReceiveModal();
            }, 2000);
          }
        }
      } catch {}
    }, 3000);
  }

  function stopInvoicePolling() {
    if (invoicePollInterval) {
      clearInterval(invoicePollInterval);
      invoicePollInterval = null;
    }
  }

  // Get Lightning address for display in receive modal
  function getReceiveLightningAddress(): string | null {
    if (!$activeWallet) return null;

    if ($activeWallet.kind === 4) {
      // Spark wallet - use wallet's registered address
      return $sparkLightningAddressStore;
    } else if ($activeWallet.kind === 3) {
      // NWC wallet - prefer lud16 from connection string, fall back to profile's lud16
      const nwcLud16 = $activeWallet.data ? getNwcLud16($activeWallet.data) : null;
      return nwcLud16 || profileLud16;
    }

    return null;
  }

  async function handleConnectNWC() {
    if (!nwcConnectionString.trim()) {
      errorMessage = 'Please enter a NWC connection string';
      return;
    }

    if (!isValidNwcUrl(nwcConnectionString)) {
      errorMessage = 'Invalid NWC connection string. It should start with nostr+walletconnect://';
      return;
    }

    isConnecting = true;
    errorMessage = '';

    try {
      const result = await connectWallet(3, nwcConnectionString); // Kind 3 = NWC
      if (result.success) {
        successMessage = 'NWC wallet connected successfully!';
        closePicker();
      } else {
        errorMessage = result.error || 'Failed to connect NWC wallet';
      }
    } catch (e) {
      errorMessage = e instanceof Error ? e.message : 'Connection failed';
    } finally {
      isConnecting = false;
    }
  }

  async function handleConnectBitcoinConnect() {
    // Initialize Bitcoin Connect and open connection modal
    try {
      await lightningService.init();
      // Import and request provider - this opens the BC modal
      const { requestProvider } = await import('@getalby/bitcoin-connect');
      const provider = await requestProvider();
      if (provider) {
        enableBitcoinConnect();
        payWithOutside('bitcoin-connect');
        if ($userPublickey) recordNudgeMoment($userPublickey, 'wallet');
        closePicker();
        successMessage = 'Connected through Bitcoin Connect!';
      }
    } catch (e) {
      // User cancelled or connection failed
      console.warn('[Wallet] Bitcoin Connect cancelled or failed:', e);
    }
  }

  async function handleConnectWebln() {
    // Connect to browser's WebLN provider
    isConnecting = true;
    errorMessage = '';
    try {
      const result = await enableWebln();
      if (result.success) {
        payWithOutside('webln');
        if ($userPublickey) recordNudgeMoment($userPublickey, 'wallet');
        closePicker();
        successMessage = `Connected to ${result.walletName}!`;
      } else {
        errorMessage = result.error || 'Failed to connect WebLN wallet';
      }
    } catch (e) {
      errorMessage = e instanceof Error ? e.message : 'Failed to connect WebLN wallet';
      console.warn('[Wallet] WebLN connection failed:', e);
    } finally {
      isConnecting = false;
    }
  }

  function disconnectOutside(kind: OutsideWallet) {
    if (kind === 'webln') disableWebln();
    else disableBitcoinConnect();
    settlePayer();
    backToActivity();
    successMessage = 'Wallet disconnected';
  }

  async function handleCreateSparkWallet() {
    if (!BREEZ_API_KEY) {
      errorMessage = 'Breez API key not configured. Please contact support.';
      return;
    }

    isConnecting = true;
    sparkLoadingMessage = 'Creating new wallet...';
    errorMessage = '';

    try {
      const owner = $userPublickey;
      const newMnemonic = await createSparkWallet(owner, BREEZ_API_KEY);
      // Register in wallet store with walletId so deletion can target the right relay backup
      const id = getSparkWalletId(newMnemonic);
      justCreated = id;
      setUnsaved(owner, id, true);
      askForZaps = true;
      await connectWallet(4, id);
      closePicker();
      openView('backups');

      // Fetch initial balance (will be 0 for new wallet)
      await refreshBalance();
    } catch (e) {
      errorMessage = e instanceof Error ? e.message : 'Failed to create Breez Spark wallet';
    } finally {
      isConnecting = false;
      sparkLoadingMessage = '';
    }
  }

  async function handleSparkCreateRequest() {
    if (isConnecting) return;
    if (isLooking) {
      // Theirs may turn up in a moment.
      isConnecting = true;
      sparkLoadingMessage = 'Checking for a saved wallet...';
      while (isLooking && !closed) await new Promise((r) => setTimeout(r, 100));
      isConnecting = false;
      sparkLoadingMessage = '';
      if (closed) return;
    }
    // Only for a backup that was found. When relays didn't answer, most people have none, and an
    // older one isn't lost: every wallet's backup is saved on its own.
    if (encryptionSupported && foundSpark?.length) {
      showSparkCreateConfirmModal = true;
      return;
    }

    void handleCreateSparkWallet();
  }

  async function handleRestoreSpark(backup: SparkBackupEntry) {
    if (isConnecting) return;
    if (!BREEZ_API_KEY) {
      errorMessage = 'Breez API key not configured. Please contact support.';
      return;
    }

    isConnecting = true;
    sparkLoadingMessage = 'Restoring your wallet...';
    errorMessage = '';

    try {
      const mnemonic = await restoreSparkBackup($userPublickey, BREEZ_API_KEY, backup);
      if (!mnemonic) {
        errorMessage = 'No backup found on Nostr relays.';
        return;
      }
      // Register in wallet store with walletId so deletion can target the right relay backup
      await connectWallet(4, getSparkWalletId(mnemonic));
      closePicker();
      successMessage = 'Spark wallet restored!';

      // Actively fetch balance and transaction history
      await refreshBalance();
      loadTransactionHistory(true);
    } catch (e) {
      errorMessage = getSignerErrorMessage(e, 'Failed to restore from Nostr');
    } finally {
      isConnecting = false;
      sparkLoadingMessage = '';
    }
  }

  // Helper to provide friendlier error messages for known signer extension issues
  function getSignerErrorMessage(error: unknown, fallback: string): string {
    const message = error instanceof Error ? error.message : String(error);

    // NIP-46 remote signer permission errors - encryption not allowed
    if (
      message.includes('kind 24133') ||
      message.includes('not allowed') ||
      message.includes('blocked')
    ) {
      return 'Your signer has not granted encryption permissions. Please grant encryption permissions in your signer app to enable backup.';
    }

    // NIP-46 ephemeral event expired - connection timing issue
    if (message.includes('ephemeral event expired')) {
      return 'Connection to your remote signer timed out. Please try again or check that your signer app is open.';
    }

    // Base64 decoding errors (encryption format mismatch)
    if (message.includes('invalid base64') || message.includes('Unknown letter')) {
      return 'Failed to decrypt backup - the encryption format may not be compatible. Please try restoring from the wallet seed phrase.';
    }

    // Generic extension errors
    if (message.includes('does not support')) {
      return message; // Already a good message from our code
    }

    return error instanceof Error ? error.message : fallback;
  }

  async function handleRestoreFromMnemonic() {
    if (!BREEZ_API_KEY) {
      errorMessage = 'Breez API key not configured. Please contact support.';
      return;
    }

    const mnemonic = restoreMnemonicInput.trim().toLowerCase().replace(/\s+/g, ' ');
    if (!mnemonic) {
      errorMessage = 'Please enter your recovery phrase';
      return;
    }

    const words = mnemonic.split(' ');
    if (![12, 15, 18, 21, 24].includes(words.length)) {
      errorMessage = `Recovery phrases must be 12, 15, 18, 21, or 24 words (you entered ${words.length})`;
      return;
    }
    if (!words.every((w) => /^[a-z]+$/.test(w))) {
      errorMessage = 'Recovery phrase contains invalid characters — enter BIP-39 words only';
      return;
    }

    isConnecting = true;
    sparkLoadingMessage = 'Restoring from recovery phrase...';
    errorMessage = '';

    try {
      const success = await restoreFromMnemonic($userPublickey, mnemonic, BREEZ_API_KEY);
      if (success) {
        // Register in wallet store with walletId so deletion can target the right relay backup
        await connectWallet(4, getSparkWalletId(mnemonic));

        // Actively fetch balance and transaction history
        await refreshBalance();
        loadTransactionHistory(true);

        // Close modal after successful registration
        successMessage = 'Spark wallet restored!';
        closePicker();
      } else {
        errorMessage = 'Failed to restore wallet from recovery phrase';
      }
    } catch (e) {
      errorMessage = e instanceof Error ? e.message : 'Failed to restore wallet';
    } finally {
      isConnecting = false;
      sparkLoadingMessage = '';
    }
  }

  /** Returns what the person should know about it, if anything. Throws if it wasn't deleted. */
  async function deleteWalletBackup(wallet: { kind: number; data: string }): Promise<string> {
    let result: { left: number; unanswered: number };
    let olderNote = '';
    if (wallet.kind === 4) {
      // Legacy backups (d-tag 'spark-wallet-backup' with no walletId suffix)
      // predate the per-wallet d-tag scheme and can't be targeted by our delete
      // flow. Say so instead of silently no-op'ing.
      const backups = await listSparkBackups($userPublickey);
      if (backups.some((b) => b.isLegacy)) {
        olderNote = "Legacy wallet backups can't be deleted by Zap Cooking.";
        if (!backups.some((b) => b.walletId === wallet.data)) return olderNote;
      }
      result = await deleteSparkBackupFromNostr(
        $userPublickey,
        wallet.data !== 'spark' ? wallet.data : undefined
      );
    } else if (wallet.kind === 3) {
      result = await deleteNwcBackupFromNostr($userPublickey);
    } else {
      return '';
    }
    const relays = (n: number) => (n === 1 ? '1 relay' : `${n} relays`);
    if (result.left) {
      return `The backup was deleted, but ${relays(result.left)} still ${result.left === 1 ? 'has' : 'have'} a copy.`;
    }
    if (result.unanswered) {
      return `The backup was deleted, but ${relays(result.unanswered)} didn't answer and may still have a copy.`;
    }
    return olderNote && `The backup was deleted. ${olderNote}`;
  }

  let backupToDelete: { kind: number; data: string; name: string; certain: boolean } | null = null;
  let isDeletingBackup = false;
  /** Backups made or deleted here, so the screen that lists them looks again. */
  let backupChanges = 0;

  async function saveWalletBackup(wallet: { kind: number; data: string }) {
    if (wallet.kind === 3) await handleNwcBackupToNostr(wallet);
    else await handleBackupToNostr();
    backupChanges += 1;
  }

  async function handleDeleteBackup() {
    const wallet = backupToDelete;
    if (!wallet) return;
    isDeletingBackup = true;
    errorMessage = '';
    try {
      const note = await deleteWalletBackup(wallet);
      if (note) errorMessage = note;
      else successMessage = 'The backup was deleted.';
      if ($activeWallet?.data === wallet.data) void checkActiveBackup($activeWallet);
    } catch (e) {
      errorMessage = getSignerErrorMessage(e, "The backup couldn't be deleted.");
    } finally {
      isDeletingBackup = false;
      backupToDelete = null;
      backupChanges += 1;
    }
  }

  function revealConnection(connection: string) {
    revealedConnection = connection;
    mnemonicVisible = false;
  }

  async function handleDisconnectWallet(walletId: number) {
    await disconnectWallet(walletId);

    // Clear transaction history immediately
    transactions = [];
    hasMoreTransactions = false;

    // The settings were the removed wallet's
    settingsView = null;
    backTo = null;

    // If there's a remaining wallet that's now active, refresh its data
    if ($activeWallet) {
      await refreshBalance();
      await loadTransactionHistory(true);
    }

    successMessage = 'Wallet removed';
  }

  /** Pay with another of the connected wallets, and show that one. */
  async function pickWallet(pick: number | OutsideWallet) {
    backToActivity();
    if (typeof pick === 'number') {
      if (pick === $activeWallet?.id) return;
      payWithWallet(pick);
      transactions = [];
      hasMoreTransactions = false;
      void loadTransactionHistory(true);
      await refreshBalance();
    } else {
      payWithOutside(pick);
      transactions = [];
      hasMoreTransactions = false;
    }
  }

  async function handleRevealMnemonic() {
    errorMessage = '';
    try {
      const mnemonic = await loadMnemonic($userPublickey);
      if (mnemonic) {
        revealedMnemonic = mnemonic;
        mnemonicVisible = false;
      } else {
        errorMessage = 'Could not load recovery phrase';
      }
    } catch (e) {
      errorMessage = e instanceof Error ? e.message : 'Failed to load recovery phrase';
    }
  }

  function closeRevealMnemonicModal() {
    revealedMnemonic = null;
    revealedConnection = null;
    mnemonicVisible = false;
  }

  async function handleBackupToNostr() {
    isBackingUp = true;
    errorMessage = '';

    const owner = $userPublickey;
    const id = $activeWallet?.kind === 4 ? $activeWallet.data : '';
    try {
      await backupWalletToNostr(owner);
      if (id) setUnsaved(owner, id, false);
      successMessage = 'Wallet backed up to Nostr relays!';
      if ($activeWallet?.kind === 4) activeBackup = { is: 'saved', at: Date.now() / 1000 };
      if (walletToDelete?.kind === 4) removalSaved = true;
    } catch (e) {
      errorMessage = getSignerErrorMessage(e, 'Failed to backup to Nostr');
    } finally {
      isBackingUp = false;
    }
  }

  // Whether the wallet that pays is backed up, for the line under its balance.
  /** The Spark wallet whose phrase was written down here, which no relay knows about. */
  let writtenFor = '';
  const writtenKey = () => `spark_phrase_written_${$userPublickey}`;

  function loadWrittenDown() {
    try {
      writtenFor = localStorage.getItem(writtenKey()) ?? '';
    } catch {
      // Storage blocked.
    }
  }

  function phraseWrittenDown() {
    if (revealedMnemonic) writtenFor = getSparkWalletId(revealedMnemonic);
    closeRevealMnemonicModal();
    try {
      localStorage.setItem(writtenKey(), writtenFor);
    } catch {
      // Storage blocked: remembered until the wallet closes.
    }
    successMessage = 'Good. Keep it somewhere safe.';
  }

  /**
   * `elsewhere`: another app saved it. `missing`: there is none, for certain. `unseen`: none was
   * found, but some relays didn't answer. `unknown`: nobody could be asked, or only the signer
   * could tell.
   */
  let activeBackup: {
    is: 'looking' | 'saved' | 'elsewhere' | 'missing' | 'unseen' | 'unknown';
    at?: number;
  } = { is: 'looking' };
  let backupCheck = 0;
  async function checkActiveBackup(wallet: Wallet) {
    const check = ++backupCheck;
    if (wallet.data === justCreated) {
      activeBackup = { is: 'missing' };
      return;
    }
    const owner = $userPublickey;
    // Made here and never backed up: that is known, whoever doesn't answer.
    const made = wallet.kind === 4 && isUnsaved(owner, wallet.data);
    const before: typeof activeBackup = { is: made ? 'missing' : 'looking' };
    activeBackup = before;
    let found: typeof activeBackup = { is: 'unknown' };
    try {
      const saved = await savedBackups(owner);
      if (wallet.kind === 3) {
        if (saved.nwc && (await isOurNwcBackupOf($userPublickey, wallet.data))) {
          found = { is: 'saved', at: saved.nwc };
        } else {
          const somewhere = await isNwcConnectionBackedUp($userPublickey, wallet.data);
          if (somewhere) found = { is: 'elsewhere' };
          else if (somewhere === false && saved.complete) found = { is: 'missing' };
        }
      } else if (saved.spark[wallet.data]) {
        found = { is: 'saved', at: saved.spark[wallet.data] };
      } else if (!saved.olderSpark && /^[0-9a-f]{16}$/.test(wallet.data)) {
        if (saved.complete) found = { is: 'missing' };
        else if (saved.answered) found = { is: 'unseen' };
      }
    } catch {
      // Can't tell.
    }
    if (made && found.is === 'saved') setUnsaved(owner, wallet.data, false);
    else if (made) found = { is: 'missing' };
    // Another wallet by now, or this one was backed up while we looked.
    if (check !== backupCheck || activeBackup !== before) return;
    activeBackup = found;
  }

  let lastBackupCoverageKey = '';
  $: if ($userPublickey && $activeWallet) {
    const coverageKey = `${$userPublickey}:${$activeWallet.kind}:${$activeWallet.data}`;
    if (coverageKey !== lastBackupCoverageKey) {
      lastBackupCoverageKey = coverageKey;
      void checkActiveBackup($activeWallet);
    }
  }

  async function handleNwcBackupToNostr(wallet: { data: string }) {
    isBackingUp = true;
    errorMessage = '';

    try {
      await backupNwcToNostr($userPublickey, wallet.data);
      successMessage = 'NWC connection backed up to Nostr relays!';
      if ($activeWallet && $activeWallet.data === wallet.data) activeBackup = { is: 'saved', at: Date.now() / 1000 };
    } catch (e) {
      errorMessage = getSignerErrorMessage(e, 'Failed to backup to Nostr');
    } finally {
      isBackingUp = false;
    }
  }

  function handleRestoreNwcFromNostr() {
    const pubkey = $userPublickey;
    return restoreNwc(pubkey, () => restoreNwcFromAnyApp(pubkey, askAgain()));
  }

  async function restoreNwc(pubkey: string, find: () => Promise<RestoredNwc | null>) {
    isConnecting = true;
    isFindingNwcBackup = true;
    errorMessage = '';

    try {
      const restored = await find();
      isFindingNwcBackup = false;
      // Someone else signed in meanwhile: this wallet isn't theirs.
      if (closed || $userPublickey !== pubkey) return;
      if (!restored) {
        errorMessage = 'No NWC backup found on Nostr relays.';
        return;
      }

      if (!restored.complete) {
        askAboutNwc(restored, pubkey);
        return;
      }
      await connectRestoredNwc(restored);
    } catch (e) {
      console.error('[Wallet Page] NWC restore error:', e);
      errorMessage = getSignerErrorMessage(e, 'Failed to restore from Nostr');
    } finally {
      isConnecting = false;
      isFindingNwcBackup = false;
    }
  }

  function askAboutNwc(restored: RestoredNwc, pubkey: string) {
    const asking = { ...restored, pubkey, checking: !!restored.later };
    uncertainNwcBackup = asking;
    void restored.later?.then((said) => settleUncertainNwc(asking, said));
  }

  async function connectRestoredNwc(restored: RestoredNwc) {
    const result = await connectWallet(3, restored.connection);
    if (result.success) {
      // Only now: after Cancel, a backup that was deleted has to stay deleted.
      void restored.saveAgain?.(() => get(wallets).some((w) => w.data === restored.connection));
      successMessage = `NWC wallet restored from your ${restored.app} backup!`;
      closePicker();
    } else {
      errorMessage = result.error || 'Failed to connect restored NWC wallet';
    }
  }

  /** The other relays have answered while the question was up: maybe it answers itself. */
  function settleUncertainNwc(
    asking: NonNullable<typeof uncertainNwcBackup>,
    said: 'there' | 'deleted' | 'replaced' | 'unsure'
  ) {
    if (uncertainNwcBackup !== asking) return;
    if (said === 'there') {
      void connectUncertainNwc();
    } else if (said === 'deleted') {
      uncertainNwcBackup = null;
      errorMessage = `The backup saved by ${asking.app} has been deleted, so it wasn't restored.`;
    } else if (said === 'replaced') {
      uncertainNwcBackup = null;
      void restoreNwc(asking.pubkey, async () => (await asking.newest?.()) ?? null);
    } else {
      asking.checking = false;
      uncertainNwcBackup = asking;
    }
  }

  async function connectUncertainNwc() {
    const backup = uncertainNwcBackup;
    if (!backup || isConnecting) return;
    uncertainNwcBackup = null;
    isConnecting = true;
    errorMessage = '';
    try {
      assertStillSignedInAs(backup.pubkey);
      await connectRestoredNwc(backup);
    } catch (e) {
      errorMessage = getSignerErrorMessage(e, 'Failed to restore from Nostr');
    } finally {
      isConnecting = false;
    }
  }

  /** Shows what is known about the wallet, in its row in settings, or hides it again. */
  async function toggleWalletInfo(wallet: { id: number; kind: number; data: string }) {
    if (walletInfo) {
      walletInfo = null;
      return;
    }
    isLoadingWalletInfo = true;
    errorMessage = '';
    try {
      const info = wallet.kind === 3 ? await nwcInfoLines(wallet.data) : await sparkInfoLines();
      // Loading takes a while: they may be on another screen or wallet by now.
      if (dashboardView === 'settings' && $activeWallet?.id === wallet.id) {
        walletInfo = { of: wallet.id, ...info };
      }
    } catch (e) {
      if ($activeWallet?.id === wallet.id) {
        errorMessage = e instanceof Error ? e.message : 'Failed to get wallet info';
      }
    } finally {
      isLoadingWalletInfo = false;
    }
  }

  async function nwcInfoLines(connection: string) {
    const parsed = parseNwcUrl(connection);
    if (!parsed) throw new Error('Invalid NWC connection string');
    if (!isNwcConnectedTo(connection)) await connectNwc(connection);
    const { alias, methods } = await getNwcInfo();
    const lines: InfoLine[] = [
      ...(alias ? [{ name: 'Wallet name', value: alias }] : []),
      { name: 'Relay', value: parsed.relay, code: true },
      { name: 'Wallet pubkey', value: parsed.pubkey, code: true }
    ];
    return { lines, methods };
  }

  async function sparkInfoLines() {
    const info = $userPublickey ? await getSparkWalletInfo($userPublickey) : null;
    if (!info) throw new Error('Could not load wallet info');
    const lines: InfoLine[] = [
      { name: 'Wallet ID', value: info.walletId, code: true },
      ...(info.sparkAddress ? [{ name: 'Spark address', value: info.sparkAddress, code: true }] : []),
      { name: 'Network', value: info.network.charAt(0).toUpperCase() + info.network.slice(1) },
      ...(info.createdBy ? [{ name: 'Created by', value: info.createdBy }] : [])
    ];
    return { lines };
  }

  function handleDownloadNwcBackup(wallet: { data: string; name: string }) {
    try {
      const parsed = parseNwcUrl(wallet.data);

      // Create plain text backup with NWC string on its own line for easy copying
      const lines = [
        'Important: Store this information securely. If you lose it, recovery may not be possible. Keep it private and protected at all times.',
        '---',
        `Wallet: ${wallet.name}`
      ];

      // Add relay info
      if (parsed) {
        lines.push(`Relay: ${parsed.relay}`);
      }

      // Add NWC connection string on its own line for easy copying
      lines.push('');
      lines.push('NWC Connection String:');
      lines.push(wallet.data);

      const content = lines.join('\n');

      // Download as text file
      const blob = new Blob([content], { type: 'text/plain' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const safeName = wallet.name.replace(/[^a-zA-Z0-9]/g, '-');
      a.download = `${safeName}-NWC.txt`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      successMessage = 'NWC backup file downloaded!';
    } catch (e) {
      errorMessage = e instanceof Error ? e.message : 'Failed to create backup';
    }
  }

  // Lightning address functions
  function handleUsernameInput(event: Event) {
    const input = event.target as HTMLInputElement;
    newLightningUsername = input.value.toLowerCase().replace(/[^a-z0-9]/g, '');

    // Clear previous timeout
    if (availabilityCheckTimeout) {
      clearTimeout(availabilityCheckTimeout);
    }

    // Reset availability state
    isUsernameAvailable = null;

    // Don't check if empty or too short
    if (newLightningUsername.length < 3) {
      isCheckingAvailability = false;
      return;
    }

    // Debounce the availability check
    isCheckingAvailability = true;
    availabilityCheckTimeout = setTimeout(async () => {
      try {
        isUsernameAvailable = await checkLightningAddressAvailable(newLightningUsername);
      } catch (e) {
        console.error('Availability check failed:', e);
        isUsernameAvailable = null;
      } finally {
        isCheckingAvailability = false;
      }
    }, 500);
  }

  async function handleRegisterLightningAddress() {
    if (!newLightningUsername || !isUsernameAvailable) return;

    isRegisteringAddress = true;
    errorMessage = '';

    try {
      const address = await registerLightningAddress(newLightningUsername);
      successMessage = `Lightning address registered: ${address}`;
      newLightningUsername = '';
      isUsernameAvailable = null;
    } catch (e) {
      errorMessage = e instanceof Error ? e.message : 'Failed to register lightning address';
    } finally {
      isRegisteringAddress = false;
    }
  }

  async function handleDeleteLightningAddress() {
    isDeletingAddress = true;
    errorMessage = '';

    try {
      await deleteLightningAddress();
      successMessage = 'Lightning address deleted';
      showDeleteAddressConfirmModal = false;
    } catch (e) {
      errorMessage = e instanceof Error ? e.message : 'Failed to delete lightning address';
    } finally {
      isDeletingAddress = false;
    }
  }

  async function handleSyncToProfile() {
    const address = $sparkLightningAddressStore;
    if (!address) return;

    const pubkey = $userPublickey;
    isSyncingProfile = true;
    errorMessage = '';

    try {
      await syncLightningAddressToProfile(address, pubkey, $ndk);
      successMessage = 'Lightning address synced to your Nostr profile!';
      showSyncConfirmModal = false;

      zapAddressPublished(address, pubkey);
    } catch (e) {
      errorMessage = e instanceof Error ? e.message : 'Failed to sync to profile';
    } finally {
      isSyncingProfile = false;
    }
  }

  async function handleNwcSyncToProfile() {
    const address = nwcLud16;
    if (!address) return;

    const pubkey = $userPublickey;
    isSyncingProfile = true;
    errorMessage = '';

    try {
      await syncLightningAddressToProfile(address, pubkey, $ndk);
      successMessage = 'Lightning address synced to your Nostr profile!';
      showNwcSyncConfirmModal = false;

      zapAddressPublished(address, pubkey);
    } catch (e) {
      errorMessage = e instanceof Error ? e.message : 'Failed to sync to profile';
    } finally {
      isSyncingProfile = false;
    }
  }
</script>

<div class="max-w-2xl mx-auto py-8 px-4 wallet-panel-root">
  <!-- Error/Success Messages - Fixed at top, above all modals -->
  {#if errorMessage && portalTarget}
    <div use:portal={portalTarget}>
      <div
        class="wallet-toast fixed top-4 left-4 right-4 mx-auto p-4 rounded-lg flex items-center gap-3 shadow-xl border z-[10002]"
        style="background-color: var(--color-bg-primary); border-color: var(--color-danger); color: var(--color-danger);"
      >
        <WarningIcon size={20} class="flex-shrink-0" />
        <span class="flex-1 min-w-0 break-words text-sm">{errorMessage}</span>
        <button
          class="text-sm underline flex-shrink-0 hover:opacity-80"
          on:click={() => (errorMessage = '')}>Dismiss</button
        >
      </div>
    </div>
  {/if}

  {#if successMessage && portalTarget}
    {#key successMessage}
    <div use:portal={portalTarget}>
      <div
        use:after={() => (successMessage = '')}
        class="wallet-toast fixed top-4 left-4 right-4 mx-auto p-4 rounded-lg flex items-center gap-3 shadow-xl border z-[10002]"
        style="background-color: var(--color-bg-primary); border-color: var(--color-success); color: var(--color-success);"
      >
        <CheckCircleIcon size={20} class="flex-shrink-0" />
        <span class="flex-1 min-w-0 break-words text-sm">{successMessage}</span>
        <button
          class="text-sm underline flex-shrink-0 hover:opacity-80"
          on:click={() => (successMessage = '')}>Dismiss</button
        >
      </div>
    </div>
    {/key}
  {/if}

  {#if !showPicker}
    {@const kind =
      $payer ??
      ($wallets.length
        ? $wallets[0].kind === 3
          ? 'nwc'
          : 'spark'
        : $weblnConnected
          ? 'webln'
          : 'bitcoin-connect')}
    {@const outside = kind === 'webln' || kind === 'bitcoin-connect' ? kind : null}
    {@const found = kind === 'webln' ? knownExtension() : null}
    {@const name =
      kind === 'spark'
        ? 'Spark wallet'
        : kind === 'nwc'
          ? ($activeWallet?.name ?? 'NWC wallet')
          : kind === 'webln'
            ? $weblnWalletName || 'Browser wallet'
            : $bitcoinConnectWalletInfo.alias || 'Bitcoin Connect'}
    {@const ownAddress =
      kind === 'spark'
        ? $sparkLightningAddressStore
        : kind === 'nwc'
          ? nwcLud16
          : kind === 'bitcoin-connect'
            ? ($bitcoinConnectWalletInfo.address ?? null)
            : null}
    <!-- A browser wallet shares none. The profile's may belong to another wallet, so it's marked.
         A Spark wallet gets one of its own. -->
    {@const profileAddress =
      kind !== 'spark' && profileLud16 && /^[^\s@]+@[^\s@]+$/.test(profileLud16) ? profileLud16 : null}
    {@const titled = found ?? { spark: 'Spark wallet', nwc: 'NWC wallet', webln: 'Wallet', 'bitcoin-connect': 'Wallet' }[kind]}
    {#if dashboardView === 'home' || dashboardView === 'send' || dashboardView === 'receive'}
      <WalletHeader
        bind:this={walletHeader}
        {kind}
        {name}
        address={ownAddress ?? profileAddress}
        fromProfile={!ownAddress && !!profileAddress}
        sats={kind === 'webln'
          ? $weblnBalance
          : kind === 'bitcoin-connect'
            ? $bitcoinConnectBalance
            : unsureDollars
              ? null
              : $walletBalance}
        askable={kind === 'webln' && $weblnConnected}
        unavailable={kind === 'webln'
          ? !$weblnBalanceLoading
          : kind === 'bitcoin-connect'
            ? !$bitcoinConnectBalanceLoading
            : !$walletLoading && !isLoadingHistory && !$sparkSyncing}
        stable={kind === 'spark' && showStableBalanceAsPrimary && !unsureDollars
          ? `$${formatStableBalance($stableBalance.balance, $stableBalance.decimals)}`
          : null}
        stableUnit={$stableBalance.label ?? ''}
        note={kind !== 'spark'
          ? ''
          : $sparkSyncing
            ? 'Syncing wallet...'
            : $stableBalance.active
              ? 'Held in dollars'
              : hasStableBalance
                ? 'Dollar balance found. Turn it on again in settings.'
                : ''}
        visible={$balanceVisible}
        loading={kind === 'webln'
          ? $weblnBalanceLoading
          : kind === 'bitcoin-connect'
            ? $bitcoinConnectBalanceLoading
            : $walletLoading || isLoadingHistory || (kind === 'spark' && $sparkSyncing)}
        compact={isPanelScrolled || dashboardView !== 'home'}
        locked={isDeletingWallet || isSending || isSendingOnchain}
        needsAttention={kind === 'spark' && $sparkWalletInitialized && !$sparkLightningAddressStore}
        actions={dashboardView === 'home' && (!outside || $payer === 'webln')}
        on:toggleVisible={toggleBalanceVisibility}
        on:ask={() => readWeblnBalance('press')}
        on:refresh={() =>
          kind === 'webln'
            ? readWeblnBalance('press')
            : kind === 'bitcoin-connect'
              ? refreshBitcoinConnectBalance()
              : refreshAll()}
        on:switch={() => openView('switch')}
        on:settings={() => openView('settings')}
        on:close={closeWalletModal}
        on:copyAddress={async ({ detail }) => {
          if (await copyToClipboard(detail)) walletHeader?.showCopied();
          else errorMessage = 'Could not copy the Lightning address';
        }}
        on:send={openSendView}
        on:receive={openReceiveView}
        on:expand={() => panelScrollEl?.scrollTo({ top: 0, behavior: 'smooth' })}
      />
    {:else}
      <WalletBar
        title={{
          settings: `${titled} settings`,
          backups: `Back up ${titled}`,
          address: 'Lightning address',
          switch: 'Pay with',
          zaps: 'Lightning address',
          'remove-wallet': 'Remove wallet'
        }[dashboardView]}
        back={(dashboardView === 'remove-wallet' ? settingsView : backTo)
          ? 'settings'
          : 'wallet'}
        locked={isDeletingWallet}
        on:back={closeOverlayView}
        on:close={closeWalletModal}
      />
    {/if}

    <!-- What scrolls: activity, or whichever screen is open in its place. The header stays. -->
    {#if dashboardView === 'home'}
      <div class="wallet-scroll" bind:this={panelScrollEl}>
        {#if outside}
          <div class="wallet-outside">
            <p>
              {#if $payer === null}
                Waiting for your signer to open the wallet you keep here. To pay with this one now, press its name
                and pick it.
              {:else if found}
                <span class="connected"><CheckCircleIcon size={18} weight="fill" /></span>
                Connected. {found} approves payments and keeps your backup.
              {:else if kind === 'webln'}
                Connected. The extension approves payments and keeps your backup.
              {:else}
                Zaps open a payment window.
              {/if}
            </p>
          </div>
          {#if $extensionPayment}
            <div class="extension-payment" role="status">
              {#if $extensionPayment.state === 'waiting'}
                <Spinner size="20px" />
                <p>Waiting for {found ?? 'your browser wallet'} to send {$extensionPayment.what}.</p>
              {:else}
                <WarningIcon size={20} weight="fill" class="flex-shrink-0" />
                <div>
                  <p>
                    {found ?? 'Your browser wallet'} didn't say whether it sent {$extensionPayment.what}. Check there
                    before you send it again.
                  </p>
                  <button type="button" on:click={() => extensionPayment.set(null)}>I checked</button>
                </div>
              {/if}
            </div>
          {/if}
          {#if unclaimedDeposits.length > 0}
            <button type="button" class="wallet-row backup missing" on:click={() => openView('switch')}>
              <WarningIcon size={22} weight="fill" class="flex-shrink-0" />
              <span class="wallet-row-name flex-1 min-w-0">Your Spark wallet has a deposit to claim</span>
              <span class="wallet-row-action">Open</span>
            </button>
          {/if}
          {#if $payer && $userPublickey}
            <WalletZaps
              pubkey={$userPublickey}
              wallet={found ?? 'Your wallet'}
              amountsVisible={$balanceVisible}
            />
          {/if}
        {:else if $activeWallet}
          {@const safe =
            activeBackup.is === 'saved' ||
            activeBackup.is === 'elsewhere' ||
            ($activeWallet.kind === 4 && writtenFor === $activeWallet.data)}
          {@const unsaved = !safe && (activeBackup.is === 'missing' || activeBackup.is === 'unseen')}
          <button
            type="button"
            class="wallet-row backup"
            class:safe
            class:missing={unsaved}
            on:click={() => show('backups')}
          >
            {#if safe}
              <CheckCircleIcon size={22} weight="fill" class="flex-shrink-0" />
            {:else if unsaved}
              <WarningIcon size={22} weight="fill" class="flex-shrink-0" />
            {:else if activeBackup.is === 'looking'}
              <Spinner size="22px" />
            {:else}
              <ShieldCheckIcon size={22} class="flex-shrink-0" />
            {/if}
            <span class="wallet-row-name flex-1 min-w-0">
              {#if activeBackup.is === 'saved'}
                Backed up{activeBackup.at ? ` ${backupDay(activeBackup.at)}` : ''}
              {:else if activeBackup.is === 'elsewhere'}
                Backed up by another app
              {:else if safe}
                Phrase written down
              {:else if activeBackup.is === 'missing'}
                Not backed up
              {:else if activeBackup.is === 'unseen'}
                No backup found yet
              {:else if activeBackup.is === 'looking'}
                Checking backup
              {:else}
                Backup
              {/if}
            </span>
            <span class="wallet-row-action">
              {unsaved ? 'Back up' : 'Manage'}
            </span>
          </button>
          <!-- Only for wallets that have an address to give, or can get one. -->
          {#if noZapAddress && ($activeWallet.kind === 4 ? $sparkWalletInitialized : nwcLud16)}
            <button type="button" class="wallet-row backup missing" on:click={() => show('zaps')}>
              <LightningIcon size={22} weight="fill" class="flex-shrink-0" />
              <span class="wallet-row-name flex-1 min-w-0">Not getting zaps</span>
              <span class="wallet-row-action">Turn on</span>
            </button>
          {/if}
        {/if}

        <!-- Pending On-Chain Deposits (Spark wallet only) -->
        {#if $activeWallet?.kind === 4 && unclaimedDeposits.length > 0}
          <div
            class="mb-8 p-4 rounded-2xl"
            style="background-color: var(--color-bg-secondary); border: 1px solid var(--color-input-border);"
          >
            <div class="flex items-center gap-2 mb-1">
              <h3 class="font-semibold text-primary-color">Pending Deposits</h3>
              <button
                class="ml-auto p-1 rounded hover:bg-primary/20 transition-colors"
                on:click={loadUnclaimedDeposits}
                disabled={isLoadingDeposits}
                title="Refresh deposits"
              >
                <RefreshIcon
                  size={16}
                  weight="bold"
                  class="text-amber-500 {isLoadingDeposits ? 'animate-spin' : ''}"
                />
              </button>
            </div>
            <p class="text-xs text-caption mb-4">
              These on-chain deposits need manual approval to claim
            </p>

            <div class="space-y-4">
              {#each unclaimedDeposits as deposit}
                <div>
                  <div class="flex items-center gap-3 mb-2">
                    <BitcoinIcon size={24} className="text-amber-500" />
                    <div class="flex-1 min-w-0">
                      <div class="flex items-center justify-between">
                        <span class="font-semibold text-primary-color">
                          {formatBalance(deposit.amountSats)} sats
                        </span>
                        <span class="text-xs text-amber-500 font-medium">Pending</span>
                      </div>
                      <a
                        href="https://mempool.space/tx/{deposit.txid}"
                        target="_blank"
                        rel="noopener noreferrer"
                        class="text-xs text-caption font-mono hover:text-amber-500 transition-colors inline-flex items-center gap-1"
                      >
                        {deposit.txid.slice(0, 8)}...{deposit.txid.slice(-8)}
                        <LinkIcon size={12} />
                      </a>
                    </div>
                  </div>

                  {#if deposit.claimError && deposit.claimError.type !== 'maxDepositClaimFeeExceeded'}
                    <div class="mb-3 text-xs text-caption flex items-center gap-1.5">
                      <WarningIcon size={14} class="text-amber-500 flex-shrink-0" />
                      {#if deposit.claimError.type === 'missingUtxo'}
                        Transaction not yet confirmed. Please wait.
                      {:else}
                        {deposit.claimError.message}
                      {/if}
                    </div>
                  {/if}

                  <div class="flex gap-2">
                    <button
                      class="flex-1 flex items-center justify-center gap-2 py-2.5 px-4 rounded-xl bg-action hover:bg-action-hover text-on-action font-medium transition-colors disabled:opacity-50"
                      on:click={() => handleClaimDeposit(deposit.txid, deposit.vout)}
                      disabled={isClaimingDeposit}
                    >
                      {#if isClaimingDeposit && claimingTxid === deposit.txid}
                        <RefreshIcon size={16} weight="bold" class="animate-spin" />
                        Claiming...
                      {:else}
                        <ArrowDownIcon size={16} />
                        Claim Now
                      {/if}
                    </button>
                    <button
                      class="py-2.5 px-4 rounded-xl border font-medium transition-colors disabled:opacity-50"
                      style="border-color: var(--color-input-border); color: var(--color-text-primary);"
                      on:click={() => openRefundModal(deposit)}
                      disabled={isClaimingDeposit || isRefunding}
                    >
                      Refund
                    </button>
                  </div>
                </div>
              {/each}
            </div>
          </div>
        {/if}

        {#if !outside}
        <h2 class="wallet-caption">Activity</h2>
        {#if isLoadingHistory && transactions.length === 0 && filteredPendingTransactions.length === 0}
          <p class="wallet-empty flex items-center justify-center gap-2" role="status">
            <Spinner /> Loading activity
          </p>
        {:else if transactions.length === 0 && filteredPendingTransactions.length === 0}
          <p class="wallet-empty">
            <ClockIcon size={32} class="mx-auto mb-3" />
            No payments yet
          </p>
        {:else}
          <div>
            {#each filteredPendingTransactions as tx (tx.id)}
              <WalletActivityItem
                {tx}
                state={tx.status === 'completed' ? 'sent' : 'pending'}
                amountsVisible={$balanceVisible}
              />
            {/each}
            {#each pendingTxsFromSDK as tx (tx.id)}
              <WalletActivityItem {tx} state="pending" amountsVisible={$balanceVisible} />
            {/each}
            {#each completedTxs as tx (tx.id)}
              <WalletActivityItem
                {tx}
                amountsVisible={$balanceVisible}
                expanded={expandedTxIds.has(tx.id)}
                copiedId={copiedTxId}
                on:toggle={() => toggleTxDetails(tx.id)}
                on:copy={(e) => copyTxId(e.detail)}
              />
            {/each}
          </div>

          {#if hasMoreTransactions}
            <button
              type="button"
              class="wallet-btn w-full mt-3"
              on:click={() => loadTransactionHistory(false)}
              disabled={isLoadingHistory}
            >
              {isLoadingHistory ? 'Loading...' : 'Load more'}
            </button>
          {:else if transactions.length > 0}
            <p class="mt-4 text-center text-xs text-caption">End of activity</p>
          {/if}
        {/if}
        {/if}
      </div>
    {:else if dashboardView === 'settings'}
      <div class="wallet-scroll">
        <div class="wallet-rows">
          {#if $activeWallet && !outside}
            {@const wallet = $activeWallet}
            {@const address = wallet.kind === 4 ? $sparkLightningAddressStore : nwcLud16}
            <button type="button" class="wallet-row" on:click={() => show('backups')}>
              <span class="flex-1 min-w-0">
                <span class="wallet-row-name">Backup</span>
                <span class="wallet-row-about">
                  {#if activeBackup.is === 'looking'}<Spinner size="12px" />{/if}
                  {activeBackup.is === 'looking'
                    ? 'Checking your backup'
                    : activeBackup.is === 'saved'
                    ? 'Saved to Nostr'
                    : activeBackup.is === 'elsewhere'
                      ? 'Saved by another app'
                    : wallet.kind === 4 && writtenFor === wallet.data
                      ? 'Phrase written down'
                      : activeBackup.is === 'missing'
                        ? 'Not backed up'
                        : activeBackup.is === 'unseen'
                        ? 'No backup found yet'
                        : wallet.kind === 4
                          ? 'Nostr or a recovery phrase'
                          : 'Nostr or a file'}
                </span>
              </span>
              <span class="wallet-row-action">Manage</span>
            </button>
            {#if wallet.kind === 4 || nwcLud16}
              <button type="button" class="wallet-row" on:click={() => show('address')}>
                <span class="flex-1 min-w-0">
                  <span class="wallet-row-name">Lightning address</span>
                  <span class="wallet-row-about">
                    {address || ($sparkWalletInitialized ? 'Get one, so people can pay you' : 'Loading...')}
                  </span>
                </span>
                <span class="wallet-row-action">{wallet.kind === 3 ? 'Show' : address ? 'Change' : 'Set up'}</span>
              </button>
            {/if}
            {#if wallet.kind === 4}
              {#if stableBalanceConfirmation && !$stableBalance.active && !hasStableBalance}
                <div class="wallet-row block">
                  <div class="wallet-row-name">Hold your balance in dollars?</div>
                  <div class="mt-1 mb-3 flex flex-col gap-2 text-sm text-caption">
                    <p>
                      USDB is a digital dollar, also called a stablecoin. Each one is meant to stay worth $1. Its
                      issuer, Brale, backs it with US Treasury bills and cash.
                    </p>
                    <p>
                      Turning this on changes the bitcoin in this wallet to USDB, and what you receive later too.
                      Very small amounts may stay in bitcoin. It changes back when you pay, or when you turn this off.
                    </p>
                    <p>
                      Conversion rates and fees apply. USDB isn't a bank deposit, and you rely on Brale for its value.
                      <a
                        class="underline"
                        href="https://www.spark.money/glossary/usdb-stablecoin"
                        target="_blank"
                        rel="noopener noreferrer">More about USDB</a
                      >
                    </p>
                  </div>
                  <div class="flex gap-2">
                    <button
                      type="button"
                      class="wallet-big-btn"
                      on:click={() => (stableBalanceConfirmation = false)}>Not now</button
                    >
                    <button
                      type="button"
                      class="wallet-big-btn main"
                      on:click={() => updateStableBalance(true)}
                      disabled={isUpdatingStableBalance}
                    >
                      {isUpdatingStableBalance ? 'Turning on...' : 'Turn on'}
                    </button>
                  </div>
                </div>
              {:else}
                <button
                  type="button"
                  class="wallet-row explained"
                  disabled={isUpdatingStableBalance}
                  on:click={() =>
                    $stableBalance.active
                      ? updateStableBalance(false)
                      : hasStableBalance
                        ? updateStableBalance(true)
                        : (stableBalanceConfirmation = true)}
                >
                  <span class="wallet-row-name flex-1 min-w-0">Hold balance in dollars</span>
                  <span class="wallet-row-action">
                    {isUpdatingStableBalance ? 'Wait...' : $stableBalance.active ? 'Turn off' : 'Turn on'}
                  </span>
                  <span class="wallet-row-caption">
                    {$stableBalance.active
                      ? 'On. Your balance is kept in USDB, a digital dollar. It changes to bitcoin when you pay.'
                      : hasStableBalance
                        ? 'Off, but this wallet still has USDB, a digital dollar.'
                        : "Keeps it in USDB, a digital dollar, so bitcoin's price doesn't change what it's worth."}
                  </span>
                </button>
              {/if}
            {/if}
          {:else if found}
            <p class="wallet-hint">
              Connected automatically. To disconnect it or change its wallet, open {found}.
            </p>
          {/if}
          <div class="wallet-row">
            <span class="flex-1 min-w-0">
              <span class="wallet-row-name">Show amounts in</span>
              <span class="wallet-row-about">Or press the balance</span>
            </span>
            <CurrencySelector />
          </div>
          {#if $activeWallet && !outside}
            {@const wallet = $activeWallet}
            <div class="wallet-row unfolds">
              <button
                type="button"
                class="unfold"
                aria-expanded={!!walletInfo}
                on:click={() => toggleWalletInfo(wallet)}
                disabled={isLoadingWalletInfo}
              >
                <span class="wallet-row-name flex-1 min-w-0">Wallet info</span>
                <span class="wallet-row-action">
                  {isLoadingWalletInfo ? 'Loading...' : walletInfo ? 'Hide' : 'Show'}
                </span>
              </button>
              {#if walletInfo}
                <dl class="wallet-info">
                  {#each walletInfo.lines as line (line.name)}
                    <dt>{line.name}</dt>
                    <dd class:code={line.code}>{line.value}</dd>
                  {/each}
                  {#if walletInfo.methods?.length}
                    <dt>Supported methods</dt>
                    <dd class="methods">
                      {#each walletInfo.methods as method}<span>{method}</span>{/each}
                    </dd>
                  {/if}
                </dl>
              {/if}
            </div>
            <button
              type="button"
              class="wallet-row danger"
              on:click={() =>
                (walletToDelete = { id: wallet.id, name, kind: wallet.kind, data: wallet.data })}
            >
              <span class="wallet-row-name">Remove wallet</span>
            </button>
          {:else if outside && !found}
            <button type="button" class="wallet-row danger" on:click={() => disconnectOutside(outside)}>
              <span class="wallet-row-name">Disconnect</span>
            </button>
          {/if}
        </div>
        {#if !outside}
          <p class="wallet-hint mt-4">
            Zap Cooking never holds your funds. The wallet is yours, and so is keeping it safe.
          </p>
        {/if}
      </div>
    {:else if dashboardView === 'switch'}
      <div class="wallet-scroll">
        <WalletSwitcher
          wallets={$wallets}
          payer={$payer}
          browser={$weblnConnected || kind === 'webln' ? $weblnWalletName || 'Browser wallet' : ''}
          bitcoinConnect={$bitcoinConnectEnabled
            ? $bitcoinConnectWalletInfo.alias || 'Bitcoin Connect'
            : ''}
          balancesVisible={$balanceVisible}
          on:here={(e) => pickWallet(e.detail)}
          on:outside={(e) => pickWallet(e.detail)}
          on:add={() => {
            backToActivity();
            showAddWallet = true;
          }}
        />
      </div>
    {:else if dashboardView === 'backups' && $activeWallet}
      <div class="wallet-scroll">
        <WalletBackups
          wallet={$activeWallet}
          written={$activeWallet.kind === 4 && writtenFor === $activeWallet.data}
          elsewhere={activeBackup.is === 'elsewhere'}
          pubkey={$userPublickey}
          canSave={encryptionSupported && !isNip46User}
          busy={isBackingUp || isDeletingBackup}
          changes={backupChanges}
          created={$activeWallet.data === justCreated}
          savedNow={activeBackup.is === 'saved'}
          on:done={afterFirstBackup}
          on:reveal={(e) =>
            e.detail.kind === 3 ? revealConnection(e.detail.data) : handleRevealMnemonic()}
          on:save={(e) => saveWalletBackup(e.detail)}
          on:remove={(e) => (backupToDelete = { ...e.detail.wallet, name, certain: e.detail.certain })}
          on:check={(e) => {
            checkRelayBackupsWalletType = e.detail.kind === 3 ? 'nwc' : 'spark';
            showCheckRelayBackupsModal = true;
          }}
          on:download={(e) => handleDownloadNwcBackup(e.detail)}
          on:help={() => (showRecoveryHelpModal = true)}
        />
      </div>
    {:else if dashboardView === 'zaps' && $activeWallet && $userPublickey}
      <div class="wallet-scroll">
        {#key $userPublickey}
          <WalletZapSetup
            pubkey={$userPublickey}
            walletAddress={$activeWallet.kind === 4 ? $sparkLightningAddressStore : nwcLud16}
            on:published={(e) => zapAddressPublished(e.detail.address, e.detail.pubkey)}
            on:done={closeOverlayView}
          />
        {/key}
      </div>
    {:else if dashboardView === 'address' && $activeWallet}
      {@const wallet = $activeWallet}
      <div class="wallet-scroll">
        {#if wallet.kind === 4}
          <div>
    
            {#if $sparkLightningAddressStore}
              <!-- Has lightning address -->
              <div class="mb-3">
                <div class="text-sm text-caption mb-1">Your lightning address:</div>
                <div class="font-medium text-primary-color flex items-center gap-2">
                  <span class="min-w-0 break-words">{$sparkLightningAddressStore}</span>
                  <button
                    class="text-caption hover:text-primary transition-colors cursor-pointer"
                    title="Copy lightning address"
                    on:click={async () => {
                      const copied = await copyToClipboard(
                        $sparkLightningAddressStore || ''
                      );
                      if (copied) successMessage = 'Lightning address copied!';
                    }}
                  >
                    <CopyIcon size={16} />
                  </button>
                  {#if isLoadingProfileLud16}
                    <div
                      class="w-4 h-4 border-2 border-amber-500 border-t-transparent rounded-full animate-spin"
                    ></div>
                  {:else if isProfileSynced}
                    <span class="text-[var(--color-success)]" title="Synced to your Nostr profile">
                      <CheckCircleIcon size={18} weight="fill" />
                    </span>
                  {:else}
                    <span
                      class="text-amber-500"
                      title="Not synced to your Nostr profile"
                    >
                      <WarningIcon size={18} weight="fill" />
                    </span>
                  {/if}
                </div>
              </div>
    
              <!-- Profile sync status -->
              {#if !isLoadingProfileLud16}
                {#if isProfileSynced}
                  <div
                    class="p-3 rounded-lg mb-3"
                    style="background-color: rgba(34, 197, 94, 0.1); border: 1px solid rgba(34, 197, 94, 0.3);"
                  >
                    <div class="text-sm text-[var(--color-success)] flex items-center gap-2">
                      <CheckCircleIcon size={16} weight="fill" />
                      This address is set in your Nostr profile
                    </div>
                  </div>
                {:else if profileLud16}
                  <div
                    class="p-3 rounded-lg mb-3"
                    style="background-color: rgba(245, 158, 11, 0.1); border: 1px solid rgba(245, 158, 11, 0.3);"
                  >
                    <div class="text-sm" style="color: var(--color-text-primary);">
                      <div class="flex items-center gap-2 mb-1">
                        <WarningIcon size={16} class="text-amber-500" />
                        <span class="font-medium"
                          >Profile uses a different address:</span
                        >
                      </div>
                      <div class="text-caption font-mono text-xs ml-6">
                        {profileLud16}
                      </div>
                    </div>
                  </div>
                {:else}
                  <div
                    class="p-3 rounded-lg mb-3"
                    style="background-color: rgba(245, 158, 11, 0.1); border: 1px solid rgba(245, 158, 11, 0.3);"
                  >
                    <div
                      class="text-sm flex items-center gap-2"
                      style="color: var(--color-text-primary);"
                    >
                      <WarningIcon size={16} class="text-amber-500" />
                      No lightning address in your Nostr profile yet
                    </div>
                  </div>
                {/if}
              {/if}
    
              {#if wallet.active}
                <div class="flex flex-wrap gap-2">
                  {#if !isProfileSynced}
                    <button
                      class="flex items-center gap-2 px-3 py-2 rounded-lg text-sm transition-colors cursor-pointer bg-action hover:bg-action-hover text-on-action"
                      on:click={() => (showSyncConfirmModal = true)}
                    >
                      <UserCirclePlusIcon size={16} />
                      Sync to Profile
                    </button>
                  {:else}
                    <button
                      class="flex items-center gap-2 px-3 py-2 rounded-lg text-sm transition-colors cursor-pointer hover:bg-white/5"
                      style="border: 1px solid var(--color-input-border); color: var(--color-text-primary);"
                      on:click={() => (showSyncConfirmModal = true)}
                    >
                      <UserCirclePlusIcon size={16} />
                      Sync to Profile
                    </button>
                  {/if}
                  <button
                    class="flex items-center gap-2 px-3 py-2 rounded-lg text-sm text-[var(--color-danger)] hover:bg-red-500/10 transition-colors cursor-pointer"
                    style="border: 1px solid var(--color-input-border);"
                    on:click={() => (showDeleteAddressConfirmModal = true)}
                  >
                    <TrashIcon size={16} />
                    Delete
                  </button>
                </div>
              {:else}
                <p class="text-xs text-caption">
                  Activate this wallet to manage the lightning address.
                </p>
              {/if}
            {:else}
              <!-- No lightning address or still loading -->
              {#if !$sparkWalletInitialized}
                <!-- Wallet is still initializing -->
                <div
                  class="p-3 rounded-lg"
                  style="border: 1px solid var(--color-input-border);"
                >
                  <div class="flex items-center gap-2 text-sm text-caption">
                    <div
                      class="w-4 h-4 border-2 border-amber-500 border-t-transparent rounded-full animate-spin"
                    ></div>
                    Loading lightning address...
                  </div>
                </div>
              {:else if wallet.active}
                <!-- Show registration form only when wallet is active and initialized -->
                <div
                  class="p-3 rounded-lg mb-3"
                  style="background-color: rgba(245, 158, 11, 0.1); border: 1px solid rgba(245, 158, 11, 0.3);"
                >
                  <div class="text-sm" style="color: var(--color-text-primary);">
                    Set up a lightning address to receive payments easily!
                  </div>
                </div>
                <div class="flex items-center gap-2 mb-3">
                  <div
                    class="flex-1 flex items-center rounded-lg overflow-hidden focus-within:ring-2 focus-within:ring-amber-500"
                    style="background-color: var(--color-input-bg); border: 1px solid var(--color-input-border);"
                  >
                    <input
                      type="text"
                      class="flex-1 min-w-0 p-2 bg-transparent text-sm focus:outline-none"
                      style="color: var(--color-text-primary);"
                      placeholder="username"
                      value={newLightningUsername}
                      on:input={handleUsernameInput}
                      disabled={isRegisteringAddress}
                    />
                    <span class="pr-2 text-sm text-caption whitespace-nowrap"
                      >@sats.zap.cooking</span
                    >
                  </div>
                  {#if isCheckingAvailability}
                    <div class="w-6 h-6 flex items-center justify-center flex-shrink-0">
                      <div
                        class="w-4 h-4 border-2 border-amber-500 border-t-transparent rounded-full animate-spin"
                      ></div>
                    </div>
                  {:else if isUsernameAvailable === true}
                    <div
                      class="w-6 h-6 flex items-center justify-center text-[var(--color-success)] flex-shrink-0"
                    >
                      <CheckIcon size={20} weight="bold" />
                    </div>
                  {:else if isUsernameAvailable === false}
                    <div
                      class="w-6 h-6 flex items-center justify-center text-[var(--color-danger)] flex-shrink-0"
                    >
                      <XIcon size={20} weight="bold" />
                    </div>
                  {:else}
                    <div class="w-6 h-6 flex-shrink-0"></div>
                  {/if}
                </div>
                {#if isUsernameAvailable === false}
                  <p class="text-xs text-[var(--color-danger)] mb-2">
                    This username is already taken
                  </p>
                {/if}
                <button
                  class="flex items-center gap-2 px-3 py-2 rounded-lg text-sm font-medium transition-colors cursor-pointer bg-action hover:bg-action-hover text-on-action disabled:opacity-50 disabled:cursor-not-allowed"
                  on:click={handleRegisterLightningAddress}
                  disabled={!isUsernameAvailable ||
                    isRegisteringAddress ||
                    newLightningUsername.length < 3}
                >
                  <ZapIcon size={16} />
                  {isRegisteringAddress ? 'Registering...' : 'Register Address'}
                </button>
              {:else}
                <p class="text-sm text-caption">
                  No lightning address registered. Activate this wallet to set one up.
                </p>
              {/if}
            {/if}
          </div>
        {:else}
          {#if wallet.data}
            {@const walletNwcLud16 = getNwcLud16(wallet.data)}
            {#if walletNwcLud16}
              <div>
    
                <div
                  class="p-3 rounded-lg mb-3"
                  style="border: 1px solid var(--color-input-border);"
                >
                  <div class="text-sm text-caption mb-1">From NWC connection:</div>
                  <div class="font-medium text-primary-color flex items-center gap-2">
                    <span class="min-w-0 break-words">{walletNwcLud16}</span>
                    <button
                      class="text-caption hover:text-primary transition-colors cursor-pointer"
                      title="Copy lightning address"
                      on:click={async () => {
                        const copied = await copyToClipboard(walletNwcLud16);
                        if (copied) successMessage = 'Lightning address copied!';
                      }}
                    >
                      <CopyIcon size={16} />
                    </button>
                    {#if isLoadingProfileLud16}
                      <div
                        class="w-4 h-4 border-2 border-amber-500 border-t-transparent rounded-full animate-spin"
                      ></div>
                    {:else if profileLud16 && walletNwcLud16
                        .toLowerCase()
                        .trim() === profileLud16.toLowerCase().trim()}
                      <span class="text-[var(--color-success)]" title="Synced to your Nostr profile">
                        <CheckCircleIcon size={18} weight="fill" />
                      </span>
                    {:else}
                      <span
                        class="text-amber-500"
                        title="Not synced to your Nostr profile"
                      >
                        <WarningIcon size={18} weight="fill" />
                      </span>
                    {/if}
                  </div>
                </div>
    
                <!-- Profile sync status -->
                {#if !isLoadingProfileLud16}
                  {@const isNwcSynced =
                    profileLud16 &&
                    walletNwcLud16.toLowerCase().trim() ===
                      profileLud16.toLowerCase().trim()}
                  {#if isNwcSynced}
                    <div
                      class="p-3 rounded-lg mb-3"
                      style="background-color: rgba(34, 197, 94, 0.1); border: 1px solid rgba(34, 197, 94, 0.3);"
                    >
                      <div class="text-sm text-[var(--color-success)] flex items-center gap-2">
                        <CheckCircleIcon size={16} weight="fill" />
                        This address is set in your Nostr profile
                      </div>
                    </div>
                  {:else if profileLud16}
                    <div
                      class="p-3 rounded-lg mb-3"
                      style="background-color: rgba(245, 158, 11, 0.1); border: 1px solid rgba(245, 158, 11, 0.3);"
                    >
                      <div class="text-sm" style="color: var(--color-text-primary);">
                        <div class="flex items-center gap-2 mb-1">
                          <WarningIcon size={16} class="text-amber-500" />
                          <span class="font-medium"
                            >Profile uses a different address:</span
                          >
                        </div>
                        <div class="text-caption font-mono text-xs ml-6">
                          {profileLud16}
                        </div>
                      </div>
                    </div>
                  {:else}
                    <div
                      class="p-3 rounded-lg mb-3"
                      style="background-color: rgba(245, 158, 11, 0.1); border: 1px solid rgba(245, 158, 11, 0.3);"
                    >
                      <div
                        class="text-sm flex items-center gap-2"
                        style="color: var(--color-text-primary);"
                      >
                        <WarningIcon size={16} class="text-amber-500" />
                        No lightning address in your Nostr profile yet
                      </div>
                    </div>
                  {/if}
    
                  {#if !isNwcSynced && wallet.active}
                    <button
                      class="flex items-center gap-2 px-3 py-2 rounded-lg text-sm transition-colors cursor-pointer bg-action hover:bg-action-hover text-on-action"
                      on:click={() => (showNwcSyncConfirmModal = true)}
                    >
                      <UserCirclePlusIcon size={16} />
                      Sync to Profile
                    </button>
                  {:else if !isNwcSynced}
                    <p class="text-xs text-caption">
                      Activate this wallet to sync the lightning address.
                    </p>
                  {/if}
                {/if}
              </div>
            {:else}
              <div>
                <p class="text-sm text-caption">
                  No lightning address found in the NWC connection string.
                </p>
              </div>
            {/if}
          {/if}
        {/if}
      </div>
    {/if}
  {/if}

  <!-- Adding a wallet, which is also what someone without one sees -->
  {#if showPicker}
    <WalletBar
      title={addStep === 'phrase'
        ? 'Recovery phrase'
        : addStep === 'nwc'
          ? 'Connect with NWC'
          : hasAnyWallet
            ? 'Add a wallet'
            : 'Set up a wallet'}
      back={addStep ? 'adding a wallet' : hasAnyWallet ? 'wallet' : ''}
      locked={isConnecting}
      on:back={backFromPicker}
      on:close={closeWalletModal}
    />
    <div class="wallet-scroll picker-view">
      {#if addStep === 'phrase'}
        <p class="wallet-hint">The 12 or 24 words you wrote down for your Spark wallet.</p>
        <textarea
          class="w-full p-3 rounded-lg mb-3 input"
          rows="4"
          placeholder="Your recovery phrase"
          aria-label="Recovery phrase"
          autocapitalize="none"
          autocomplete="off"
          spellcheck="false"
          bind:value={restoreMnemonicInput}
        ></textarea>
        <button
          type="button"
          class="wallet-big-btn main"
          on:click={handleRestoreFromMnemonic}
          disabled={isConnecting || !restoreMnemonicInput.trim()}
        >
          {isConnecting ? 'Restoring...' : 'Restore wallet'}
        </button>
      {:else if addStep === 'nwc'}
        <p class="wallet-hint">Copy the connection string from your wallet app and paste it here.</p>
        <input
          type="text"
          class="w-full p-3 rounded-lg input mb-3"
          placeholder="nostr+walletconnect://..."
          aria-label="Connection string"
          autocomplete="off"
          bind:value={nwcConnectionString}
          on:paste={() => {
            // Clean pasted content immediately
            setTimeout(() => {
              nwcConnectionString = nwcConnectionString.trim().replace(/[\r\n\t]/g, '');
            }, 0);
          }}
        />
        <button
          type="button"
          class="wallet-big-btn main"
          on:click={handleConnectNWC}
          disabled={isConnecting || !nwcConnectionString}
        >
          {isConnecting && !isFindingNwcBackup ? 'Connecting...' : 'Connect'}
        </button>
        {#if encryptionSupported && !foundNwc}
          <button
            type="button"
            class="wallet-big-btn mt-2"
            on:click={handleRestoreNwcFromNostr}
            disabled={isConnecting}
          >
            {#if isFindingNwcBackup}<Spinner size="16px" /> Looking for your backup{:else}Look for a backup{/if}
          </button>
        {/if}
      {:else}
        <WalletAdd
          first={!hasAnyWallet}
          spark={foundSpark}
          nwc={foundNwc}
          looking={isLooking && !isLookingAgain}
          unsure={lookedUnsure}
          hasSpark={hasExistingSparkWallet}
          hasNwc={hasExistingNwcWallet}
          hasBitcoinConnect={$bitcoinConnectEnabled}
          browserWallet={isWeblnAvailable() && !$weblnConnected}
          busy={sparkLoadingMessage ||
            (isFindingNwcBackup ? 'Looking for your backup' : isConnecting ? 'Connecting...' : '')}
          on:restoreSpark={(e) => handleRestoreSpark(e.detail)}
          on:restoreNwc={handleRestoreNwcFromNostr}
          on:again={() => lookForBackups($userPublickey)}
          on:create={handleSparkCreateRequest}
          on:phrase={() => (addStep = 'phrase')}
          on:nwc={() => (addStep = 'nwc')}
          on:bitcoinConnect={handleConnectBitcoinConnect}
          on:browser={handleConnectWebln}
        />
      {/if}
    </div>
  {/if}

  <!-- This portal sits alongside the parent wallet modal at <body> level.
       It must clear Modal.svelte's z-[10000] backdrop. -->
  {#if (revealedMnemonic || revealedConnection) && portalTarget}
    <div use:portal={portalTarget}>
      <div
        class="fixed inset-0 bg-black/50 flex z-[10001] p-4"
        style="display: flex; align-items: center; justify-content: center;"
      >
        <div
          class="rounded-2xl p-6 max-w-md w-full max-h-[90vh] overflow-y-auto"
          style="background-color: var(--color-bg-primary);"
          role="dialog"
          aria-modal="true"
          aria-labelledby="reveal-mnemonic-title"
          use:stackedDialog={{ onEscape: closeRevealMnemonicModal }}
        >
          <h2
            id="reveal-mnemonic-title"
            class="text-xl font-bold mb-4"
            style="color: var(--color-text-primary)"
          >
            {revealedConnection ? 'Connection string' : 'Recovery Phrase'}
          </h2>
          <div
            class="mb-4 p-4 rounded-lg"
            style="background-color: rgba(239, 68, 68, 0.1); color: var(--color-danger);"
          >
            <WarningIcon size={20} class="inline mr-2" />
            {revealedConnection
              ? 'Never share this with anyone. Anyone who has it can spend from your wallet.'
              : 'Never share this phrase with anyone. Anyone with these words can access your funds.'}
          </div>
          <div
            class="relative p-4 rounded-lg mb-4 font-mono text-sm"
            style="background-color: var(--color-input-bg); color: var(--color-text-primary);"
          >
            {#if mnemonicVisible}
              <span class="select-all break-all">{revealedConnection ?? revealedMnemonic}</span>
            {:else}
              <span class="blur-sm select-none break-all" aria-hidden="true">{revealedConnection ?? revealedMnemonic}</span>
            {/if}
            <button
              class="absolute top-3 right-3 p-1 rounded-lg opacity-70 hover:opacity-100 transition-opacity"
              style="color: var(--color-text-primary);"
              on:click={() => (mnemonicVisible = !mnemonicVisible)}
              title={mnemonicVisible ? 'Hide' : 'Reveal'}
              aria-label={mnemonicVisible ? 'Hide' : 'Reveal'}
            >
              {#if mnemonicVisible}
                <EyeSlashIcon size={20} />
              {:else}
                <EyeIcon size={20} />
              {/if}
            </button>
          </div>
          <div class="flex gap-3">
            <button
              class="flex-1 flex items-center justify-center gap-2 px-4 py-2.5 rounded-lg font-medium text-sm transition-colors cursor-pointer hover:bg-white/5"
              style="border: 1px solid var(--color-input-border); color: var(--color-text-primary);"
              on:click={copyRevealedMnemonic}
            >
              <CopyIcon size={16} />
              Copy
            </button>
            <button
              class="flex-1 px-4 py-2.5 rounded-lg font-medium text-sm transition-colors cursor-pointer hover:bg-white/5"
              style="border: 1px solid var(--color-input-border); color: var(--color-text-primary);"
              on:click={closeRevealMnemonicModal}
            >
              Close
            </button>
          </div>
          {#if revealedMnemonic && mnemonicVisible}
            <Button on:click={phraseWrittenDown} class="w-full mt-3">I wrote it down</Button>
          {/if}
        </div>
      </div>
    </div>
  {/if}

  {#if legacyNoticeWalletId && !revealedMnemonic && portalTarget}
    <div use:portal={portalTarget}>
      <div
        class="fixed inset-0 bg-black/50 flex z-[10001] p-4"
        style="display: flex; align-items: center; justify-content: center;"
        data-testid="legacy-backup-notice"
      >
        <div
          class="rounded-2xl p-6 max-w-md w-full"
          style="background-color: var(--color-bg-primary);"
          role="dialog"
          aria-modal="true"
          aria-labelledby="legacy-notice-title"
          aria-describedby="legacy-notice-body"
          use:stackedDialog={{ onEscape: () => (legacyNoticeWalletId = null) }}
        >
          <h2
            id="legacy-notice-title"
            class="text-xl font-bold mb-4"
            style="color: var(--color-text-primary)"
          >
            <WarningIcon size={22} class="inline mr-2 text-amber-500" />
            Save your recovery phrase
          </h2>
          <p id="legacy-notice-body" class="text-sm mb-6" style="color: var(--color-text-secondary)">
            Save your recovery phrase now. This backup may not be readable later.
          </p>
          <div class="flex gap-3">
            <button
              class="flex-1 px-4 py-2.5 rounded-lg font-medium text-sm transition-colors cursor-pointer hover:bg-white/5"
              style="border: 1px solid var(--color-input-border); color: var(--color-text-primary);"
              on:click={() => (legacyNoticeWalletId = null)}
            >
              Not now
            </button>
            <Button on:click={showLegacyNoticePhrase} class="flex-1" data-autofocus>
              Show phrase
            </Button>
          </div>
        </div>
      </div>
    </div>
  {/if}

  <!-- Spark create confirmation modal -->
  {#if showSparkCreateConfirmModal && portalTarget}
    <div use:portal={portalTarget}>
      <div
        class="fixed inset-0 bg-black/50 flex z-[10001] p-4"
        style="display: flex; align-items: center; justify-content: center;"
      >
        <div
          class="rounded-2xl p-6 max-w-sm w-full max-h-[90vh] overflow-y-auto"
          style="background-color: var(--color-bg-primary);"
          role="dialog"
          aria-modal="true"
          aria-labelledby="spark-create-title"
          use:stackedDialog={{ onEscape: () => (showSparkCreateConfirmModal = false) }}
        >
          <h2 id="spark-create-title" class="text-xl font-bold mb-2" style="color: var(--color-text-primary)">
            Create new wallet?
          </h2>
          <p class="text-caption mb-4">
            You have a wallet in your backups. A new one starts empty, and the one you backed up stays there to
            restore later.
          </p>
          <div class="flex flex-col gap-3">
            <Button
              variant="outline"
              on:click={() => (showSparkCreateConfirmModal = false)}
              disabled={isConnecting}
              class="w-full"
            >
              Cancel
            </Button>
            <button
              class="w-full px-4 py-2 rounded-full bg-action hover:bg-action-hover text-on-action font-medium transition-colors cursor-pointer disabled:opacity-50"
              on:click={() => {
                showSparkCreateConfirmModal = false;
                handleCreateSparkWallet();
              }}
              disabled={isConnecting}
            >
              Create New Wallet
            </button>
          </div>
        </div>
      </div>
    </div>
  {/if}

  <!-- Remove Wallet — inline view -->
  {#if dashboardView === 'remove-wallet' && walletToDelete}
    <div class="wallet-scroll remove-wallet-view">
      <p class="text-caption mb-4">
        Are you sure you want to remove
        <strong class="text-primary-color">{walletToDelete.name}</strong>?
      </p>

      {#if walletToDelete.kind === 4 || walletToDelete.kind === 3}
        <!-- Backup warning -->
        <div
          class="flex items-center gap-2 mb-3 pb-3 border-b"
          style="border-color: var(--color-input-border);"
        >
          <WarningIcon size={18} class="text-amber-500 flex-shrink-0" />
          <span class="text-sm text-amber-500">Back up your wallet before removing</span>
        </div>

        <div class="grid gap-2 mb-4">
          {#if walletToDelete.kind === 4}
            <button
              class="flex items-center justify-center gap-2 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors cursor-pointer hover:bg-white/5"
              style="border: 1px solid var(--color-input-border); color: var(--color-text-primary);"
              on:click={handleRevealMnemonic}
            >
              <KeyIcon size={16} class="text-amber-500" />
              Recovery Phrase
            </button>
          {:else}
            <button
              class="flex items-center justify-center gap-2 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors cursor-pointer hover:bg-white/5"
              style="border: 1px solid var(--color-input-border); color: var(--color-text-primary);"
              on:click={() => walletToDelete && handleDownloadNwcBackup(walletToDelete)}
              disabled={isBackingUp}
            >
              <DownloadSimpleIcon size={16} class="text-amber-500" />
              Download
            </button>
          {/if}
          {#if encryptionSupported && !isNip46User}
            <button
              class="flex items-center justify-center gap-2 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors cursor-pointer hover:bg-white/5"
              style="border: 1px solid var(--color-input-border); color: var(--color-text-primary);"
              on:click={() =>
                walletToDelete?.kind === 4
                  ? handleBackupToNostr()
                  : walletToDelete
                    ? handleNwcBackupToNostr(walletToDelete)
                    : undefined}
              disabled={isBackingUp}
            >
              <CloudArrowUpIcon size={16} class="text-amber-500" />
              {isBackingUp ? 'Saving...' : 'Backup to Nostr'}
            </button>
          {/if}
        </div>

        {#if walletToDelete.kind === 3 && (removalBackup === 'other' || removalBackup === 'maybe' || removalBackup === 'unanswered')}
          <p class="text-sm text-caption mb-6">
            {removalBackup === 'other'
              ? 'There is a backup of another NWC wallet on Nostr.'
              : removalBackup === 'maybe'
                ? 'There is an NWC backup on Nostr that may be of another wallet.'
                : "Some relays didn't answer, so there may be a backup of another NWC wallet."} Backing this one up replaces it.
          </p>
        {/if}
        <!-- Only when the backup is known to be of this wallet -->
        {#if walletToDelete.kind === 4 || removalBackup === 'this'}
          <label
            class="flex items-center gap-2 mb-6 cursor-pointer text-sm"
            style="color: var(--color-text-secondary);"
          >
            <input type="checkbox" bind:checked={deleteRelayBackups} class="accent-red-500" />
            Also delete relay backup
          </label>
        {/if}
        <!-- The phrase would be the only way back -->
        {#if phraseIsAll}
          <label
            class="flex items-center gap-2 mb-6 cursor-pointer text-sm"
            style="color: var(--color-text-primary);"
          >
            <input type="checkbox" bind:checked={phraseKept} />
            I saved the recovery phrase. Without it, the money in this wallet is lost.
          </label>
        {/if}
      {:else}
        <p class="text-caption text-sm mb-6">You can reconnect it later.</p>
      {/if}

      <div class="flex gap-3">
        <button
          class="flex-1 px-4 py-2.5 rounded-lg font-medium text-sm transition-colors cursor-pointer hover:bg-white/5"
          style="border: 1px solid var(--color-input-border); color: var(--color-text-primary);"
          on:click={closeOverlayView}
          disabled={isDeletingWallet}
        >
          Cancel
        </button>
        <button
          class="flex-1 px-4 py-2.5 rounded-lg bg-red-500 hover:bg-red-600 text-white font-medium text-sm transition-colors cursor-pointer disabled:opacity-50"
          disabled={isDeletingWallet || (phraseIsAll && !phraseKept)}
          on:click={async () => {
            // Kept: closing the wallet meanwhile clears walletToDelete.
            const wallet = walletToDelete;
            if (wallet) {
              isDeletingWallet = true;
              try {
                let backupNote = '';
                if (deleteRelayBackups && $userPublickey) {
                  try {
                    backupNote = await deleteWalletBackup(wallet);
                  } catch (e) {
                    // Not removed either: without the wallet here, there's no way back to this.
                    errorMessage = getSignerErrorMessage(e, "The backup couldn't be deleted.");
                    return;
                  }
                }
                await handleDisconnectWallet(wallet.id);
                if (backupNote) {
                  successMessage = ''; // shown in the same place
                  errorMessage = backupNote;
                }
                walletToDelete = null;
                deleteRelayBackups = false;
              } finally {
                isDeletingWallet = false;
              }
            }
          }}
        >
          {isDeletingWallet ? 'Removing...' : 'Remove'}
        </button>
      </div>
    </div>
  {/if}

  <!-- Sync Lightning Address to Profile Confirmation Modal (Spark) -->
  {#if showSyncConfirmModal && portalTarget}
    <div use:portal={portalTarget}>
      <div
        class="fixed inset-0 bg-black/50 flex z-[10001] p-4"
        style="display: flex; align-items: center; justify-content: center;"
      >
        <div
          class="rounded-2xl p-6 max-w-sm w-full max-h-[90vh] overflow-y-auto"
          style="background-color: var(--color-bg-primary);"
          role="dialog"
          aria-modal="true"
          aria-labelledby="spark-sync-title"
          use:stackedDialog={{ onEscape: () => !isSyncingProfile && (showSyncConfirmModal = false) }}
        >
          <h2 id="spark-sync-title" class="text-xl font-bold mb-2" style="color: var(--color-text-primary)">
            Sync to Profile
          </h2>
          <p class="text-caption mb-4">
            This will update your Nostr profile (kind 0) to include your lightning address:
          </p>
          <div
            class="p-3 rounded-lg mb-4 font-mono text-sm"
            style="background-color: var(--color-input-bg); color: var(--color-text-primary);"
          >
            {$sparkLightningAddressStore}
          </div>
          <p class="text-caption text-sm mb-6">
            Your profile's <strong>lud16</strong> field will be updated. All other profile fields (name,
            bio, picture, etc.) will be preserved.
          </p>
          <div class="flex gap-3">
            <Button
              on:click={() => (showSyncConfirmModal = false)}
              disabled={isSyncingProfile}
              class="flex-1"
            >
              Cancel
            </Button>
            <button
              class="flex-1 px-4 py-2 rounded-full bg-action hover:bg-action-hover text-on-action font-medium transition-colors cursor-pointer disabled:opacity-50"
              on:click={handleSyncToProfile}
              disabled={isSyncingProfile}
            >
              {isSyncingProfile ? 'Syncing...' : 'Sync'}
            </button>
          </div>
        </div>
      </div>
    </div>
  {/if}

  <!-- Sync NWC Lightning Address to Profile Confirmation Modal -->
  {#if showNwcSyncConfirmModal && portalTarget}
    <div use:portal={portalTarget}>
      <div
        class="fixed inset-0 bg-black/50 flex z-[10001] p-4"
        style="display: flex; align-items: center; justify-content: center;"
      >
        <div
          class="rounded-2xl p-6 max-w-sm w-full max-h-[90vh] overflow-y-auto"
          style="background-color: var(--color-bg-primary);"
          role="dialog"
          aria-modal="true"
          aria-labelledby="nwc-sync-title"
          use:stackedDialog={{ onEscape: () => !isSyncingProfile && (showNwcSyncConfirmModal = false) }}
        >
          <h2 id="nwc-sync-title" class="text-xl font-bold mb-2" style="color: var(--color-text-primary)">
            Sync to Profile
          </h2>
          <p class="text-caption mb-4">
            This will update your Nostr profile (kind 0) to include the lightning address from your
            NWC wallet:
          </p>
          <div
            class="p-3 rounded-lg mb-4 font-mono text-sm"
            style="background-color: var(--color-input-bg); color: var(--color-text-primary);"
          >
            {nwcLud16}
          </div>
          <p class="text-caption text-sm mb-6">
            Your profile's <strong>lud16</strong> field will be updated. All other profile fields (name,
            bio, picture, etc.) will be preserved.
          </p>
          <div class="flex gap-3">
            <Button
              on:click={() => (showNwcSyncConfirmModal = false)}
              disabled={isSyncingProfile}
              class="flex-1"
            >
              Cancel
            </Button>
            <button
              class="flex-1 px-4 py-2 rounded-full bg-action hover:bg-action-hover text-on-action font-medium transition-colors cursor-pointer disabled:opacity-50"
              on:click={handleNwcSyncToProfile}
              disabled={isSyncingProfile}
            >
              {isSyncingProfile ? 'Syncing...' : 'Sync'}
            </button>
          </div>
        </div>
      </div>
    </div>
  {/if}

  <!-- Restore a backup though some relays didn't answer -->
  {#if uncertainNwcBackup && portalTarget}
    <div use:portal={portalTarget}>
      <div
        class="fixed inset-0 bg-black/50 flex z-[10001] p-4"
        style="display: flex; align-items: center; justify-content: center;"
      >
        <div
          class="rounded-2xl p-6 max-w-sm w-full max-h-[90vh] overflow-y-auto"
          style="background-color: var(--color-bg-primary);"
          role="dialog"
          aria-modal="true"
          aria-labelledby="uncertain-backup-title"
          use:stackedDialog={{ onEscape: () => (uncertainNwcBackup = null) }}
        >
          <h2
            id="uncertain-backup-title"
            class="text-xl font-bold mb-2"
            style="color: var(--color-text-primary)"
          >
            Connect this wallet?
          </h2>
          <p class="text-caption mb-6">
            {#if uncertainNwcBackup.checking}
              We found a wallet backup saved by {uncertainNwcBackup.app}. We're still checking
              whether you've deleted it since. If you haven't, it connects on its own.
            {:else}
              We found a wallet backup saved by {uncertainNwcBackup.app}, but some relays didn't answer, so
              we can't tell if you've since deleted it. If you did, choose Cancel. If you're not sure,
              cancel and try again later.
            {/if}
          </p>
          <div class="flex gap-3">
            <Button variant="outline" on:click={() => (uncertainNwcBackup = null)} class="flex-1">
              Cancel
            </Button>
            <button
              class="flex-1 px-4 py-2 rounded-full bg-action hover:bg-action-hover text-on-action font-medium transition-colors cursor-pointer"
              on:click={connectUncertainNwc}
            >
              Connect
            </button>
          </div>
        </div>
      </div>
    </div>
  {/if}

  <!-- Remove Bitcoin Connect Confirmation Modal -->
  <!-- Remove External Wallet confirmation modal removed — Bitcoin
       Connect disconnect now fires directly from the connection card
       (matches the WebLN disconnect flow). -->

  {#if backupToDelete && portalTarget}
    <div use:portal={portalTarget}>
      <div
        class="fixed inset-0 bg-black/50 flex z-[10001] p-4"
        style="display: flex; align-items: center; justify-content: center;"
      >
        <div
          class="rounded-2xl p-6 max-w-sm w-full max-h-[90vh] overflow-y-auto"
          style="background-color: var(--color-bg-primary);"
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-backup-title"
          use:stackedDialog={{ onEscape: () => !isDeletingBackup && (backupToDelete = null) }}
        >
          <h2 id="delete-backup-title" class="text-xl font-bold mb-2" style="color: var(--color-text-primary)">
            Delete this backup?
          </h2>
          <p class="text-caption mb-4">
            {#if backupToDelete.certain || backupToDelete.kind !== 3}
              The backup of {backupToDelete.name} is deleted from Nostr. The wallet stays connected here. Without
              a backup, keep its {backupToDelete.kind === 3 ? 'connection string' : 'recovery phrase'} somewhere
              safe.
            {:else}
              Zap Cooking keeps one NWC backup on Nostr, and it may be of a wallet that isn't connected here.
              If it's deleted, that wallet can't be restored from it.
            {/if}
          </p>
          <div class="flex gap-3">
            <Button variant="outline" on:click={() => (backupToDelete = null)} disabled={isDeletingBackup} class="flex-1">
              Cancel
            </Button>
            <button
              class="flex-1 px-4 py-2 rounded-full bg-red-600 hover:bg-red-700 text-white font-medium transition-colors cursor-pointer disabled:opacity-50"
              on:click={handleDeleteBackup}
              disabled={isDeletingBackup}
            >
              {isDeletingBackup ? 'Deleting...' : 'Delete'}
            </button>
          </div>
        </div>
      </div>
    </div>
  {/if}

  <!-- Delete Lightning Address Confirmation Modal -->
  {#if showDeleteAddressConfirmModal && portalTarget}
    <div use:portal={portalTarget}>
      <div
        class="fixed inset-0 bg-black/50 flex z-[10001] p-4"
        style="display: flex; align-items: center; justify-content: center;"
      >
        <div
          class="rounded-2xl p-6 max-w-sm w-full max-h-[90vh] overflow-y-auto"
          style="background-color: var(--color-bg-primary);"
          role="dialog"
          aria-modal="true"
          aria-labelledby="delete-address-title"
          use:stackedDialog={{ onEscape: () => !isDeletingAddress && (showDeleteAddressConfirmModal = false) }}
        >
          <h2 id="delete-address-title" class="text-xl font-bold mb-2" style="color: var(--color-text-primary)">
            Delete Lightning Address
          </h2>
          <p class="text-caption mb-4">Are you sure you want to delete your lightning address?</p>
          <div
            class="p-3 rounded-lg mb-4 font-mono text-sm"
            style="background-color: var(--color-input-bg); color: var(--color-text-primary);"
          >
            {$sparkLightningAddressStore}
          </div>
          <p class="text-caption text-sm mb-6">
            This will remove the address from your Breez Spark wallet. Payments sent to this address
            will no longer reach you. Your Nostr profile will not be changed.
          </p>
          <div class="flex gap-3">
            <Button
              on:click={() => (showDeleteAddressConfirmModal = false)}
              disabled={isDeletingAddress}
              class="flex-1"
            >
              Cancel
            </Button>
            <button
              class="flex-1 px-4 py-2 rounded-full bg-red-500 hover:bg-red-600 text-white font-medium transition-colors cursor-pointer disabled:opacity-50"
              on:click={handleDeleteLightningAddress}
              disabled={isDeletingAddress}
            >
              {isDeletingAddress ? 'Deleting...' : 'Delete'}
            </button>
          </div>
        </div>
      </div>
    </div>
  {/if}

  <!-- Send Modal -->
  {#if dashboardView === 'send'}
    <div class="wallet-scroll send-view">
      <!-- Not while a payment is on its way: how it ends is said here. -->
      <button
        type="button"
        class="wallet-back"
        on:click={closeOverlayView}
        disabled={isSending || isSendingOnchain}
      >
        <ArrowLeftIcon size={16} weight="bold" /> Activity
      </button>
      <h2 class="wallet-title">Send</h2>

      {#if sendSuccess}
        <div
          class="mb-4 p-4 rounded-lg flex items-center gap-2"
          style="background-color: rgba(34, 197, 94, 0.1); color: var(--color-success);"
        >
          <CheckCircleIcon size={20} />
          <span>{sendSuccess}</span>
        </div>
      {/if}

      {#if sendPending}
        <div
          class="mb-4 p-4 rounded-lg flex items-center gap-2"
          style="background-color: rgba(245, 158, 11, 0.12); color: var(--color-warning);"
          role="status"
        >
          <WarningIcon size={20} />
          <span>{PENDING_MESSAGE}</span>
        </div>
      {/if}

      {#if sendError}
        <div
          class="mb-4 p-4 rounded-lg flex items-center gap-2"
          style="background-color: rgba(239, 68, 68, 0.1); color: var(--color-danger);"
        >
          <WarningIcon size={20} />
          <span>{sendError}</span>
        </div>
      {/if}

      {#if onchainOutcome}
        <div
          class="mb-4 p-4 rounded-lg flex items-center gap-2"
          style={onchainOutcome === 'sent'
            ? 'background-color: rgba(34, 197, 94, 0.1); color: var(--color-success);'
            : 'background-color: rgba(239, 68, 68, 0.1); color: var(--color-danger);'}
          role="status"
        >
          {#if onchainOutcome === 'sent'}
            <CheckCircleIcon size={20} />
            <span>On-chain payment sent!</span>
          {:else}
            <WarningIcon size={20} />
            <span>The on-chain payment failed. You can start a new one.</span>
          {/if}
        </div>
      {/if}

      {#if onchainPending && !isSendingOnchain}
        {#key isDamaged(onchainPending) || onchainPending.startedAt}
          <OnchainPending record={onchainPending} on:settled={handleOnchainSettled} />
        {/key}
      {/if}

      <div class="space-y-4">
        {#if !showOnchainConfirmation}
          <div>
            <label class="block text-sm font-medium mb-2 text-caption">
              {#if $activeWallet?.kind === 4}
                Invoice, Lightning Address, Bitcoin Address, or CLINK Offer
              {:else}
                Invoice, Lightning Address, or CLINK Offer
              {/if}
            </label>
            <textarea
              bind:value={sendInput}
              placeholder={$activeWallet?.kind === 4
                ? 'lnbc..., user@example.com, bc1..., or noffer1...'
                : 'lnbc..., user@example.com, or noffer1...'}
              class="w-full p-3 rounded-lg bg-input border border-input text-primary-color placeholder-caption resize-none focus:outline-none focus:ring-2 focus:ring-amber-500"
              rows="3"
              disabled={isSending || isSendingOnchain || isPreparingOnchain || sendPending}
              on:input={() => {
                // Reset on-chain state when input changes
                sendingMaxBalance = false;
                brantaVerifyTriggered = false;
                rawQrText = '';
                dropOnchainQuote();
              }}
            />
            <button
              type="button"
              class="mt-2 w-full min-h-[44px] px-3 py-2 rounded-lg text-sm font-medium flex items-center justify-center gap-2 transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
              style="background: var(--color-input-bg); color: var(--color-text-secondary); border: 1px solid var(--color-input-border);"
              on:click={startQrCamera}
              disabled={isSending || isSendingOnchain || isPreparingOnchain || sendPending || showQrCamera}
              title="Scan QR code"
              aria-label="Scan QR code"
            >
              <QrCodeIcon size={18} />
              Scan QR code
            </button>
            {#if isBtcAddress && $activeWallet?.kind === 4}
              <div class="mt-1 text-xs text-amber-500 flex items-center gap-1">
                ₿ Bitcoin address detected - on-chain payment
              </div>
            {:else if isNoffer}
              <div class="mt-1 text-xs text-amber-500 flex items-center gap-1">
                <ZapIcon size={12} weight="fill" />
                {#if nofferData}
                  CLINK offer detected{nofferData.pricingType === 'fixed' &&
                  nofferData.price != null
                    ? ` · ${nofferData.price.toLocaleString()} sats`
                    : ''}
                {:else}
                  CLINK offer detected
                {/if}
              </div>
            {/if}
            <div class="mt-1">
              {#if sendInput.trim() && !isNoffer}
                {#if brantaVerifyTriggered}
                  <BrantaBadge paymentString={sendInput.trim()} {rawQrText} />
                {:else}
                  <button
                    type="button"
                    class="flex items-center gap-1.5 text-xs px-2 py-1 rounded-lg border border-input text-caption hover:text-primary-color transition-colors"
                    on:click={() => (brantaVerifyTriggered = true)}
                  >
                    <ShieldCheckIcon size={14} />
                    Verify with Branta
                  </button>
                {/if}
              {/if}
            </div>
            {#if qrScanError}
              <div class="mt-1 text-xs text-[var(--color-danger)] flex items-center gap-1">
                <WarningIcon size={12} />
                {qrScanError}
              </div>
            {/if}
          </div>

          {#if isLightningAddress || isBtcAddress || (isNoffer && nofferNeedsAmount)}
            <div>
              <div class="flex items-center justify-between mb-2">
                <label class="block text-sm font-medium text-caption">Amount (sats)</label>
                {#if isBtcAddress && $activeWallet?.kind === 4 && $walletBalance !== null && $walletBalance > 0}
                  <button
                    type="button"
                    class="text-xs text-primary hover:text-primary font-medium disabled:opacity-50"
                    on:click={() => {
                      sendAmountInput = String(Number($walletBalance));
                      sendingMaxBalance = true;
                      // Reset fee quote when amount changes
                      dropOnchainQuote();
                    }}
                    disabled={isSending || isSendingOnchain || isPreparingOnchain}
                  >
                    Use All ({formatBalance(Number($walletBalance))} sats)
                  </button>
                {/if}
              </div>
              <input
                type="text"
                inputmode="numeric"
                pattern="[0-9]*"
                autocomplete="off"
                bind:value={sendAmountInput}
                placeholder="Enter amount in sats"
                class="w-full p-3 rounded-lg bg-input border border-input text-primary-color placeholder-caption focus:outline-none focus:ring-2 focus:ring-amber-500"
                disabled={isSending || isSendingOnchain || isPreparingOnchain || sendPending}
                on:input={() => {
                  // Digits only: no wheel/spinner changes, no stray zero.
                  sendAmountInput = sanitizeSatsInput(sendAmountInput);
                  // Reset fee quote when amount changes
                  sendingMaxBalance = false;
                  dropOnchainQuote();
                }}
              />
            </div>
          {/if}

          {#if isLightningAddress && !isBtcAddress}
            <div>
              <label class="block text-sm font-medium mb-2 text-caption">Message (optional)</label>
              <input
                type="text"
                bind:value={sendComment}
                placeholder="Add a note to your payment"
                class="w-full p-3 rounded-lg bg-input border border-input text-primary-color placeholder-caption focus:outline-none focus:ring-2 focus:ring-amber-500"
                disabled={isSending || sendPending}
                maxlength="144"
              />
            </div>
            {#if $activeWallet?.kind === 4 && sendAmount > 0}
              <div class="text-sm rounded-lg p-3 bg-input border border-input space-y-1">
                {#if lnurlQuote}
                  <div class="flex justify-between">
                    <span class="text-caption">Recipient gets</span>
                    <span class="text-primary-color">{formatBalance(lnurlQuote.recipientSats)} sats</span>
                  </div>
                  <div class="flex justify-between">
                    <span class="text-caption">Network fee</span>
                    <span class="text-primary-color">+ {formatBalance(lnurlQuote.feeSats)} sats</span>
                  </div>
                  <div class="flex justify-between font-medium">
                    <span class="text-caption">Total</span>
                    <span class="text-primary-color">{formatBalance(lnurlQuote.totalSats)} sats</span>
                  </div>
                {:else if lnurlQuoteError}
                  <div class="text-red-500">{lnurlQuoteError}</div>
                {:else}
                  <div class="text-caption">
                    {lnurlQuoteLoading ? 'Checking the fee…' : 'The fee is added on top of the amount.'}
                  </div>
                {/if}
              </div>
            {/if}
          {/if}
        {/if}

        <!-- On-chain fee selection -->
        {#if isBtcAddress && $activeWallet?.kind === 4}
          {#if onchainPending && !isSendingOnchain}
            <!-- Nothing new until the one above is settled. -->
          {:else if !onchainQuote}
            <button
              class="w-full py-3 px-4 rounded-xl bg-action hover:bg-action-hover disabled:opacity-50 disabled:cursor-not-allowed text-on-action font-medium transition-colors flex items-center justify-center gap-2"
              on:click={handlePrepareOnchainSend}
              disabled={isPreparingOnchain ||
                isSendingOnchain ||
                !!sendSuccess ||
                !sendInput.trim() ||
                sendAmount <= 0}
            >
              {#if isPreparingOnchain}
                <span class="animate-spin"><RefreshIcon size={20} weight="bold" /></span>
                Getting fees...
              {:else}
                Get Fee Quote
              {/if}
            </button>
          {:else if !showOnchainConfirmation}
            <!-- Fee Display (Spark cooperative exits have fixed fees) -->
            <div class="p-3 rounded-lg bg-input">
              {#if sendingMaxBalance}
                <div class="mb-2 text-xs text-amber-500">
                  Using full balance. Network fee is deducted from the amount.
                </div>
                <div class="flex justify-between items-center">
                  <span class="text-caption">Recipient gets</span>
                  <span class="text-primary-color"
                    >{formatBalance(onchainQuote.recipientSats)} sats</span
                  >
                </div>
                <div class="flex justify-between items-center mt-1">
                  <span class="text-caption">Network Fee</span>
                  <span class="text-primary-color"
                    >{formatBalance(onchainQuote.feeQuote.fast.feeSats)} sats</span
                  >
                </div>
                <div
                  class="flex justify-between items-center mt-2 pt-2 border-t"
                  style="border-color: var(--color-input-border);"
                >
                  <span class="font-medium text-primary-color">Total</span>
                  <span class="font-medium text-amber-500"
                    >{formatBalance(onchainTotalSats)} sats</span
                  >
                </div>
              {:else}
                <div class="flex justify-between items-center">
                  <span class="text-caption">Amount</span>
                  <span class="text-primary-color"
                    >{formatBalance(onchainQuote.recipientSats)} sats</span
                  >
                </div>
                <div class="flex justify-between items-center mt-1">
                  <span class="text-caption">Network Fee</span>
                  <span class="text-primary-color"
                    >{formatBalance(onchainQuote.feeQuote.fast.feeSats)} sats</span
                  >
                </div>
                <div
                  class="flex justify-between items-center mt-2 pt-2 border-t"
                  style="border-color: var(--color-input-border);"
                >
                  <span class="font-medium text-primary-color">Total</span>
                  <span class="font-medium text-amber-500"
                    >{formatBalance(onchainTotalSats)} sats</span
                  >
                </div>
              {/if}
            </div>

            <button
              class="w-full py-3 px-4 rounded-xl bg-action hover:bg-action-hover disabled:opacity-50 disabled:cursor-not-allowed text-on-action font-medium transition-colors flex items-center justify-center gap-2"
              on:click={() => (showOnchainConfirmation = true)}
            >
              <ArrowUpIcon size={20} weight="bold" />
              Continue
            </button>
          {:else}
            <!-- Address Verification Step -->
            <div class="space-y-4">
              <!-- Amount display (read-only) -->
              <div class="text-center">
                {#if sendingMaxBalance}
                  <div class="text-3xl font-bold text-amber-500">
                    {formatBalance(onchainQuote.recipientSats)} sats
                  </div>
                  <div class="text-xs text-caption mt-1">
                    Recipient gets (from {formatBalance(onchainTotalSats)} total)
                  </div>
                  <div class="text-sm text-caption mt-1">
                    {formatBalance(onchainQuote.feeQuote.fast.feeSats)} sats fee deducted
                  </div>
                {:else}
                  <div class="text-3xl font-bold text-amber-500">
                    {formatBalance(onchainQuote.recipientSats)} sats
                  </div>
                  <div class="text-sm text-caption mt-1">
                    + {formatBalance(onchainQuote.feeQuote.fast.feeSats)} sats fee
                  </div>
                {/if}
              </div>

              <!-- Segmented address display -->
              <div class="p-4 rounded-lg bg-input">
                <p class="text-xs text-caption mb-2 text-center">Sending to:</p>
                <div
                  class="font-mono text-sm text-primary-color flex flex-wrap justify-center gap-x-2 gap-y-1"
                >
                  {#each formatAddressSegments(onchainQuote.ask.address) as segment, i}
                    <span class={i % 2 === 0 ? 'text-primary-color' : 'text-amber-500'}
                      >{segment}</span
                    >
                  {/each}
                </div>
              </div>

              <!-- Warning text -->
              <div class="text-center">
                <p class="text-sm text-amber-500 font-medium">
                  Bitcoin transactions cannot be reversed. Please verify the address is correct.
                </p>
              </div>

              <div class="flex gap-3">
                <button
                  class="flex-1 py-3 px-4 rounded-xl border border-input text-caption hover:text-primary-color transition-colors"
                  on:click={() => (showOnchainConfirmation = false)}
                  disabled={isSendingOnchain}
                >
                  Back
                </button>
                <button
                  class="flex-1 py-3 px-4 rounded-xl bg-action hover:bg-action-hover disabled:opacity-50 disabled:cursor-not-allowed text-on-action font-medium transition-colors flex items-center justify-center gap-2"
                  on:click={handleSendOnchain}
                  disabled={isSendingOnchain}
                >
                  {#if isSendingOnchain}
                    <span class="animate-spin"><RefreshIcon size={20} weight="bold" /></span>
                    Sending...
                  {:else}
                    Confirm Send
                  {/if}
                </button>
              </div>
            </div>
          {/if}
        {:else}
          <!-- Lightning payment button -->
          {#if $activeWallet?.kind === 4 && $stableBalance.active}
            <div class="p-3 rounded-lg text-xs text-caption" style="background: var(--color-input-bg);">
              This payment may convert USDB to Bitcoin. The final rate and conversion fee are determined by Spark before settlement.
            </div>
          {/if}
          {#if offerToConfirm}
            <div
              class="p-3 rounded-lg text-sm"
              style="background: var(--color-input-bg); color: var(--color-text-primary)"
              role="alert"
              use:showQuestion
            >
              {(nofferData && offerAmountDiffers(nofferData, offerToConfirm)) ??
                `The offer didn't show a price. The invoice is for ${formatOfferSats(offerToConfirm.msats)} sats.`}
              <div class="mt-3">
                <OfferQuestion
                  msats={offerToConfirm.msats}
                  on:cancel={() => (offerToConfirm = null)}
                  on:pay={payAskedOffer}
                />
              </div>
            </div>
          {/if}
          <!-- Pinned to the bottom of the scrolling panel, so it never sits
               below the fold (scrolling down to reach it is how a focused
               amount field used to lose sats). -->
          <div class="send-action-bar">
          <button
            class="w-full py-3 px-4 rounded-xl bg-action hover:bg-action-hover disabled:opacity-50 disabled:cursor-not-allowed text-on-action font-medium transition-colors flex items-center justify-center gap-2"
            on:click={handleSend}
            disabled={isSending ||
              sendPending ||
              !!sendSuccess ||
              !!offerToConfirm ||
              !sendInput.trim() ||
              (isLightningAddress && sendAmount <= 0) ||
              (isNoffer && !nofferData) ||
              (isNoffer && nofferNeedsAmount && sendAmount <= 0)}
          >
            {#if isSending}
              <span class="animate-spin"><RefreshIcon size={20} weight="bold" /></span>
              {isNoffer ? 'Paying offer...' : 'Sending...'}
            {:else}
              <ArrowUpIcon size={20} weight="bold" />
              {isNoffer ? 'Pay Offer' : 'Send Payment'}
            {/if}
          </button>
          </div>
        {/if}
      </div>
    </div>
  {/if}

  <!-- QR camera overlay — portal'd full-screen scanner used by the
       inline send view. Lives outside the send view's flex slot so
       `position: fixed` is relative to the viewport, not the dialog. -->
  {#if showQrCamera && portalTarget}
    <div use:portal={portalTarget}>
      <div class="fixed inset-0 bg-black z-[10001] flex flex-col">
        <div class="flex items-center justify-between p-4">
          <span class="text-white text-sm font-medium">Point camera at QR code</span>
          <button
            type="button"
            class="text-white p-1"
            on:click={stopQrCamera}
            aria-label="Close QR scanner"
          >
            <XIcon size={24} />
          </button>
        </div>
        <div class="flex-1 flex items-center justify-center overflow-hidden">
          <!-- svelte-ignore a11y-media-has-caption -->
          <video bind:this={qrVideoElement} class="w-full h-full object-cover" playsinline />
        </div>
        <div class="p-4 text-center text-white/50 text-sm">Scanning for QR code...</div>
      </div>
    </div>
  {/if}

  <!-- Receive Modal -->
  {#if dashboardView === 'receive'}
    <div class="wallet-scroll receive-view">
      {#if !invoicePaid}
        <button type="button" class="wallet-back" on:click={closeOverlayView}>
        <ArrowLeftIcon size={16} weight="bold" /> Activity
      </button>
      {/if}
      <h2 class="wallet-title">Receive</h2>

      {#if receiveError}
        <div
          class="mb-4 p-4 rounded-lg flex items-center gap-2"
          style="background-color: rgba(239, 68, 68, 0.1); color: var(--color-danger);"
        >
          <WarningIcon size={20} />
          <span>{receiveError}</span>
        </div>
      {/if}

      <!-- Lightning / On-Chain Toggle (only for Spark wallets) -->
      {#if $activeWallet?.kind === 4 && !generatedInvoice && !onchainAddress}
        <div class="flex rounded-lg p-1 mb-4" style="background-color: var(--color-input-bg);">
          <button
            class="flex-1 py-2 px-4 rounded-md text-sm font-medium transition-colors"
            class:bg-action={receiveMode === 'lightning'}
            class:text-on-action={receiveMode === 'lightning'}
            class:text-caption={receiveMode !== 'lightning'}
            on:click={() => (receiveMode = 'lightning')}
          >
            ⚡ Lightning
          </button>
          <button
            class="flex-1 py-2 px-4 rounded-md text-sm font-medium transition-colors flex items-center justify-center gap-1"
            class:bg-action={receiveMode === 'onchain'}
            class:text-on-action={receiveMode === 'onchain'}
            class:text-caption={receiveMode !== 'onchain'}
            on:click={() => {
              receiveMode = 'onchain';
              fetchMempoolFees();
            }}
          >
            <BitcoinIcon size={16} /> On-Chain
          </button>
        </div>
      {/if}

      {#if receiveMode === 'onchain' && $activeWallet?.kind === 4}
        <!-- On-Chain Receive -->
        {#if !onchainAddress}
          <div class="space-y-4 text-center">
            <p class="text-caption text-sm">
              Generate a Bitcoin address to receive on-chain payments. Funds will need to be claimed
              after confirmation.
            </p>

            <!-- Current Network Fees -->
            <div
              class="p-3 rounded-lg text-left"
              style="border: 1px solid var(--color-input-border);"
            >
              <div class="flex items-center justify-between mb-2">
                <span class="text-xs font-medium text-caption">Current Network Fees</span>
                <a
                  href="https://mempool.space"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="text-xs text-amber-500 hover:underline"
                >
                  mempool.space
                </a>
              </div>
              {#if isLoadingMempoolFees}
                <div class="text-xs text-caption">Loading...</div>
              {:else if mempoolFees}
                <div class="grid grid-cols-3 gap-2 text-center">
                  <div>
                    <div class="text-xs text-caption">Fast</div>
                    <div class="text-sm font-medium text-primary-color">
                      {mempoolFees.fastestFee} sat/vB
                    </div>
                    <div class="text-xs text-caption">~10 min</div>
                  </div>
                  <div>
                    <div class="text-xs text-caption">Medium</div>
                    <div class="text-sm font-medium text-primary-color">
                      {mempoolFees.halfHourFee} sat/vB
                    </div>
                    <div class="text-xs text-caption">~30 min</div>
                  </div>
                  <div>
                    <div class="text-xs text-caption">Slow</div>
                    <div class="text-sm font-medium text-primary-color">
                      {mempoolFees.hourFee} sat/vB
                    </div>
                    <div class="text-xs text-caption">~1 hour</div>
                  </div>
                </div>
              {:else}
                <div class="text-xs text-caption">
                  Check <a
                    href="https://mempool.space"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="text-amber-500 hover:underline">mempool.space</a
                  > for current fees
                </div>
              {/if}
            </div>

            <p class="text-caption text-xs">
              On-chain transactions typically take up to 60 minutes for final settlement. The
              sender's fee rate affects confirmation time.
            </p>

            <Button
              on:click={handleGenerateOnchainAddress}
              disabled={isGeneratingOnchainAddress}
              class="w-full"
            >
              {#if isGeneratingOnchainAddress}
                <span class="animate-spin mr-2"><RefreshIcon size={16} weight="bold" /></span
                >
                Generating...
              {:else}
                Generate Bitcoin Address
              {/if}
            </Button>
          </div>
        {:else}
          <!-- Show Bitcoin Address with QR -->
          <div class="space-y-4 text-center">
            <div class="text-sm text-caption mb-2">Send only Bitcoin to this address:</div>

            <!-- QR Code -->
            <div class="qr-wrapper receive-qr mx-auto p-4 rounded-xl bg-white max-w-xs w-full">
              <svg
                class="w-full"
                use:qr={{
                  data: `bitcoin:${onchainAddress}`,
                  shape: 'circle'
                }}
              />
            </div>

            <!-- Branta Verification Badge -->
            <div class="flex justify-center">
              <BrantaBadge
                paymentString={onchainAddress}
                secret={onchainAddressBrantaSecret}
                encryptedDestination={onchainAddressBrantaEncryptedDestination}
              />
            </div>

            <!-- Address (segmented for easier verification) -->
            <div class="p-4 rounded-lg bg-input">
              <p class="text-xs text-caption mb-2 text-center">Bitcoin Address</p>
              <div
                class="font-mono text-sm text-primary-color flex flex-wrap justify-center gap-x-2 gap-y-1"
              >
                {#each formatAddressSegments(onchainAddress) as segment, i}
                  <span class={i % 2 === 0 ? 'text-primary-color' : 'text-amber-500'}
                    >{segment}</span
                  >
                {/each}
              </div>
            </div>

            <!-- Copy Button -->
            <button
              class="w-full py-3 px-4 rounded-xl bg-action hover:bg-action-hover text-on-action font-medium transition-colors flex items-center justify-center gap-2"
              on:click={async () => {
                if (onchainAddress) {
                  await navigator.clipboard.writeText(onchainAddress);
                  successMessage = 'Address copied!';
                }
              }}
            >
              <CopyIcon size={18} />
              Copy Address
            </button>

            <!-- Pending Deposits -->
            {#if unclaimedDeposits.length > 0}
              <div class="mt-4 pt-4 border-t" style="border-color: var(--color-input-border);">
                <div class="text-sm font-medium text-primary-color mb-2">Pending Deposits</div>
                <div class="space-y-2">
                  {#each unclaimedDeposits as deposit}
                    <div class="p-3 rounded-lg bg-input">
                      <div class="flex items-center justify-between">
                        <div>
                          <div class="text-sm font-medium text-primary-color">
                            {formatBalance(deposit.amountSats)} sats
                          </div>
                          <div class="text-xs text-caption font-mono truncate max-w-[150px]">
                            {deposit.txid.slice(0, 8)}...{deposit.txid.slice(-8)}
                          </div>
                        </div>
                        <div class="flex gap-2">
                          <button
                            class="px-3 py-1 rounded-lg bg-action hover:bg-action-hover text-on-action text-sm font-medium transition-colors disabled:opacity-50"
                            on:click={() => handleClaimDeposit(deposit.txid, deposit.vout)}
                            disabled={isClaimingDeposit}
                          >
                            {#if isClaimingDeposit && claimingTxid === deposit.txid}
                              Claiming...
                            {:else}
                              Claim
                            {/if}
                          </button>
                          <button
                            class="px-3 py-1 rounded-lg border border-input hover:bg-input text-caption text-sm font-medium transition-colors disabled:opacity-50"
                            on:click={() => openRefundModal(deposit)}
                            disabled={isClaimingDeposit || isRefunding}
                            title="Refund to external Bitcoin address"
                          >
                            Refund
                          </button>
                        </div>
                      </div>
                      {#if deposit.claimError && deposit.claimError.type !== 'maxDepositClaimFeeExceeded'}
                        <div class="mt-2 text-xs text-[var(--color-danger)] flex items-start gap-1">
                          <WarningIcon size={14} class="flex-shrink-0 mt-0.5" />
                          <span>
                            {#if deposit.claimError.type === 'missingUtxo'}
                              Transaction not yet confirmed. Please wait.
                            {:else}
                              {deposit.claimError.message}
                            {/if}
                          </span>
                        </div>
                      {/if}
                    </div>
                  {/each}
                </div>
              </div>
            {:else if isLoadingDeposits}
              <div class="text-center text-caption text-sm mt-4">Loading deposits...</div>
            {/if}

            <button
              class="w-full py-3 px-4 rounded-xl border border-input hover:bg-input text-primary-color font-medium transition-colors"
              on:click={() => {
                onchainAddress = null;
                onchainAddressBrantaSecret = '';
                onchainAddressBrantaEncryptedDestination = '';
                receiveMode = 'lightning';
              }}
            >
              Done
            </button>
          </div>
        {/if}
      {:else if !generatedInvoice}
        <!-- Lightning Amount Selection -->
        <div class="space-y-4">
          <div>
            <label class="block text-sm font-medium mb-3 text-caption">Select Amount</label>
            <div class="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {#each RECEIVE_PRESETS as preset}
                <button
                  class="min-h-[44px] py-3 px-2 rounded-lg border border-input hover:border-primary hover:bg-primary/10 text-primary-color font-medium transition-colors"
                  on:click={() => handleGenerateInvoice(preset)}
                  disabled={isGeneratingInvoice}
                >
                  {formatAmount(preset)}
                </button>
              {/each}
            </div>
          </div>

          <div class="flex items-center gap-3 text-caption text-sm">
            <div class="flex-1 h-px bg-input"></div>
            <span>or enter custom amount</span>
            <div class="flex-1 h-px bg-input"></div>
          </div>

          <div class="flex flex-col gap-2 sm:flex-row">
            <input
              type="number"
              bind:value={customReceiveAmount}
              placeholder="Custom amount in sats"
              class="flex-1 p-3 rounded-lg bg-input border border-input text-primary-color placeholder-caption focus:outline-none focus:ring-2 focus:ring-amber-500"
              disabled={isGeneratingInvoice}
              min="1"
            />
            <button
              class="min-h-[44px] py-3 px-4 rounded-lg bg-action hover:bg-action-hover disabled:opacity-50 disabled:cursor-not-allowed text-on-action font-medium transition-colors"
              on:click={() => handleGenerateInvoice()}
              disabled={isGeneratingInvoice ||
                !customReceiveAmount ||
                parseInt(customReceiveAmount) <= 0}
            >
              {#if isGeneratingInvoice}
                <span class="animate-spin"><RefreshIcon size={20} weight="bold" /></span>
              {:else}
                Generate
              {/if}
            </button>
          </div>

              {#if $activeWallet?.kind === 3}
            <!-- NWC wallet -->
            {#if nwcLud16}
              <div class="mt-6">
                <div class="flex items-center gap-3 text-caption text-sm mb-4">
                  <div class="flex-1 h-px bg-input"></div>
                  <span>or receive via Lightning Address</span>
                  <div class="flex-1 h-px bg-input"></div>
                </div>

                <div class="p-4 rounded-lg bg-input flex items-center justify-between gap-3">
                  <div class="flex items-center gap-2 min-w-0">
                    <ZapIcon size={20} class="text-amber-500 flex-shrink-0" />
                    <span class="text-primary-color font-mono text-sm truncate">{nwcLud16}</span>
                  </div>
                  <div class="flex items-center gap-1">
                    <button
                      class="flex-shrink-0 p-2 rounded-lg hover:bg-primary/10 transition-colors"
                      on:click={async () => {
                        const wasHidden = showLightningAddressQr !== nwcLud16;
                        if (wasHidden && nwcLud16) {
                          const r = await registerWithBranta(
                            nwcLud16,
                            'NWC Lightning Address',
                            'ln_address'
                          );
                          nwcLud16BrantaSecret = r.secret ?? '';
                          nwcLud16BrantaEncryptedDestination = r.encryptedDestination ?? '';
                          showLightningAddressQr = nwcLud16;
                        } else {
                          showLightningAddressQr = null;
                        }
                      }}
                      title="Show QR code"
                    >
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        width="18"
                        height="18"
                        viewBox="0 0 256 256"
                        class="text-caption hover:text-amber-500"
                        ><path
                          fill="currentColor"
                          d="M104 40H56a16 16 0 0 0-16 16v48a16 16 0 0 0 16 16h48a16 16 0 0 0 16-16V56a16 16 0 0 0-16-16Zm0 64H56V56h48v48Zm0 32H56a16 16 0 0 0-16 16v48a16 16 0 0 0 16 16h48a16 16 0 0 0 16-16v-48a16 16 0 0 0-16-16Zm0 64H56v-48h48v48Zm96-160h-48a16 16 0 0 0-16 16v48a16 16 0 0 0 16 16h48a16 16 0 0 0 16-16V56a16 16 0 0 0-16-16Zm0 64h-48V56h48v48Zm-64 72v-8a8 8 0 0 1 16 0v8a8 8 0 0 1-16 0Zm80-24h-24v-8a8 8 0 0 1 16 0v8h8a8 8 0 0 1 0 16Zm0 48a8 8 0 0 1-8 8h-16v8a8 8 0 0 1-16 0v-16a8 8 0 0 1 8-8h24a8 8 0 0 1 8 8Zm-48 24a8 8 0 0 1-8 8h-8a8 8 0 0 1 0-16h8a8 8 0 0 1 8 8Zm48-48v16a8 8 0 0 1-16 0v-16a8 8 0 0 1 16 0Z"
                        /></svg
                      >
                    </button>
                    <button
                      class="flex-shrink-0 p-2 rounded-lg hover:bg-primary/10 transition-colors"
                      on:click={async () => {
                        const copied = await copyToClipboard(nwcLud16);
                        if (copied) {
                          successMessage = 'Lightning address copied!';
                          setTimeout(() => (successMessage = ''), 2000);
                        }
                      }}
                      title="Copy Lightning address"
                    >
                      <CopyIcon size={18} class="text-caption hover:text-amber-500" />
                    </button>
                  </div>
                </div>

                {#if showLightningAddressQr === nwcLud16}
                  <div
                    class="mt-4 p-4 rounded-lg bg-white flex flex-col items-center"
                    style="color: #000000;"
                  >
                    <svg
                      use:qr={{ data: nwcLud16, shape: 'circle' }}
                      class="w-48 sm:w-56 max-w-full h-auto"
                    />
                  </div>
                  <!-- Branta Verification Badge -->
                  <div class="flex justify-center mt-2">
                    <BrantaBadge
                      paymentString={nwcLud16}
                      secret={nwcLud16BrantaSecret}
                      encryptedDestination={nwcLud16BrantaEncryptedDestination}
                    />
                  </div>
                {/if}
              </div>
            {:else}
              <!-- NWC without lud16 - show disclaimer -->
              <div class="mt-6">
                <div class="p-4 rounded-lg bg-input/50 text-center">
                  <InfoIcon size={24} class="text-caption mx-auto mb-2" />
                  <p class="text-sm text-caption">
                    Your NWC connection doesn't include a Lightning address. Generate an invoice
                    above to receive payments.
                  </p>
                </div>
              </div>
            {/if}
          {:else if $activeWallet?.kind === 4}
            <!-- Spark wallet -->
            {#if $sparkLightningAddressStore}
              <div class="mt-6">
                <div class="flex items-center gap-3 text-caption text-sm mb-4">
                  <div class="flex-1 h-px bg-input"></div>
                  <span>or receive via Lightning Address</span>
                  <div class="flex-1 h-px bg-input"></div>
                </div>

                <div class="p-4 rounded-lg bg-input flex items-center justify-between gap-3">
                  <div class="flex items-center gap-2 min-w-0">
                    <ZapIcon size={20} class="text-amber-500 flex-shrink-0" />
                    <span class="text-primary-color font-mono text-sm truncate"
                      >{$sparkLightningAddressStore}</span
                    >
                  </div>
                  <div class="flex items-center gap-1">
                    <button
                      class="flex-shrink-0 p-2 rounded-lg hover:bg-primary/10 transition-colors"
                      on:click={async () => {
                        const wasHidden = showLightningAddressQr !== $sparkLightningAddressStore;
                        if (wasHidden && $sparkLightningAddressStore) {
                          const r = await registerWithBranta(
                            $sparkLightningAddressStore,
                            'Spark Lightning Address',
                            'ln_address'
                          );
                          sparkLightningAddressBrantaSecret = r.secret ?? '';
                          sparkLightningAddressBrantaEncryptedDestination =
                            r.encryptedDestination ?? '';
                          showLightningAddressQr = $sparkLightningAddressStore;
                        } else {
                          showLightningAddressQr = null;
                        }
                      }}
                      title="Show QR code"
                    >
                      <svg
                        xmlns="http://www.w3.org/2000/svg"
                        width="18"
                        height="18"
                        viewBox="0 0 256 256"
                        class="text-caption hover:text-amber-500"
                        ><path
                          fill="currentColor"
                          d="M104 40H56a16 16 0 0 0-16 16v48a16 16 0 0 0 16 16h48a16 16 0 0 0 16-16V56a16 16 0 0 0-16-16Zm0 64H56V56h48v48Zm0 32H56a16 16 0 0 0-16 16v48a16 16 0 0 0 16 16h48a16 16 0 0 0 16-16v-48a16 16 0 0 0-16-16Zm0 64H56v-48h48v48Zm96-160h-48a16 16 0 0 0-16 16v48a16 16 0 0 0 16 16h48a16 16 0 0 0 16-16V56a16 16 0 0 0-16-16Zm0 64h-48V56h48v48Zm-64 72v-8a8 8 0 0 1 16 0v8a8 8 0 0 1-16 0Zm80-24h-24v-8a8 8 0 0 1 16 0v8h8a8 8 0 0 1 0 16Zm0 48a8 8 0 0 1-8 8h-16v8a8 8 0 0 1-16 0v-16a8 8 0 0 1 8-8h24a8 8 0 0 1 8 8Zm-48 24a8 8 0 0 1-8 8h-8a8 8 0 0 1 0-16h8a8 8 0 0 1 8 8Zm48-48v16a8 8 0 0 1-16 0v-16a8 8 0 0 1 16 0Z"
                        /></svg
                      >
                    </button>
                    <button
                      class="flex-shrink-0 p-2 rounded-lg hover:bg-primary/10 transition-colors"
                      on:click={async () => {
                        const copied = await copyToClipboard($sparkLightningAddressStore || '');
                        if (copied) {
                          successMessage = 'Lightning address copied!';
                          setTimeout(() => (successMessage = ''), 2000);
                        }
                      }}
                      title="Copy Lightning address"
                    >
                      <CopyIcon size={18} class="text-caption hover:text-amber-500" />
                    </button>
                  </div>
                </div>

                {#if showLightningAddressQr === $sparkLightningAddressStore}
                  <div
                    class="mt-4 p-4 rounded-lg bg-white flex flex-col items-center"
                    style="color: #000000;"
                  >
                    <svg
                      use:qr={{ data: $sparkLightningAddressStore, shape: 'circle' }}
                      class="w-48 sm:w-56 max-w-full h-auto"
                    />
                  </div>
                  <!-- Branta Verification Badge -->
                  <div class="flex justify-center mt-2">
                    <BrantaBadge
                      paymentString={$sparkLightningAddressStore}
                      secret={sparkLightningAddressBrantaSecret}
                      encryptedDestination={sparkLightningAddressBrantaEncryptedDestination}
                    />
                  </div>
                {/if}
              </div>
            {:else}
              <div class="mt-6">
                <p class="text-sm text-caption text-center">
                  Register a Lightning address in your wallet settings to receive payments easily.
                </p>
              </div>
            {/if}
          {/if}
        </div>
      {:else}
        <!-- Invoice Generated - Show QR and copy options -->
        <div class="space-y-4 text-center">
          {#if invoicePaid}
            <!-- Payment received! -->
            <div class="py-8">
              <div
                class="w-20 h-20 mx-auto mb-4 rounded-full bg-green-500/20 flex items-center justify-center"
              >
                <CheckCircleIcon size={48} class="text-[var(--color-success)]" weight="fill" />
              </div>
              <div class="text-xl font-bold text-[var(--color-success)] mb-2">Payment Received!</div>
              <div class="text-lg text-primary-color">
                {formatBalance(receiveAmount)} sats
              </div>
            </div>
          {:else}
            <div class="text-lg font-medium text-primary-color">
              Invoice for {formatBalance(receiveAmount)} sats
            </div>

            <!-- QR Code -->
            {#if generatedInvoice && generatedInvoice.length > 0}
              <div class="qr-wrapper receive-qr mx-auto p-4 rounded-xl bg-white max-w-xs w-full">
                <svg
                  class="w-full"
                  use:qr={{
                    data: generatedInvoice,
                    shape: 'circle'
                  }}
                />
              </div>
              <!-- Branta Verification Badge -->
              <div class="flex justify-center mt-2">
                <BrantaBadge
                  paymentString={generatedInvoice}
                  secret={generatedInvoiceBrantaSecret}
                  encryptedDestination={generatedInvoiceBrantaEncryptedDestination}
                />
              </div>
            {/if}

            {#if openedWith === 'webln'}
              <p class="text-sm text-caption" role="status">
                {watchingInvoice
                  ? 'Waiting for the payment...'
                  : paymentCheck || `Check ${$weblnWalletName || 'your wallet'} to see when it's paid.`}
              </p>
              {#if !watchingInvoice && balanceBefore !== null}
                <button
                  type="button"
                  class="wallet-big-btn"
                  disabled={checkingPayment}
                  on:click={() => checkWeblnPayment(generatedInvoice)}
                >
                  {checkingPayment ? 'Checking...' : 'Check for payment'}
                </button>
              {/if}
            {/if}

            <div class="p-3 rounded-lg bg-input">
              <div class="text-xs text-caption mb-2">Invoice</div>
              <div class="font-mono text-xs text-primary-color break-all max-h-24 overflow-y-auto">
                {generatedInvoice}
              </div>
            </div>

            <div class="flex gap-2">
              <button
                class="flex-1 py-3 px-4 rounded-xl bg-action hover:bg-action-hover text-on-action font-medium transition-colors flex items-center justify-center gap-2"
                on:click={async () => {
                  const copied = await copyToClipboard(generatedInvoice);
                  if (copied) {
                    successMessage = 'Invoice copied!';
                    setTimeout(() => (successMessage = ''), 2000);
                  }
                }}
              >
                <CopyIcon size={20} />
                Copy Invoice
              </button>
              <button
                class="py-3 px-4 rounded-xl border border-input hover:bg-input text-primary-color font-medium transition-colors"
                on:click={() => {
                  showReceiveModal = false;
                  resetReceiveModal();
                }}
              >
                New Invoice
              </button>
            </div>
          {/if}
        </div>
      {/if}
    </div>
  {/if}
</div>

<!-- Wallet Recovery Help Modal -->
<WalletRecoveryHelpModal bind:open={showRecoveryHelpModal} />

<!-- Check Relay Backups Modal -->
<CheckRelayBackupsModal
  bind:open={showCheckRelayBackupsModal}
  pubkey={$userPublickey}
  walletType={checkRelayBackupsWalletType}
/>

<!-- Refund Deposit Modal -->
{#if showRefundModal && refundDeposit_ && portalTarget}
  <div use:portal={portalTarget}>
  <div
    class="fixed inset-0 bg-black/50 flex items-center justify-center z-[10001] p-4"
    on:click|self={() => !isRefunding && (showRefundModal = false)}
    role="presentation"
  >
    <div
      class="rounded-2xl p-6 max-w-md w-full max-h-[90vh] overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="refund-title"
      use:stackedDialog={{ onEscape: () => !isRefunding && (showRefundModal = false) }}
      style="background-color: var(--color-light-bg-secondary, var(--color-bg)); border: 1px solid var(--color-input-border);"
    >
      <h3 id="refund-title" class="text-lg font-semibold text-primary-color mb-4">Refund Deposit</h3>

      <div class="space-y-4">
        <div class="p-3 rounded-lg bg-input">
          <div class="text-sm text-caption">Amount</div>
          <div class="text-lg font-semibold text-primary-color">
            {formatBalance(refundDeposit_.amountSats)} sats
          </div>
          <div class="text-xs text-caption font-mono mt-1">
            {refundDeposit_.txid}
          </div>
        </div>

        <div>
          <label class="block text-sm font-medium text-caption mb-2">
            Destination Bitcoin Address
          </label>
          <input
            type="text"
            bind:value={refundAddress}
            placeholder="bc1q... or 1... or 3..."
            class="w-full px-4 py-3 rounded-xl bg-input border border-input text-primary-color placeholder:text-caption font-mono text-sm"
          />
          <p class="text-xs text-caption mt-1">
            The deposit will be sent to this address minus the network fee.
          </p>
        </div>

        <div>
          <label class="block text-sm font-medium text-caption mb-2"> Fee Rate (sat/vB) </label>
          <input
            type="number"
            bind:value={refundFeeRate}
            min="1"
            max="500"
            class="w-full px-4 py-3 rounded-xl bg-input border border-input text-primary-color"
          />
          {#if refundDeposit_ && refundFeeRate}
            {#await Promise.resolve(refundFeeRate * 200) then estRefundFee}
              <p class="text-xs text-caption mt-1">
                Estimated refund network fee (approx. 200 vB): {formatBalance(estRefundFee)} sats.
              </p>
              {#if estRefundFee > refundDeposit_.amountSats * 0.5}
                <p class="text-xs text-[var(--color-danger)] mt-1">
                  Warning: The estimated network fee is more than 50% of your deposit. Consider
                  using a lower fee rate.
                </p>
              {/if}
            {/await}
          {/if}
          {#if mempoolFees}
            <div class="flex gap-2 mt-2">
              <button
                type="button"
                class="flex-1 py-1.5 px-2 rounded text-xs border border-input hover:bg-input transition-colors"
                class:bg-action={refundFeeRate === mempoolFees.fastestFee}
                class:text-on-action={refundFeeRate === mempoolFees.fastestFee}
                class:border-amber-500={refundFeeRate === mempoolFees.fastestFee}
                on:click={() => (refundFeeRate = mempoolFees?.fastestFee || 10)}
              >
                Fast ({mempoolFees.fastestFee})
              </button>
              <button
                type="button"
                class="flex-1 py-1.5 px-2 rounded text-xs border border-input hover:bg-input transition-colors"
                class:bg-action={refundFeeRate === mempoolFees.halfHourFee}
                class:text-on-action={refundFeeRate === mempoolFees.halfHourFee}
                class:border-amber-500={refundFeeRate === mempoolFees.halfHourFee}
                on:click={() => (refundFeeRate = mempoolFees?.halfHourFee || 5)}
              >
                Medium ({mempoolFees.halfHourFee})
              </button>
              <button
                type="button"
                class="flex-1 py-1.5 px-2 rounded text-xs border border-input hover:bg-input transition-colors"
                class:bg-action={refundFeeRate === mempoolFees.hourFee}
                class:text-on-action={refundFeeRate === mempoolFees.hourFee}
                class:border-amber-500={refundFeeRate === mempoolFees.hourFee}
                on:click={() => (refundFeeRate = mempoolFees?.hourFee || 2)}
              >
                Slow ({mempoolFees.hourFee})
              </button>
            </div>
            <p class="text-xs text-caption mt-1">
              Current rates from <a
                href="https://mempool.space"
                target="_blank"
                rel="noopener noreferrer"
                class="text-amber-500 hover:underline">mempool.space</a
              >
            </p>
          {:else}
            <p class="text-xs text-caption mt-1">
              Higher fee = faster confirmation. Check <a
                href="https://mempool.space"
                target="_blank"
                rel="noopener noreferrer"
                class="text-amber-500 hover:underline">mempool.space</a
              > for current rates.
            </p>
          {/if}
        </div>

        <div class="flex gap-3 pt-2">
          <button
            class="flex-1 py-3 px-4 rounded-xl border border-input hover:bg-input text-primary-color font-medium transition-colors"
            on:click={() => (showRefundModal = false)}
            disabled={isRefunding}
          >
            Cancel
          </button>
          <button
            class="flex-1 py-3 px-4 rounded-xl bg-action hover:bg-action-hover text-on-action font-medium transition-colors disabled:opacity-50"
            on:click={handleRefundDeposit}
            disabled={isRefunding || !refundAddress.trim()}
          >
            {#if isRefunding}
              Refunding...
            {:else}
              Refund
            {/if}
          </button>
        </div>
      </div>
    </div>
  </div>
  </div>
{/if}

<style>
  /* The send view's primary button, pinned to the bottom of the scroll
     container (.wallet-scroll.send-view) with the panel's own background
     behind it; the negative bottom margin lets it sit over the view's
     bottom padding instead of floating above it. */
  .send-action-bar {
    position: sticky;
    bottom: -1.5rem;
    z-index: 1;
    margin-bottom: -1.5rem;
    padding: 0.75rem 0 1.5rem;
    background-color: var(--wallet-bg, var(--color-bg-secondary));
  }
  .wallet-scroll {
    flex: 1 1 0;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 1rem 1.25rem 1.5rem;
  }
  .wallet-scroll.picker-view {
    padding-top: 0.5rem;
  }
  @media (max-width: 400px) {
    .wallet-scroll {
      padding-inline: 0.5rem;
    }
  }
  /* Receive-view QR: a Lightning invoice at error-correction H is a lot of
     modules, and the QR at natural size plus the badge, invoice text, and
     action buttons overflowed the mobile panel — the white card hung past
     the panel edge and the buttons landed under the bottom nav. Cap the
     whole card to the scroll viewport so everything stays inside the panel:
     the QR shrinks (its svg keeps the viewBox aspect), and the leftover
     space goes to the content below. Only needed where the panel is
     height-constrained (mobile inset panel); desktop's 780px dialog fits
     the natural size. */
  .receive-qr {
    max-width: min(16rem, 100%);
  }
  .receive-qr svg {
    width: 100%;
    height: auto;
    aspect-ratio: 1 / 1;
    display: block;
  }
  @media (max-width: 1023.98px) {
    .receive-qr {
      /* 390px phone: panel height ≈ 100dvh - header - nav ≈ 640px.
         Heading (~30) + amount (~28) + QR + badge (~40) + invoice box
         (~120) + buttons (~56) + gaps/padding (~120) — the QR gets what
         remains, capped so the rest of the flow stays visible without
         scrolling under the nav. */
      max-width: min(13.5rem, 100%);
    }
  }
  /* Panel root becomes a flex column filling the modal body so the
     balance frame and inner scroll layout correctly. */
  .wallet-panel-root {
    display: flex;
    flex-direction: column;
    flex: 1 1 0;
    min-height: 0;
    /* In a flex column container, mx-auto on a flex item collapses
       its cross-axis size to its content width. Force full width so
       max-w-2xl actually caps it instead of intrinsic sizing. */
    width: 100%;
  }
  .wallet-caption {
    margin-bottom: 0.625rem;
    font-size: 0.75rem;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--color-caption);
  }
  .wallet-title {
    margin-bottom: 1rem;
    font-size: 1.25rem;
    font-weight: 700;
    color: var(--color-text-primary);
  }
  .wallet-back {
    display: inline-flex;
    align-items: center;
    gap: 0.375rem;
    min-height: 2.25rem;
    margin: -0.25rem 0 0.25rem -0.5rem;
    padding: 0.25rem 0.75rem 0.25rem 0.5rem;
    border-radius: 999px;
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--color-caption);
    cursor: pointer;
  }
  .wallet-back:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .wallet-back:hover:not(:disabled) {
    color: var(--color-text-primary);
    background-color: color-mix(in srgb, var(--color-text-primary) 9%, transparent);
  }
  .wallet-rows {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 0.5rem;
  }
  .wallet-row {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    width: 100%;
    min-height: 3.75rem;
    padding: 0.625rem 0.875rem;
    border: 1px solid var(--color-input-border);
    border-radius: 0.875rem;
    text-align: left;
  }
  .wallet-row.block {
    display: block;
  }
  /* What it unfolds is text to select and copy, so only its top is a button. */
  .wallet-row.unfolds {
    display: block;
    padding: 0;
  }
  .unfold {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    width: 100%;
    min-height: calc(3.75rem - 2px);
    padding: 0.625rem 0.875rem;
    border-radius: calc(0.875rem - 1px);
    text-align: left;
    cursor: pointer;
  }
  .wallet-info {
    padding: 0.125rem 0.875rem 0.875rem;
    font-size: 0.875rem;
    line-height: 1.45;
    color: var(--color-text-primary);
    overflow-wrap: anywhere;
  }
  .wallet-info dt {
    font-size: 0.8125rem;
    color: var(--color-caption);
  }
  .wallet-info dd + dt {
    margin-top: 0.625rem;
  }
  .wallet-info .code {
    font-family: ui-monospace, monospace;
    font-size: 0.8125rem;
  }
  .wallet-info .methods {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem;
    margin-top: 0.25rem;
  }
  .wallet-info .methods span {
    padding: 0.125rem 0.5rem;
    border-radius: 999px;
    font-size: 0.75rem;
    background-color: var(--color-input-bg);
  }
  button.wallet-row {
    cursor: pointer;
  }
  .unfold:disabled,
  button.wallet-row:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }
  .unfold:hover:not(:disabled),
  button.wallet-row:hover:not(:disabled) {
    background-color: color-mix(in srgb, var(--color-text-primary) 6%, transparent);
  }
  .unfold:focus-visible,
  button.wallet-row:focus-visible {
    outline: 2px solid var(--color-primary);
    outline-offset: 1px;
  }
  .wallet-row.backup {
    min-height: 3.25rem;
    margin-bottom: 1.25rem;
    color: var(--color-caption);
  }
  .wallet-row.backup.safe {
    color: var(--color-success);
  }
  .wallet-row.backup.missing {
    border-color: var(--color-primary);
    color: var(--color-primary);
  }
  .wallet-row.danger .wallet-row-name {
    color: var(--color-danger);
  }
  .wallet-row-action {
    flex-shrink: 0;
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--color-text-primary);
    text-decoration: underline;
    text-underline-offset: 0.2rem;
  }
  .wallet-outside {
    padding: 0.25rem 0.25rem 1rem;
    font-size: 0.9375rem;
    line-height: 1.5;
    color: var(--color-caption);
  }
  .extension-payment {
    display: flex;
    gap: 0.625rem;
    margin-bottom: 1rem;
    padding: 0.875rem 1rem;
    border: 1px solid var(--color-input-border);
    border-radius: 0.875rem;
    font-size: 0.9375rem;
    overflow-wrap: anywhere;
    color: var(--color-text-primary);
  }
  .extension-payment button {
    min-height: 2.75rem;
    font-weight: 600;
    color: var(--color-primary);
  }
  .wallet-outside .connected {
    display: inline-block;
    vertical-align: -0.2rem;
    margin-right: 0.25rem;
    color: var(--color-success);
  }
  .wallet-row-name,
  .wallet-row-about {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .wallet-row-name {
    font-size: 0.9375rem;
    font-weight: 600;
    color: var(--color-text-primary);
  }
  .wallet-row-about {
    font-size: 0.8125rem;
    color: var(--color-caption);
  }
  /* The caption gets the whole width, under the name and the action. */
  .wallet-row.explained {
    flex-wrap: wrap;
    row-gap: 0.25rem;
  }
  .wallet-row-caption {
    flex-basis: 100%;
    font-size: 0.8125rem;
    line-height: 1.45;
    color: var(--color-caption);
  }
  .wallet-empty {
    padding: 2.5rem 1rem;
    text-align: center;
    font-size: 0.875rem;
    color: var(--color-caption);
  }
  .wallet-panel-root :global(.wallet-hint) {
    margin-bottom: 1rem;
    font-size: 0.8125rem;
    line-height: 1.45;
    color: var(--color-caption);
  }
  .wallet-panel-root :global(.wallet-btn) {
    flex-shrink: 0;
    min-height: 2.25rem;
    padding: 0.375rem 0.75rem;
    border: 1px solid var(--color-input-border);
    border-radius: 0.625rem;
    font-size: 0.8125rem;
    font-weight: 600;
    color: var(--color-text-primary);
    cursor: pointer;
    transition: background-color 0.15s ease;
  }
  .wallet-panel-root :global(.wallet-btn:hover:not(:disabled)) {
    background-color: color-mix(in srgb, var(--color-text-primary) 9%, transparent);
  }
  .wallet-panel-root :global(.wallet-big-btn) {
    display: flex;
    gap: 0.5rem;
    align-items: center;
    justify-content: center;
    width: 100%;
    min-height: 3rem;
    padding: 0.5rem 1rem;
    border: 1px solid var(--color-input-border);
    border-radius: 0.75rem;
    font-size: 0.9375rem;
    font-weight: 600;
    color: var(--color-text-primary);
    cursor: pointer;
    transition: background-color 0.15s ease;
  }
  .wallet-panel-root :global(.wallet-big-btn:hover:not(:disabled)) {
    background-color: color-mix(in srgb, var(--color-text-primary) 9%, transparent);
  }
  .wallet-panel-root :global(.wallet-big-btn:focus-visible) {
    outline: 2px solid var(--color-primary);
    outline-offset: 1px;
  }
  .wallet-panel-root :global(.wallet-big-btn.main) {
    border-color: transparent;
    background-color: var(--color-action);
    color: var(--color-on-action);
  }
  .wallet-panel-root :global(.wallet-big-btn.main:hover:not(:disabled)) {
    background-color: var(--color-action-hover);
  }
  .wallet-panel-root :global(.wallet-big-btn.danger) {
    color: var(--color-danger);
  }
  .wallet-panel-root :global(.wallet-big-btn:disabled) {
    opacity: 0.5;
    cursor: not-allowed;
  }
  .wallet-panel-root :global(.wallet-btn:disabled) {
    opacity: 0.5;
    cursor: not-allowed;
  }
  /* Gentle pulse on the balance number itself when a refresh is in
     flight — keeps the value readable instead of replacing it with a
     skeleton. */
  :global(.balance-refreshing) {
    animation: balance-refresh-pulse 1.1s ease-in-out infinite;
  }
  @keyframes balance-refresh-pulse {
    0%,
    100% {
      opacity: 0.35;
    }
    50% {
      opacity: 1;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    :global(.balance-refreshing) {
      animation: none;
      opacity: 0.55;
    }
  }

</style>
