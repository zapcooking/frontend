import { describe, it, expect, vi, beforeEach } from 'vitest';
import { get } from 'svelte/store';

const m = vi.hoisted(() => ({
  wallets: [] as Array<{ id: number; kind: number; data: string; name: string; active: boolean }>,
  sparkReady: false,
  nwcConnected: false,
  connectSpark: vi.fn(async () => {
    m.sparkReady = true;
    return true;
  }),
  connectNwc: vi.fn(async () => {
    m.nwcConnected = true;
  }),
  refreshSparkBalance: vi.fn(async () => 12345n)
}));

vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndkReady: Promise.resolve(),
    userPublickey: writable('a'.repeat(64)),
    ndk: writable(null)
  };
});

vi.mock('./walletStore', async () => {
  const { writable, derived } = await import('svelte/store');
  const wallets = writable<any[]>([]);
  return {
    wallets: {
      subscribe: (fn: (v: any[]) => void) => {
        fn(m.wallets);
        return wallets.subscribe(() => fn(m.wallets));
      },
      set: (v: any[]) => {
        m.wallets = v;
        wallets.set(v);
      }
    },
    activeWallet: derived(wallets, () => m.wallets.find((w: any) => w.active) ?? null),
    walletBalance: writable(null),
    walletLoading: writable(false),
    walletLastSync: writable(null),
    walletsDecrypted: writable(true),
    walletRestoring: writable(false),
    addWallet: vi.fn(),
    removeWallet: vi.fn(),
    setActiveWallet: vi.fn(),
    getActiveWallet: () => m.wallets.find((w: any) => w.active) ?? null
  };
});

vi.mock('./nwc', () => ({
  connectNwc: m.connectNwc,
  disconnectNwc: vi.fn(),
  getNwcBalance: vi.fn(async () => 0),
  payNwcInvoice: vi.fn(),
  payNwcLightningAddress: vi.fn(),
  isLightningAddress: () => false,
  createNwcInvoice: vi.fn(),
  lookupNwcInvoice: vi.fn(),
  isNwcConnected: () => m.nwcConnected,
  isNwcConnectedTo: () => m.nwcConnected,
  getNwcDisplayName: () => 'nwc',
  getNwcInfo: vi.fn(),
  listNwcTransactions: vi.fn(async () => [])
}));

vi.mock('./webln', () => ({
  canUseWebln: () => false,
  connectWebln: vi.fn(),
  payWeblnInvoice: vi.fn(),
  isWeblnConnected: () => false,
  forgetWeblnBalance: vi.fn()
}));
vi.mock('./payer', () => ({
  payer: { subscribe: (f: (v: string | null) => void) => (f(null), () => {}) },
  payWithWallet: vi.fn(),
  keepPick: vi.fn(),
  settlePayer: vi.fn(),
  startPayer: vi.fn()
}));

vi.mock('$lib/spark', async () => {
  const { writable } = await import('svelte/store');
  return {
    walletBalance: writable(0n),
    walletInitialized: { subscribe: (f: (v: boolean) => void) => (f(m.sparkReady), () => {}) },
    lightningAddress: writable(null),
    connectWallet: m.connectSpark,
    disconnectWallet: vi.fn(),
    listPayments: vi.fn(async () => []),
    refreshBalance: m.refreshSparkBalance,
    receivePayment: vi.fn(),
    recentSparkPayments: writable([]),
    sparkSyncing: writable(false),
    onSparkEvent: vi.fn()
  };
});

vi.mock('$lib/spark/storage', () => ({ hasStoredMnemonic: () => true }));

describe('initializeWalletManager deferSpark option', () => {
  beforeEach(() => {
    vi.resetModules();
    m.connectSpark.mockClear();
    m.connectNwc.mockClear();
    m.refreshSparkBalance.mockClear();
    m.sparkReady = false;
    m.nwcConnected = false;
    m.wallets = [{ id: 1, kind: 4, data: 'spark-id', name: 'Breez Spark', active: true }];
    vi.stubEnv('VITE_BREEZ_API_KEY', 'test-api-key');
  });

  it('skips eager Spark WASM connection when deferSpark is true, then connects on demand', async () => {
    const { initializeWalletManager } = await import('./walletManager');

    await initializeWalletManager({ deferSpark: true });
    expect(m.connectSpark).not.toHaveBeenCalled();

    // User opens wallet modal -> initializeWalletManager({ deferSpark: false })
    await initializeWalletManager({ deferSpark: false });
    expect(m.connectSpark).toHaveBeenCalledTimes(1);
    expect(m.connectSpark).toHaveBeenCalledWith('a'.repeat(64), 'test-api-key');
  });

  it('still restores lightweight NWC wallets when deferSpark is true', async () => {
    m.wallets = [
      { id: 2, kind: 3, data: 'nostr+walletconnect://relay', name: 'NWC', active: true }
    ];
    const { initializeWalletManager } = await import('./walletManager');

    await initializeWalletManager({ deferSpark: true });
    expect(m.connectNwc).toHaveBeenCalledTimes(1);
    expect(m.connectSpark).not.toHaveBeenCalled();
  });

  it('connects Spark and refreshes the balance when asked during startup', async () => {
    const { initializeWalletManager } = await import('./walletManager');
    const { walletBalance } = await import('./walletStore');

    const startup = initializeWalletManager({ deferSpark: true });
    const opened = initializeWalletManager({ deferSpark: false });
    await Promise.all([startup, opened]);

    expect(m.connectSpark).toHaveBeenCalledTimes(1);
    expect(m.refreshSparkBalance).toHaveBeenCalledTimes(1);
    expect(get(walletBalance)).toBe(12345);
  });

  it('keeps the balance on screen while Spark has not synced', async () => {
    m.refreshSparkBalance.mockResolvedValueOnce(null as never);
    const { initializeWalletManager } = await import('./walletManager');
    const { walletBalance } = await import('./walletStore');
    walletBalance.set(500);
    await initializeWalletManager({ deferSpark: false });
    expect(get(walletBalance)).toBe(500);
  });

  it('leaves Spark off when both startup calls defer it', async () => {
    const { initializeWalletManager } = await import('./walletManager');
    await Promise.all([
      initializeWalletManager({ deferSpark: true }),
      initializeWalletManager({ deferSpark: true })
    ]);
    expect(m.connectSpark).not.toHaveBeenCalled();
  });
});
