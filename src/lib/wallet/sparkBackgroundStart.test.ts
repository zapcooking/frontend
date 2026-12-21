import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

/**
 * The quiet Spark start, with the real scheduler, wallet manager, wallet store
 * and Spark session code. Only the SDK, the signer and storage are faked.
 */

const h = vi.hoisted(() => ({
  connects: [] as string[],
  open: 0,
  balance: 900,
  connectError: null as null | Error,
  holdConnect: null as null | Promise<void>,
  holdSync: null as null | Promise<void>,
  syncError: null as null | Error,
  emit: null as null | ((event: unknown) => void),
  phrases: new Map<string, string>(),
  onLoad: null as null | (() => void),
  toast: vi.fn(),
  /** What the SDK did, in order. */
  sdk: [] as string[],
  openWindow: vi.fn(),
  goto: vi.fn()
}));

vi.mock('$app/environment', () => ({ browser: true, dev: false }));
vi.mock('$lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));
vi.mock('$app/navigation', () => ({ goto: h.goto }));
vi.mock('$lib/lightningService', () => ({ lightningService: { launchPayment: h.openWindow } }));
vi.mock('$lib/toast', () => ({ showToast: h.toast }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndkReady: Promise.resolve(), userPublickey: writable(''), ndk: writable({}) };
});
vi.mock('$lib/auth/requireAuth', async () => {
  const { writable } = await import('svelte/store');
  return { signedIn: writable(false) };
});
vi.mock('$lib/encryptionService', () => ({
  hasEncryptionSupport: () => true,
  getBestEncryptionMethod: () => 'nip44',
  canCreateNostrBackup: () => false,
  getNostrBackupBlocker: () => null
}));
vi.mock('$lib/spark/validateMnemonic', () => ({ validateMnemonic: () => true }));
vi.mock('$lib/spark/storage', () => ({
  hasStoredMnemonic: (pubkey: string) => h.phrases.has(pubkey),
  prepareMnemonic: async (pubkey: string, phrase: string) => () => {
    h.phrases.set(pubkey, phrase);
    return (keep: boolean) => void (keep || h.phrases.delete(pubkey));
  },
  loadMnemonic: async (pubkey: string) => h.phrases.get(pubkey) ?? null,
  readMnemonic: async (pubkey: string) => {
    const mnemonic = h.phrases.get(pubkey);
    return mnemonic ? { mnemonic, record: mnemonic } : null;
  },
  deleteMnemonic: (pubkey: string) => void h.phrases.delete(pubkey),
  hasMnemonic: (pubkey: string) => h.phrases.has(pubkey),
  clearAllSparkWallets: () => h.phrases.clear(),
  hasLegacyMnemonic: () => false,
  migrateLegacyMnemonic: async () => {}
}));
vi.mock('@breeztech/breez-sdk-spark/web', () => ({
  default: async () => {},
  defaultConfig: () => ({}),
  connect: async ({ seed }: { seed: { mnemonic: string } }) => {
    h.connects.push(seed.mnemonic);
    await h.holdConnect;
    if (h.connectError) throw h.connectError;
    h.open += 1;
    h.sdk.push('connected');
    return {
      addEventListener: async (l: { onEvent: (event: unknown) => void }) => {
        h.emit = l.onEvent;
        return 'listener';
      },
      removeEventListener: async () => {},
      disconnect: async () => void (h.open -= 1),
      getInfo: async () => ({ balanceSats: h.balance, tokenBalances: new Map() }),
      getUserSettings: async () => ({}),
      syncWallet: async () => {
        await h.holdSync;
        if (h.syncError) throw h.syncError;
      },
      getLightningAddress: async () => null,
      parse: async () => ({ type: 'bolt11Invoice' }),
      prepareSendPayment: async () => ({ paymentMethod: { type: 'bolt11Invoice' } }),
      sendPayment: async () => {
        h.sdk.push('paid');
        return { payment: { id: 'p1', status: 'completed', paymentType: 'send' } };
      },
      listPayments: async () => ({ payments: [] })
    };
  }
}));

const ALICE = 'a'.repeat(64);
const BOB = 'b'.repeat(64);
const DELAY = 4000;

let nostr: { userPublickey: import('svelte/store').Writable<string> };
let auth: { signedIn: import('svelte/store').Writable<boolean> };
let store: typeof import('./walletStore');
let manager: typeof import('./walletManager');
let spark: typeof import('$lib/spark');
let cleanup: typeof import('$lib/sessionCleanup');
let background: typeof import('./sparkBackgroundStart');
let stop = () => {};

function hold() {
  let release!: () => void;
  const promise = new Promise<void>((r) => (release = r));
  return { promise, release };
}
/** Move the clock, then let the SDK's dynamic imports (real I/O) finish. */
async function tick(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 3; i++) {
    await vi.dynamicImportSettled();
    await new Promise((r) => setImmediate(r));
  }
}

async function loadPage() {
  vi.stubGlobal('document', { readyState: 'complete' });
  h.onLoad?.();
  await tick();
}
function signIn(pubkey: string) {
  auth.signedIn.set(true);
  nostr.userPublickey.set(pubkey);
}
function addWallet(kind: 1 | 3 | 4 = 4, savedBalance: number | null = null) {
  const wallet = store.addWallet(kind, 'wallet', 'data');
  if (savedBalance !== null) store.walletBalance.set(savedBalance);
  return wallet;
}
/** What the layout does on logout. */
function logOut() {
  auth.signedIn.set(false);
  nostr.userPublickey.set('');
  void spark.disconnectWallet();
  store.clearAllWallets();
}

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.stubEnv('VITE_BREEZ_API_KEY', 'key');
  Object.assign(h, {
    connects: [],
    open: 0,
    balance: 900,
    connectError: null,
    holdConnect: null,
    holdSync: null,
    syncError: null,
    emit: null,
    onLoad: null,
    sdk: [],
    phrases: new Map([
      [ALICE, 'alice seed'],
      [BOB, 'bob seed']
    ])
  });
  h.toast.mockClear();
  h.openWindow.mockReset();
  h.goto.mockReset();
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
    key: (i: number) => [...storage.keys()][i] ?? null,
    get length() {
      return storage.size;
    }
  });
  vi.stubGlobal('document', { readyState: 'loading' });
  vi.stubGlobal('window', {
    location: { hostname: 'localhost' },
    addEventListener: (type: string, fn: () => void) => {
      if (type === 'load') h.onLoad = fn;
    }
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  nostr = (await import('$lib/nostr')) as unknown as typeof nostr;
  auth = (await import('$lib/auth/requireAuth')) as unknown as typeof auth;
  // Mocked modules outlive resetModules.
  auth.signedIn.set(false);
  nostr.userPublickey.set('');
  await import('@breeztech/breez-sdk-spark/web');
  store = await import('./walletStore');
  spark = await import('$lib/spark');
  cleanup = await import('$lib/sessionCleanup');
  manager = await import('./walletManager');
  background = await import('./sparkBackgroundStart');
  await tick();
  stop = background.watchForSparkBackgroundStart();
});
afterEach(() => {
  stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('when Spark starts in the background', () => {
  it('waits for the page to load, then a few seconds more', async () => {
    signIn(ALICE);
    addWallet();
    await tick(60_000);
    expect(h.connects).toEqual([]);
    await loadPage();
    await tick(DELAY - 1);
    expect(h.connects).toEqual([]);
    await tick(1);
    expect(h.connects).toEqual(['alice seed']);
    expect(get(store.walletBalance)).toBe(900);
  });

  it('never starts for someone without a Spark wallet', async () => {
    await loadPage();
    await tick(60_000); // signed out
    signIn(ALICE); // no wallet
    await tick(60_000);
    addWallet(3);
    await tick(60_000);
    expect(h.connects).toEqual([]);
  });

  it('never starts for a Spark wallet that is not the active one', async () => {
    signIn(ALICE);
    addWallet(3);
    addWallet(4);
    await loadPage();
    await tick(60_000);
    expect(h.connects).toEqual([]);
  });

  it('waits for the sign-in to settle: a saved pubkey alone has no signer', async () => {
    nostr.userPublickey.set(ALICE);
    addWallet();
    await loadPage();
    await tick(60_000);
    expect(h.connects).toEqual([]);
    auth.signedIn.set(true);
    await tick(DELAY);
    expect(h.connects).toEqual(['alice seed']);
  });

  it('starts for a wallet that appears after sign-in, not at once', async () => {
    await loadPage();
    await manager.initializeWalletManager({ deferSpark: true }); // nothing to restore yet
    signIn(ALICE);
    await tick(10_000);
    addWallet();
    store.walletsDecrypted.update((n) => n + 1);
    await tick(DELAY - 1);
    expect(h.connects).toEqual([]);
    await tick(1);
    expect(h.connects).toEqual(['alice seed']);
  });

  it('shows the synced balance of a wallet a restore already connected', async () => {
    await loadPage();
    signIn(ALICE);
    const sync = hold();
    h.holdSync = sync.promise;
    h.balance = 0;
    await spark.initializeSdk(ALICE, 'alice seed', 'key');
    await manager.connectWallet(4, 'id', 'restore');
    await tick(DELAY);
    h.balance = 4321;
    sync.release();
    await tick();
    expect(h.connects).toHaveLength(1);
    expect(get(store.walletBalance)).toBe(4321);
  });
});

describe('sharing the start', () => {
  it('opening the wallet or paying while it starts uses the same connection', async () => {
    signIn(ALICE);
    addWallet();
    await loadPage();
    await manager.initializeWalletManager({ deferSpark: true });
    const connect = hold();
    h.holdConnect = connect.promise;
    await tick(DELAY);
    const opened = manager.initializeWalletManager({ deferSpark: false });
    const paying = manager.ensurePaymentWalletReady();
    await tick();
    connect.release();
    await opened;
    expect(await paying).toBe(true);
    expect(h.connects).toHaveLength(1);
    expect(h.open).toBe(1);
  });

  describe('paying for Cook+ from the wallet before it has connected', () => {
    /** The real checkout and wallet, with a pretend server. */
    async function checkout() {
      let paid = false;
      vi.stubGlobal('fetch', async (url: string) =>
        url.endsWith('create-lightning-invoice')
          ? Response.json({ invoice: 'lnbc1cook', receiveRequestId: 'req1', amountSats: 500 })
          : Response.json({ success: paid }, { status: paid ? 200 : 402 })
      );
      const { appLightningCheckout } = await import('$lib/membership/appLightningCheckout');
      const page = appLightningCheckout('cook', () => {});
      return {
        page,
        pay: () => page.pay({ period: 'annual', shownSats: 500, description: 'Cook+' }),
        serverSeesIt: () => void (paid = true)
      };
    }

    for (const when of ['before the quiet start', 'during the quiet start'] as const) {
      it(`${when}: connects once, then pays once, with no payment window`, async () => {
        signIn(ALICE);
        addWallet();
        await loadPage();
        await manager.initializeWalletManager({ deferSpark: true });
        const connect = hold();
        h.holdConnect = connect.promise;
        if (when === 'during the quiet start') await tick(DELAY);
        expect(h.connects).toHaveLength(when === 'during the quiet start' ? 1 : 0);

        const { page, pay, serverSeesIt } = await checkout();
        const paying = pay();
        await tick();
        expect(h.connects).toHaveLength(1);
        // The quiet start comes due while the payment is waiting to connect.
        await tick(DELAY);
        expect(h.sdk).toEqual([]);
        expect(get(page).busy).toBe(true);

        connect.release();
        await tick();
        await paying;
        expect(h.sdk).toEqual(['connected', 'paid']);
        expect(h.connects).toEqual(['alice seed']);
        expect(h.open).toBe(1);

        serverSeesIt();
        await tick(3_000);
        expect(h.goto).toHaveBeenCalledTimes(1);
        expect(h.openWindow).not.toHaveBeenCalled();
        expect(h.sdk).toEqual(['connected', 'paid']);
        page.destroy();
      });
    }

    it('offers the payment window when the wallet cannot connect', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      signIn(ALICE);
      addWallet();
      await loadPage();
      await manager.initializeWalletManager({ deferSpark: true });
      h.connectError = new Error('offline');
      const { page, pay } = await checkout();
      const paying = pay();
      await tick();
      await paying;
      expect(h.sdk).toEqual([]);
      expect(get(page)).toMatchObject({ busy: false, offerWindow: true });
      page.destroy();
    });
  });

  it('does nothing when the wallet was already opened', async () => {
    signIn(ALICE);
    addWallet();
    await loadPage();
    await manager.initializeWalletManager({ deferSpark: false });
    await tick(DELAY);
    expect(h.connects).toHaveLength(1);
  });

  it('stays out of the way of a wallet being created or restored', async () => {
    signIn(ALICE);
    addWallet();
    await loadPage();
    const connect = hold();
    h.holdConnect = connect.promise;
    const restoring = spark.initializeSdk(ALICE, 'new seed', 'key');
    await tick(DELAY);
    connect.release();
    expect(await restoring).toBe(true);
    expect(h.connects).toEqual(['new seed']);
  });
});

describe('logout and account switch', () => {
  it('logout before the start cancels it', async () => {
    signIn(ALICE);
    addWallet();
    await loadPage();
    await tick(DELAY - 1);
    logOut();
    await tick(60_000);
    expect(h.connects).toEqual([]);
  });

  it('logout during the start leaves nothing open', async () => {
    signIn(ALICE);
    addWallet();
    await loadPage();
    const connect = hold();
    h.holdConnect = connect.promise;
    await tick(DELAY);
    expect(h.connects).toHaveLength(1);
    logOut();
    connect.release();
    await tick(60_000);
    expect(h.open).toBe(0);
    expect(h.connects).toHaveLength(1);
    expect(get(store.walletBalance)).toBeNull();
    expect(get(spark.walletInitialized)).toBe(false);
  });

  for (const when of ['before', 'during'])
    it(`a switch ${when} the start ends on the new account`, async () => {
      signIn(ALICE);
      addWallet();
      await loadPage();
      const connect = hold();
      h.holdConnect = connect.promise;
      await tick(when === 'before' ? DELAY - 1 : DELAY);
      cleanup.clearAccountDataForUserChange(BOB); // what a different sign-in runs
      nostr.userPublickey.set(BOB);
      addWallet();
      connect.release();
      await tick(DELAY - 1);
      expect(h.connects).not.toContain('bob seed'); // a full wait, not what was left of Alice's
      await tick(1);
      expect(h.connects.at(-1)).toBe('bob seed');
      expect(h.connects).toHaveLength(when === 'before' ? 1 : 2);
      expect(h.open).toBe(1);
    });
});

describe('the balance on screen', () => {
  it('a failed start keeps the saved balance and shows nothing', async () => {
    signIn(ALICE);
    addWallet(4, 777);
    await loadPage();
    h.connectError = new Error('offline');
    const seen: (number | null)[] = [];
    const loading: boolean[] = [];
    store.walletBalance.subscribe((b) => seen.push(b));
    store.walletLoading.subscribe((l) => loading.push(l));
    await manager.initializeWalletManager({ deferSpark: true });
    await tick(60_000);
    expect(h.connects).toHaveLength(1);
    expect(seen).toEqual([777]);
    expect(loading).toEqual([false]);
    expect(h.toast).not.toHaveBeenCalled();
  });

  it('opening the wallet after a failed start tries again', async () => {
    signIn(ALICE);
    addWallet(4, 777);
    await loadPage();
    await manager.initializeWalletManager({ deferSpark: true });
    h.connectError = new Error('offline');
    await tick(DELAY);
    await manager.initializeWalletManager({ deferSpark: false }); // still offline
    h.connectError = null;
    await manager.initializeWalletManager({ deferSpark: false });
    expect(get(spark.walletInitialized)).toBe(true);
    expect(get(store.walletBalance)).toBe(900);
  });

  it('keeps the saved balance until the first sync, then corrects it', async () => {
    signIn(ALICE);
    addWallet(4, 777);
    await loadPage();
    const sync = hold();
    h.holdSync = sync.promise;
    h.balance = 0; // what a fresh SDK reports before it syncs
    await tick(DELAY);
    expect(get(spark.walletInitialized)).toBe(true);
    expect(get(store.walletBalance)).toBe(777);
    h.balance = 1500;
    sync.release();
    await tick();
    expect(get(store.walletBalance)).toBe(1500);
  });

  it('keeps the saved balance when the sync fails', async () => {
    signIn(ALICE);
    addWallet(4, 777);
    await loadPage();
    const sync = hold();
    h.holdSync = sync.promise;
    h.syncError = new Error('offline');
    h.balance = 0;
    await tick(DELAY);
    sync.release();
    await tick(60_000);
    expect(get(store.walletBalance)).toBe(777);
  });

  it('follows a payment that arrives later', async () => {
    signIn(ALICE);
    addWallet();
    await loadPage();
    await tick(DELAY);
    h.balance = 950;
    h.emit?.({ type: 'paymentSucceeded', payment: { id: 'p1' } });
    await tick();
    expect(get(store.walletBalance)).toBe(950);
  });
});
