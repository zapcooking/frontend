import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import type { SparkBackupEntry } from './index';

/**
 * The saved recovery phrase, with the real storage and session code:
 * - logging out must not be followed by a late write that puts it back;
 * - a create or restore that can't connect must not lose the one already saved;
 * - nor may one replace the phrase of a wallet that is connected.
 */

const h = vi.hoisted(() => ({
  holdDecrypt: null as null | Promise<void>,
  holdEncrypt: null as null | Promise<void>,
  holdConnect: null as null | Promise<void>,
  connectError: null as null | Error,
  holdAddress: null as null | Promise<void>,
  source: 'session',
  blocker: null as null | string,
  bad: null as null | string,
  connects: [] as string[],
  open: [] as string[],
  seals: 0
}));

vi.mock('$app/environment', () => ({ browser: true, dev: false }));
vi.mock('$lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));
// "enc:<n>:<pubkey>:<phrase>"; like a real signer, no two ciphertexts match.
vi.mock('$lib/encryptionService', () => ({
  hasEncryptionSupport: () => true,
  getBestEncryptionMethod: () => 'nip44',
  detectEncryptionMethod: () => 'nip44',
  getNostrBackupBlocker: () => h.blocker,
  noteLegacyMigration: vi.fn(),
  encrypt: async (pubkey: string, text: string) => {
    await h.holdEncrypt;
    h.seals += 1;
    return { ciphertext: `enc:${h.seals}:${pubkey}:${text}`, method: 'nip44' };
  },
  decryptWithSource: async (_: string, ciphertext: string) => {
    await h.holdDecrypt;
    return { plaintext: ciphertext.split(':')[3], source: h.source };
  }
}));
vi.mock('$lib/wallet/legacyBackupNotice', () => ({ settleLegacySparkBackup: vi.fn() }));
vi.mock('./backupEventFetch', () => ({ fetchSparkBackupEvents: vi.fn() }));
vi.mock('./validateMnemonic', () => ({ validateMnemonic: (p: string) => p !== h.bad }));
vi.mock('@breeztech/breez-sdk-spark/web', () => ({
  default: async () => {},
  defaultConfig: () => ({}),
  connect: async ({ seed }: { seed: { mnemonic: string } }) => {
    h.connects.push(seed.mnemonic);
    await h.holdConnect;
    if (h.connectError) throw h.connectError;
    h.open.push(seed.mnemonic);
    return {
      addEventListener: async () => 'listener',
      removeEventListener: async () => {},
      disconnect: async () => void h.open.splice(h.open.indexOf(seed.mnemonic), 1),
      getInfo: async () => ({ balanceSats: 1, tokenBalances: new Map() }),
      getUserSettings: async () => ({}),
      syncWallet: async () => ({}),
      getLightningAddress: async () => {
        await h.holdAddress;
        return null;
      }
    };
  }
}));

const ALICE = 'a'.repeat(64);
const OLD = Array(12).fill('old').join(' ');
const NEW = Array(12).fill('new').join(' ');

let spark: typeof import('./index');
let storage: typeof import('./storage');
let disk: Map<string, string>;

function hold() {
  let release!: () => void;
  const promise = new Promise<void>((r) => (release = r));
  return { promise, release };
}
async function settle() {
  for (let i = 0; i < 3; i++) {
    await vi.dynamicImportSettled();
    await new Promise((r) => setTimeout(r, 0));
  }
}
const backup = (phrase: string) =>
  ({ dTag: 'd', createdAt: 1, content: `enc:0:${ALICE}:${phrase}` }) as SparkBackupEntry;
/** What the layout does on logout. */
function logOut() {
  void spark.disconnectWallet();
  spark.clearAllSparkWallets();
}
const phrasesOnDisk = () => [...disk].filter(([k]) => k.startsWith('spark_wallet_'));

/** Every way a phrase gets saved. */
const ways: [string, () => Promise<unknown>][] = [
  ['restoring a Nostr backup', () => spark.restoreSparkBackup(ALICE, 'key', backup(NEW))],
  ['restoring a typed phrase', () => spark.restoreFromMnemonic(ALICE, NEW, 'key')],
  [
    'restoring a backup file',
    () =>
      spark.restoreFromBackup(
        ALICE,
        {
          version: 2,
          type: 'spark-wallet-backup',
          pubkey: ALICE,
          encryptedMnemonic: 'x',
          createdAt: 1
        },
        'key',
        async () => {
          await h.holdDecrypt;
          return NEW;
        }
      )
  ],
  ['creating a wallet', () => spark.createAndConnectWallet(ALICE, 'key')]
];

beforeEach(async () => {
  vi.resetModules();
  Object.assign(h, {
    holdDecrypt: null,
    holdEncrypt: null,
    holdConnect: null,
    holdAddress: null,
    connectError: null,
    source: 'session',
    blocker: null,
    bad: null,
    connects: [],
    open: [],
    seals: 0
  });
  disk = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => disk.get(k) ?? null,
    setItem: (k: string, v: string) => void disk.set(k, v),
    removeItem: (k: string) => void disk.delete(k),
    key: (i: number) => [...disk.keys()][i] ?? null,
    get length() {
      return disk.size;
    }
  });
  vi.stubGlobal('window', { location: { hostname: 'localhost' } });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  spark = await import('./index');
  storage = await import('./storage');
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('logging out', () => {
  async function logOutDuring(gate: 'holdDecrypt' | 'holdEncrypt', run: () => Promise<unknown>) {
    const waiting = hold();
    h[gate] = waiting.promise;
    const result = run().then(
      () => 'finished',
      (e) => e.name
    );
    await settle();
    logOut();
    waiting.release();
    expect(await result).toBe('SparkConnectCancelledError');
    await settle();
    expect(phrasesOnDisk()).toEqual([]);
    expect(h.connects).toEqual([]);
    expect(get(spark.walletInitialized)).toBe(false);
  }

  for (const [name, run] of ways) {
    it(`while ${name}, as the phrase is being encrypted, leaves nothing behind`, () =>
      logOutDuring('holdEncrypt', run));
  }
  for (const [name, run] of ways.filter(([, r]) => r === ways[0][1] || r === ways[2][1])) {
    it(`while ${name}, as the backup is being decrypted, leaves nothing behind`, () =>
      logOutDuring('holdDecrypt', run));
  }

  it('just after a restore connected does not report a restored wallet', async () => {
    const { settleLegacySparkBackup } = await import('$lib/wallet/legacyBackupNotice');
    vi.mocked(settleLegacySparkBackup).mockImplementationOnce(async () => logOut());
    await expect(spark.restoreSparkBackup(ALICE, 'key', backup(NEW))).rejects.toMatchObject({
      name: 'SparkConnectCancelledError'
    });
    expect(phrasesOnDisk()).toEqual([]);
  });

  for (const [name, run] of ways.slice(0, 3)) {
    it(`just after ${name} connected does not report a wallet`, async () => {
      const address = hold();
      h.holdAddress = address.promise;
      const result = run().then(
        () => 'finished',
        (e) => e.name
      );
      await vi.waitFor(() => expect(get(spark.walletInitialized)).toBe(true));
      await settle();
      logOut();
      address.release();
      expect(await result).toBe('SparkConnectCancelledError');
      expect(phrasesOnDisk()).toEqual([]);
    });
  }

  it('has no gap to fall into once a backup file is restored: the phrase comes back with it', async () => {
    const connect = hold();
    h.holdConnect = connect.promise;
    const result = ways[2][1]();
    await vi.waitFor(() => expect(h.connects).toEqual([NEW]));
    // Reading it back from storage would ask the signer, which can wait.
    h.holdDecrypt = new Promise(() => {});
    connect.release();
    expect(await result).toBe(NEW);
  });

  for (const blocker of [null, 'nip46']) {
    it(`while an old phrase is being re-encrypted does not save it again (${blocker ?? 'local'})`, async () => {
      await storage.saveMnemonic(ALICE, OLD);
      h.source = 'legacy';
      h.blocker = blocker;
      for (const gate of ['holdDecrypt', 'holdEncrypt'] as const) {
        const waiting = hold();
        h[gate] = waiting.promise;
        const reading = storage.loadMnemonic(ALICE);
        await settle();
        spark.clearAllSparkWallets();
        waiting.release();
        await reading;
        expect(phrasesOnDisk()).toEqual([]);
        h[gate] = null;
        await storage.saveMnemonic(ALICE, OLD);
      }
    });
  }
});

describe('a create or restore that cannot connect', () => {
  it('keeps the phrase when restoring the same one while a start is failing', async () => {
    await storage.saveMnemonic(ALICE, OLD);
    const connect = hold();
    h.holdConnect = connect.promise;
    const background = spark.connectWallet(ALICE, 'key');
    await settle();
    const restoring = spark.restoreSparkBackup(ALICE, 'key', backup(OLD));
    const failed = expect(restoring).rejects.toThrow('Failed to initialize');
    await settle();
    h.connectError = new Error('offline');
    connect.release();
    expect(await background).toBe(false);
    await failed;
    expect(await storage.loadMnemonic(ALICE)).toBe(OLD);
  });

  for (const [name, run] of ways) {
    it(`${name}: puts back the phrase saved before`, async () => {
      await storage.saveMnemonic(ALICE, OLD);
      const before = phrasesOnDisk();
      h.connectError = new Error('offline');
      await expect(run()).rejects.toThrow('Failed to');
      expect(phrasesOnDisk()).toEqual(before);
    });

    it(`${name}: leaves nothing when there was none`, async () => {
      h.connectError = new Error('offline');
      await expect(run()).rejects.toThrow('Failed to');
      expect(phrasesOnDisk()).toEqual([]);
    });
  }

  it('puts back the older copy kept for a remote signer too', async () => {
    disk.set(`spark_wallet_${ALICE}`, 'record');
    disk.set(`spark_wallet_legacy_${ALICE}`, 'older copy');
    const before = phrasesOnDisk();
    h.connectError = new Error('offline');
    await expect(spark.restoreFromMnemonic(ALICE, NEW, 'key')).rejects.toThrow('Failed to');
    expect(phrasesOnDisk().sort()).toEqual(before.sort());
  });

  describe('two at once', () => {
    const OTHER = Array(12).fill('other').join(' ');
    const failed = (run: Promise<unknown>) =>
      run.then(
        () => 'finished',
        (e) => e.name
      );

    for (const [what, second] of [
      ['different phrases', OTHER],
      ['the same phrase', NEW]
    ]) {
      it(`${what}, neither connects: puts back the one saved before both`, async () => {
        disk.set(`spark_wallet_${ALICE}`, 'record');
        disk.set(`spark_wallet_legacy_${ALICE}`, 'older copy');
        const before = phrasesOnDisk().sort();
        const connect = hold();
        h.holdConnect = connect.promise;
        const one = failed(spark.restoreFromMnemonic(ALICE, NEW, 'key'));
        await settle();
        const two = failed(spark.restoreFromMnemonic(ALICE, second, 'key'));
        await settle();
        h.connectError = new Error('offline');
        connect.release();
        await Promise.all([one, two]);
        expect(phrasesOnDisk().sort()).toEqual(before);
      });
    }

    it('three, none connects: puts back the one saved before all of them', async () => {
      await storage.saveMnemonic(ALICE, OLD);
      const before = phrasesOnDisk();
      const connect = hold();
      h.holdConnect = connect.promise;
      const all = [];
      for (const phrase of [NEW, OTHER, NEW]) {
        all.push(failed(spark.restoreFromMnemonic(ALICE, phrase, 'key')));
        await settle();
      }
      h.connectError = new Error('offline');
      connect.release();
      await Promise.all(all);
      expect(phrasesOnDisk()).toEqual(before);
    });

    it('neither connects and nothing was saved: leaves nothing', async () => {
      const connect = hold();
      h.holdConnect = connect.promise;
      const one = failed(spark.restoreFromMnemonic(ALICE, NEW, 'key'));
      await settle();
      const two = failed(spark.restoreFromMnemonic(ALICE, OTHER, 'key'));
      await settle();
      h.connectError = new Error('offline');
      connect.release();
      await Promise.all([one, two]);
      expect(phrasesOnDisk()).toEqual([]);
    });
  });

  it('puts back a restored phrase that had connected, not the one before it', async () => {
    await storage.saveMnemonic(ALICE, OLD);
    await spark.restoreFromMnemonic(ALICE, NEW, 'key');
    await spark.disconnectWallet();
    h.connectError = new Error('offline');
    await expect(spark.restoreFromMnemonic(ALICE, OLD, 'key')).rejects.toThrow('Failed to');
    expect(await storage.loadMnemonic(ALICE)).toBe(NEW);
  });

  it('keeps a phrase whose restore was cut short but that connected later', async () => {
    await storage.saveMnemonic(ALICE, OLD);
    const connect = hold();
    h.holdConnect = connect.promise;
    const restoring = spark.restoreFromMnemonic(ALICE, NEW, 'key').catch((e) => e.name);
    await settle();
    void spark.disconnectWallet();
    connect.release();
    expect(await restoring).toBe('SparkConnectCancelledError');
    h.holdConnect = null;
    expect(await spark.connectWallet(ALICE, 'key')).toBe(true);
    await spark.disconnectWallet();
    h.connectError = new Error('offline');
    await expect(spark.restoreFromMnemonic(ALICE, OLD, 'key')).rejects.toThrow('Failed to');
    expect(await storage.loadMnemonic(ALICE)).toBe(NEW);
  });

  it('does not undo a phrase saved since', async () => {
    const connect = hold();
    h.holdConnect = connect.promise;
    const restoring = expect(spark.restoreSparkBackup(ALICE, 'key', backup(OLD))).rejects.toThrow(
      'Failed to initialize'
    );
    await settle();
    await storage.saveMnemonic(ALICE, NEW);
    h.connectError = new Error('offline');
    connect.release();
    await restoring;
    expect(await storage.loadMnemonic(ALICE)).toBe(NEW);
  });
});

describe('with a different wallet connected', () => {
  const inUse = 'A different Spark wallet is already connected, so nothing was changed.';
  const outcome = (run: Promise<unknown>) =>
    run.then(
      () => 'finished',
      (e) => e.name
    );

  for (const [name, run] of ways) {
    it(`${name} is refused and changes nothing`, async () => {
      await spark.restoreFromMnemonic(ALICE, OLD, 'key');
      disk.set(`spark_wallet_legacy_${ALICE}`, 'older copy');
      const before = phrasesOnDisk();
      const seals = h.seals;
      await expect(run()).rejects.toThrow(inUse);
      expect(phrasesOnDisk()).toEqual(before);
      expect(h.seals).toBe(seals); // the signer wasn't asked for nothing
      expect(h.connects).toEqual([OLD]);
      expect(h.open).toEqual([OLD]);
      expect(get(spark.walletInitialized)).toBe(true);
      expect(get(spark.sparkLoading)).toBe(false);
    });

    it(`${name} is refused if that one connected while the signer was busy`, async () => {
      const connect = hold();
      h.holdConnect = connect.promise;
      const first = spark.restoreFromMnemonic(ALICE, OLD, 'key');
      await settle();
      const encrypt = hold();
      h.holdEncrypt = encrypt.promise;
      const second = outcome(run());
      await settle();
      connect.release();
      expect(await first).toBe(true);
      disk.set(`spark_wallet_legacy_${ALICE}`, 'older copy');
      const before = phrasesOnDisk();
      encrypt.release();
      expect(await second).toBe('SparkWalletInUseError');
      expect(phrasesOnDisk()).toEqual(before);
      expect(await storage.loadMnemonic(ALICE)).toBe(OLD);
      expect(h.connects).toEqual([OLD]);
      expect(h.open).toEqual([OLD]);
      expect(get(spark.walletInitialized)).toBe(true);
    });
  }

  it('whichever moment the second one saves, only the wallet left connected is reported', async () => {
    const seen = new Set<string>();
    for (let steps = 0; steps < 60; steps++) {
      const connect = hold();
      h.holdConnect = connect.promise;
      const first = outcome(spark.restoreFromMnemonic(ALICE, OLD, 'key'));
      await settle();
      const encrypt = hold();
      h.holdEncrypt = encrypt.promise;
      const second = outcome(spark.restoreFromMnemonic(ALICE, NEW, 'key'));
      await settle();
      connect.release();
      for (let i = 0; i < steps; i++) await Promise.resolve();
      encrypt.release();
      const results = [await first, await second].join(', ');
      seen.add(results);
      const kept = results.startsWith('finished') ? OLD : NEW;
      expect(['finished, SparkWalletInUseError', 'SparkConnectCancelledError, finished']).toContain(
        results
      );
      expect(h.open).toEqual([kept]);
      h.holdDecrypt = h.holdEncrypt = h.holdConnect = null;
      expect(await storage.loadMnemonic(ALICE)).toBe(kept);
      logOut();
      await settle();
    }
    // Both sides of the moment were covered.
    expect(seen.size).toBe(2);
  });

  it('initializeSdk does not report success for a phrase that is not connected', async () => {
    expect(await spark.initializeSdk(ALICE, OLD, 'key')).toBe(true);
    await expect(spark.initializeSdk(ALICE, NEW, 'key')).rejects.toThrow(inUse);
    expect(await spark.initializeSdk(ALICE, `  ${OLD.toUpperCase()} `, 'key')).toBe(true);
    expect(h.connects).toEqual([OLD]);
    expect(h.open).toEqual([OLD]);
  });

  it('initializeSdk never replaces a wallet it has just reported as connected', async () => {
    const seen = new Set<string>();
    for (let steps = 0; steps < 60; steps++) {
      const connect = hold();
      h.holdConnect = connect.promise;
      const first = outcome(spark.initializeSdk(ALICE, OLD, 'key'));
      await settle();
      connect.release();
      for (let i = 0; i < steps; i++) await Promise.resolve();
      const second = outcome(spark.initializeSdk(ALICE, NEW, 'key'));
      const results = [await first, await second].join(', ');
      seen.add(results);
      expect(['finished, SparkWalletInUseError', 'SparkConnectCancelledError, finished']).toContain(
        results
      );
      expect(h.open).toEqual([results.startsWith('finished') ? OLD : NEW]);
      h.holdConnect = null;
      logOut();
      await settle();
    }
    expect(seen.size).toBe(2);
  });

  it('does not refuse another account', async () => {
    await spark.initializeSdk(ALICE, OLD, 'key');
    expect(await spark.initializeSdk('b'.repeat(64), NEW, 'key')).toBe(true);
    expect(h.open).toEqual([NEW]);
  });

  it('accepts the connected phrase typed with capitals and extra spaces', async () => {
    await spark.restoreFromMnemonic(ALICE, OLD, 'key');
    const typed = ` ${OLD.toUpperCase().replace(' ', '  ')} `;
    expect(await spark.restoreFromMnemonic(ALICE, typed, 'key')).toBe(true);
    expect(h.connects).toEqual([OLD]);
  });

  it('a start that was still reading the old phrase uses the restored wallet', async () => {
    await storage.saveMnemonic(ALICE, OLD);
    const reading = hold();
    h.holdDecrypt = reading.promise;
    const background = spark.connectWallet(ALICE, 'key');
    await settle();
    await spark.restoreFromMnemonic(ALICE, NEW, 'key');
    reading.release();
    expect(await background).toBe(true);
    expect(h.open).toEqual([NEW]);
    h.holdDecrypt = null;
    expect(await storage.loadMnemonic(ALICE)).toBe(NEW);
  });

  it('another one can be restored once it is disconnected', async () => {
    await spark.restoreFromMnemonic(ALICE, OLD, 'key');
    await spark.disconnectWallet();
    expect(await spark.restoreFromMnemonic(ALICE, NEW, 'key')).toBe(true);
    expect(h.open).toEqual([NEW]);
  });
});

for (const [name, run] of ways.slice(0, 3)) {
  it(`${name} still works when that wallet is the one connected`, async () => {
    await spark.restoreFromMnemonic(ALICE, NEW, 'key');
    expect(await run()).toBeTruthy();
    expect(h.connects).toEqual([NEW]);
    expect(h.open).toEqual([NEW]);
    expect(await storage.loadMnemonic(ALICE)).toBe(NEW);
  });
}

describe('a saved phrase that is not valid', () => {
  const BAD = Array(12).fill('bad').join(' ');

  /** Start the wallet, and stop while it reads BAD. */
  async function startReading() {
    disk.set(`spark_wallet_${ALICE}`, JSON.stringify({ version: 2, ciphertext: `enc:0:x:${BAD}` }));
    h.bad = BAD;
    const reading = hold();
    h.holdDecrypt = reading.promise;
    const background = spark.connectWallet(ALICE, 'key');
    await settle();
    h.holdDecrypt = null; // only that read waits
    return { background, release: reading.release };
  }

  for (const [source, blocker] of [
    ['session', null],
    ['legacy', null],
    ['legacy', 'nip46']
  ]) {
    it(`is deleted, with its older copy (${source}, ${blocker ?? 'local'})`, async () => {
      // A legacy one is re-saved by the read, so the record isn't the one from before it.
      h.source = source as string;
      h.blocker = blocker;
      const { background, release } = await startReading();
      release();
      expect(await background).toBe(false);
      expect(phrasesOnDisk()).toEqual([]);
      expect(h.connects).toEqual([]);
    });
  }

  it('is deleted when it was saved in the oldest format', async () => {
    const { xchacha20poly1305 } = await import('@noble/ciphers/chacha.js');
    const { sha256 } = await import('@noble/hashes/sha2.js');
    const { bytesToHex, hexToBytes } = await import('@noble/hashes/utils.js');
    const nonce = new Uint8Array(24);
    const sealed = xchacha20poly1305(sha256(hexToBytes(ALICE)), nonce).encrypt(
      new TextEncoder().encode(BAD)
    );
    disk.set(`spark_wallet_${ALICE}`, bytesToHex(nonce) + bytesToHex(sealed));
    h.bad = BAD;
    expect(await spark.connectWallet(ALICE, 'key')).toBe(false);
    expect(h.seals).toBe(1); // it was re-saved first
    expect(phrasesOnDisk()).toEqual([]);
  });

  for (const [name, run] of ways) {
    it(`does not cost the new one: ${name}, still connecting`, async () => {
      const { background, release } = await startReading();
      const connect = hold();
      h.holdConnect = connect.promise;
      const saving = run();
      await settle();
      expect(h.connects).toHaveLength(1);
      disk.set(`spark_wallet_legacy_${ALICE}`, 'older copy');
      const saved = phrasesOnDisk();
      release();
      await settle();
      expect(phrasesOnDisk()).toEqual(saved);
      connect.release();
      expect(await saving).toBeTruthy();
      expect(await background).toBe(true); // it used the new wallet
      expect(phrasesOnDisk()).toEqual(saved);
      expect(h.connects).toHaveLength(1);
      expect(h.open).toEqual(h.connects);
    });

    it(`does not cost the new one: ${name}, already connected`, async () => {
      const { background, release } = await startReading();
      expect(await run()).toBeTruthy();
      const saved = phrasesOnDisk();
      expect(saved).toHaveLength(1);
      release();
      expect(await background).toBe(true);
      expect(phrasesOnDisk()).toEqual(saved);
      expect(h.connects).toHaveLength(1);
      expect(h.open).toEqual(h.connects);
    });
  }

  it('does not cost one saved with no connection in progress, as from another tab', async () => {
    const { background, release } = await startReading();
    await storage.saveMnemonic(ALICE, NEW);
    disk.set(`spark_wallet_legacy_${ALICE}`, 'older copy');
    const saved = phrasesOnDisk();
    release();
    expect(await background).toBe(false);
    expect(phrasesOnDisk()).toEqual(saved);
    expect(h.connects).toEqual([]);
  });
});
