/**
 * Wallet Module
 *
 * Unified wallet system supporting multiple Lightning wallet types:
 * - Kind 1: WebLN (browser extensions like Alby)
 * - Kind 3: NWC (Nostr Wallet Connect)
 * - Kind 4: Spark (Breez SDK self-custodial)
 */

// Export stores
export {
  type Wallet,
  type WalletKind,
  wallets,
  activeWallet,
  walletBalance,
  walletConnected,
  walletLoading,
  walletLastSync,
  balanceVisible,
  navBalanceVisible,
  getWalletKindName,
  setActiveWallet,
  addWallet,
  removeWallet,
  clearAllWallets,
  getActiveWallet,
  hasWalletKind,
  toggleBalanceVisibility,
  setNavBalanceVisible,
  fingerprintWalletData,
  walletSetupCheckPending
} from './walletStore';

// Auto-restore the last-used wallet from Nostr backups at login
export {
  rememberActiveWallet,
  getLastWalletRecord,
  autoRestoreWalletAtLogin,
  evaluateWalletSetupState,
  walletRestoring
} from './autoRestore';

export { watchForSparkBackgroundStart } from './sparkBackgroundStart';

// Export manager functions
export {
  connectWallet,
  disconnectWallet,
  refreshBalance,
  sendPayment,
  createInvoice,
  isWalletReady,
  getLightningAddress,
  getPaymentHistory,
  initializeWalletManager,
  isWeblnAvailable,
  isValidNwcUrl,
  pendingTransactions,
  addPendingTransaction,
  removePendingTransaction,
  updatePendingTransactionStatus,
  updatePendingTransaction,
  clearPendingTransactions,
  ensurePendingTransactionsLoaded,
  transactionsNeedRefresh,
  signalTransactionsRefresh,
  type Transaction
} from './walletManager';

// Export NWC functions that may be needed directly
export { getNwcInfo } from './nwc';

// Export Bitcoin Connect external wallet state
export {
  bitcoinConnectEnabled,
  enableBitcoinConnect,
  disableBitcoinConnect,
  isBitcoinConnectEnabled
} from './bitcoinConnect';

// Export wallet modal controls
export {
  type WalletView,
  walletModalOpen,
  walletModalView,
  openWallet,
  closeWallet,
  setWalletView,
  isWalletModalOpen
} from './walletModalStore';
