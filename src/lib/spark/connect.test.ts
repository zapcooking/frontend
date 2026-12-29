import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

/**
 * Only one Spark SDK may be open at a time: they all use the same storage.
 * Opening the wallet asks for a connection from two places at once, and a
 * logout or account switch can land while one is connecting.
 */

type FakeSdk = { seed: string; open: boolean; closes: number; balance: () => Promise<number> };

const h = vi.hoisted(() => ({
  sdks: [] as FakeSdk[],
  /** Set to hold connect() until the test lets it finish. */
  holdConnect: null as null | Promise<void>,
  holdClose: null as null | Promise<void>,
  holdBalance: null as null | Promise<void>,
  holdPhrase: null as null | Promise<void>,
  holdSync: null as null | Promise<void>,
  /** Set for a wallet that reports this instead. */
  sats: null as null | number,
  dollars: 0,
  connectError: null as null | Error,
  phraseReads: 0,
  phrases: new Map<string, string>()
}));

vi.mock('$app/environment', () => ({ browser: true, dev: false }));
vi.mock('$lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));
vi.mock('$lib/encryptionService', () => ({
  hasEncryptionSupport: () => true,
  getBestEncryptionMethod: () => 'nip44'
}));
vi.mock('$lib/sessionCleanup', () => ({ onAccountDataReset: vi.fn() }));
vi.mock('$lib/wallet/legacyBackupNotice', () => ({ settleLegacySparkBackup: vi.fn() }));
vi.mock('./validateMnemonic', () => ({ validateMnemonic: () => true }));
vi.mock('./storage', () => ({
  prepareMnemonic: async (pubkey: string, phrase: string) => () => {
    h.phrases.set(pubkey, phrase);
    return (keep: boolean) => void (keep || h.phrases.delete(pubkey));
  },
  readMnemonic: async (pubkey: string) => {
    h.phraseReads += 1;
    await h.holdPhrase;
    const mnemonic = h.phrases.get(pubkey);
    return mnemonic ? { mnemonic, record: mnemonic } : null;
  },
  deleteMnemonic: (pubkey: string) => void h.phrases.delete(pubkey),
  hasMnemonic: () => false,
  clearAllSparkWallets: () => {},
  hasLegacyMnemonic: () => false,
  migrateLegacyMnemonic: async () => {}
}));
vi.mock('@breeztech/breez-sdk-spark/web', () => ({
  default: async () => {},
  defaultConfig: () => ({}),
  connect: async ({ seed }: { seed: { mnemonic: string } }) => {
    if (h.connectError) throw h.connectError;
    const sdk: FakeSdk = {
      seed: seed.mnemonic,
      open: true,
      closes: 0,
      balance: async () => h.sats ?? seed.mnemonic.length
    };
    h.sdks.push(sdk);
    await h.holdConnect;
    return {
      addEventListener: async () => 'listener',
      removeEventListener: async () => {},
      disconnect: async () => {
        sdk.closes += 1;
        await h.holdClose;
        sdk.open = false;
      },
      getInfo: async () => {
        await h.holdBalance;
        return { balanceSats: await sdk.balance(), tokenBalances: h.dollars
            ? new Map([['usdb', { balance: h.dollars, tokenMetadata: { identifier: USDB, decimals: 6 } }]])
            : new Map() };
      },
      getUserSettings: async () => ({}),
      syncWallet: async () => (await h.holdSync, {}),
      getLightningAddress: async () => null
    };
  }
}));

const USDB = 'btkn1xgrvjwey5ngcagvap2dzzvsy4uk8ua9x69k82dwvt5e7ef9drm9qztux87';
const ALICE = 'a'.repeat(64);
const BOB = 'b'.repeat(64);

let spark: typeof import('./index');

function hold() {
  let release!: () => void;
  const promise = new Promise<void>((r) => (release = r));
  return { promise, release };
}
const settle = () => new Promise((r) => setTimeout(r, 0));
const open = () => h.sdks.filter((s: FakeSdk) => s.open).map((s: FakeSdk) => s.seed);
const cancelled = { name: 'SparkConnectCancelledError' };

beforeEach(async () => {
  vi.resetModules();
  Object.assign(h, {
    sdks: [],
    holdConnect: null,
    holdClose: null,
    holdBalance: null,
    holdPhrase: null,
    holdSync: null,
    sats: null,
    dollars: 0,
    connectError: null,
    phraseReads: 0
  });
  h.phrases = new Map([
    [ALICE, 'alice seed'],
    [BOB, 'bob seed']
  ]);
  vi.stubGlobal('window', { location: { hostname: 'localhost' } });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  spark = await import('./index');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('connecting the Spark wallet', () => {
  it('shares one connection between overlapping calls', async () => {
    const connect = hold();
    h.holdConnect = connect.promise;
    const first = spark.initializeSdk(ALICE, 'Alice  seed', 'key');
    await settle();
    const second = spark.initializeSdk(ALICE, 'alice seed', 'key');
    connect.release();
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(h.sdks).toHaveLength(1);
    expect(get(spark.sparkLoading)).toBe(false);
  });

  it('a second caller waits until the wallet is ready, balance included', async () => {
    const balance = hold();
    h.holdBalance = balance.promise;
    const first = spark.initializeSdk(ALICE, 'alice seed', 'key');
    await vi.waitFor(() => expect(get(spark.breezSdk)).not.toBeNull());
    const second = spark.initializeSdk(ALICE, 'alice seed', 'key').then(() => {
      expect(get(spark.walletInitialized)).toBe(true);
      expect(get(spark.walletBalance)).toBe(10n);
    });
    balance.release();
    await Promise.all([first, second]);
    expect(h.sdks).toHaveLength(1);
  });

  it('reads the saved phrase once for overlapping connectWallet calls', async () => {
    const results = await Promise.all([
      spark.connectWallet(ALICE, 'key'),
      spark.connectWallet(ALICE, 'key')
    ]);
    expect(results).toEqual([true, true]);
    expect(h.phraseReads).toBe(1);
    expect(h.sdks).toHaveLength(1);
  });

  it('logout while connecting closes that SDK and leaves nothing behind', async () => {
    const connect = hold();
    h.holdConnect = connect.promise;
    const connecting = expect(spark.connectWallet(ALICE, 'key')).rejects.toMatchObject(cancelled);
    await vi.waitFor(() => expect(h.sdks).toHaveLength(1));
    await spark.disconnectWallet();
    expect(get(spark.sparkLoading)).toBe(false);
    connect.release();
    await connecting;
    expect(open()).toEqual([]);
    expect(h.sdks[0].closes).toBe(1);
    expect(get(spark.breezSdk)).toBeNull();
    expect(get(spark.walletBalance)).toBeNull();
    expect(get(spark.walletInitialized)).toBe(false);
  });

  it('logout after the SDK opened but before it is ready closes it once', async () => {
    const balance = hold();
    h.holdBalance = balance.promise;
    const connecting = expect(spark.connectWallet(ALICE, 'key')).rejects.toMatchObject(cancelled);
    await vi.waitFor(() => expect(get(spark.breezSdk)).not.toBeNull());
    await spark.disconnectWallet();
    balance.release();
    await connecting;
    expect(open()).toEqual([]);
    expect(h.sdks[0].closes).toBe(1);
    expect(get(spark.walletBalance)).toBeNull();
    expect(get(spark.walletInitialized)).toBe(false);
  });

  it('logout while the phrase is being read never connects', async () => {
    const phrase = hold();
    h.holdPhrase = phrase.promise;
    const connecting = expect(spark.connectWallet(ALICE, 'key')).rejects.toMatchObject(cancelled);
    await spark.disconnectWallet();
    phrase.release();
    await connecting;
    expect(h.sdks).toHaveLength(0);
  });

  it('an account switch while connecting ends on the new account, one SDK at a time', async () => {
    const connect = hold();
    h.holdConnect = connect.promise;
    const alice = expect(spark.connectWallet(ALICE, 'key')).rejects.toMatchObject(cancelled);
    await vi.waitFor(() => expect(h.sdks).toHaveLength(1));
    await spark.disconnectWallet();
    const bob = spark.connectWallet(BOB, 'key');
    await settle();
    expect(h.sdks).toHaveLength(1); // Bob waits for Alice's to close
    expect(get(spark.sparkLoading)).toBe(true);
    connect.release();
    await alice;
    expect(get(spark.sparkLoading)).toBe(true);
    expect(await bob).toBe(true);
    expect(open()).toEqual(['bob seed']);
    expect(get(spark.walletInitialized)).toBe(true);
    expect(get(spark.walletBalance)).toBe(8n);
    expect(get(spark.sparkLoading)).toBe(false);
  });

  it('keeps loading when the next account starts as this one finishes connecting', async () => {
    // The first is no longer the connection in progress, so it isn't cancelled.
    let bob: Promise<boolean> | undefined;
    const connect = hold();
    const stop = spark.walletInitialized.subscribe((ready) => {
      if (!ready || bob) return;
      h.holdConnect = connect.promise;
      bob = spark.initializeSdk(BOB, 'bob seed', 'key');
    });
    expect(await spark.initializeSdk(ALICE, 'alice seed', 'key')).toBe(true);
    await settle();
    expect(bob).toBeDefined();
    expect(get(spark.sparkLoading)).toBe(true);
    connect.release();
    expect(await bob).toBe(true);
    expect(get(spark.sparkLoading)).toBe(false);
    stop();
  });

  it('a connection stopped by a logout does not end the loading of what came next', async () => {
    const connect = hold();
    h.holdConnect = connect.promise;
    const alice = expect(spark.initializeSdk(ALICE, 'alice seed', 'key')).rejects.toMatchObject(
      cancelled
    );
    await vi.waitFor(() => expect(h.sdks).toHaveLength(1));
    await spark.disconnectWallet();
    // A restore says it's loading before it has a connection of its own.
    spark.sparkLoading.set(true);
    connect.release();
    await alice;
    expect(get(spark.sparkLoading)).toBe(true);
  });

  it('signing back in to the same account connects again', async () => {
    const connect = hold();
    h.holdConnect = connect.promise;
    const first = expect(spark.connectWallet(ALICE, 'key')).rejects.toMatchObject(cancelled);
    await vi.waitFor(() => expect(h.sdks).toHaveLength(1));
    await spark.disconnectWallet();
    const again = spark.connectWallet(ALICE, 'key');
    connect.release();
    await first;
    expect(await again).toBe(true);
    expect(open()).toEqual(['alice seed']);
  });

  it('a different wallet for the same account replaces the one connecting', async () => {
    const connect = hold();
    h.holdConnect = connect.promise;
    const old = expect(spark.initializeSdk(ALICE, 'old seed', 'key')).rejects.toMatchObject(
      cancelled
    );
    await settle();
    const restored = spark.initializeSdk(ALICE, 'restored seed', 'key');
    connect.release();
    await old;
    expect(await restored).toBe(true);
    expect(open()).toEqual(['restored seed']);
  });

  it('a phrase saved while the old one is being read wins', async () => {
    const phrase = hold();
    const connect = hold();
    h.holdPhrase = phrase.promise;
    h.holdConnect = connect.promise;
    const stored = spark.connectWallet(ALICE, 'key');
    const restored = spark.initializeSdk(ALICE, 'restored seed', 'key');
    phrase.release();
    await settle();
    connect.release();
    expect(await Promise.all([stored, restored])).toEqual([true, true]);
    expect(open()).toEqual(['restored seed']);
    expect(h.sdks).toHaveLength(1);
  });

  it('a slow close does not wipe the wallet that connects after it', async () => {
    await spark.connectWallet(ALICE, 'key');
    const close = hold();
    h.holdClose = close.promise;
    const logout = spark.disconnectWallet();
    const bob = spark.connectWallet(BOB, 'key');
    await settle();
    expect(h.sdks).toHaveLength(1);
    close.release();
    await logout;
    expect(await bob).toBe(true);
    expect(open()).toEqual(['bob seed']);
    expect(get(spark.walletInitialized)).toBe(true);
  });

  it('keeps the saved phrase when creating a wallet is interrupted', async () => {
    const connect = hold();
    h.holdConnect = connect.promise;
    const creating = expect(spark.createAndConnectWallet(ALICE, 'key')).rejects.toMatchObject(
      cancelled
    );
    await vi.waitFor(() => expect(h.sdks).toHaveLength(1));
    const saved = h.phrases.get(ALICE);
    expect(saved).not.toBe('alice seed');
    await spark.disconnectWallet();
    connect.release();
    await creating;
    expect(h.phrases.get(ALICE)).toBe(saved);
  });

  it('returns false when connecting fails, and the next try can succeed', async () => {
    h.connectError = new Error('offline');
    expect(await spark.connectWallet(ALICE, 'key')).toBe(false);
    expect(get(spark.sparkLoading)).toBe(false);
    h.connectError = null;
    expect(await spark.connectWallet(ALICE, 'key')).toBe(true);
    expect(open()).toEqual(['alice seed']);
  });

  it('closes an SDK that finishes connecting after the timeout', async () => {
    vi.useFakeTimers();
    const connect = hold();
    h.holdConnect = connect.promise;
    const result = spark.initializeSdk(ALICE, 'alice seed', 'key');
    await vi.waitFor(() => expect(h.sdks).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(20000);
    expect(await result).toBe(false);
    connect.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(open()).toEqual([]);
  });

  it('an SDK that never closes does not block the next wallet', async () => {
    await spark.connectWallet(ALICE, 'key');
    vi.useFakeTimers();
    h.holdClose = new Promise(() => {});
    void spark.disconnectWallet();
    const bob = spark.connectWallet(BOB, 'key');
    await vi.advanceTimersByTimeAsync(10000);
    expect(await bob).toBe(true);
    expect(get(spark.walletInitialized)).toBe(true);
  });
});

describe('the balance before the first sync', () => {
  it("isn't 0: that is only known once it has synced", async () => {
    const sync = hold();
    Object.assign(h, { sats: 0, holdSync: sync.promise });
    await spark.initializeSdk(ALICE, 'alice seed', 'key');
    expect(get(spark.walletBalance)).toBeNull();
    expect(await spark.refreshBalance()).toBeNull();
    expect(get(spark.stableBalance).unsure).toBe(true);
    sync.release();
    await vi.waitFor(() => expect(get(spark.walletBalance)).toBe(0n));
    await vi.waitFor(() => expect(get(spark.stableBalance).unsure).toBe(false));
  });

  it('is shown when there is something in it, sats or dollars', async () => {
    Object.assign(h, { sats: 21, dollars: 5_000_000, holdSync: hold().promise });
    await spark.initializeSdk(ALICE, 'alice seed', 'key');
    expect(get(spark.walletBalance)).toBe(21n);
    expect(get(spark.stableBalance)).toMatchObject({ balance: 5_000_000n, unsure: false });
  });

  it('starts over with the next wallet', async () => {
    await spark.initializeSdk(ALICE, 'alice seed', 'key');
    await settle();
    await spark.disconnectWallet();
    Object.assign(h, { sats: 0, holdSync: hold().promise });
    await spark.initializeSdk(BOB, 'bob seed', 'key');
    expect(get(spark.walletBalance)).toBeNull();
  });
});
