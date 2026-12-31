/** What the on-chain rules are told by the real wallet code, on a made-up SDK. */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const IDENTITY = '02'.padEnd(66, 'a');
const h = vi.hoisted(() => ({
  log: null as null | { log(entry: { line: string; level: string; instanceId?: string }): void },
  filter: '',
  order: [] as string[],
  lines: [] as { line: string; instanceId?: string }[],
  synced: {} as { lastSyncError?: object; lastSyncedAt?: number },
  payments: [] as { id: string }[],
  pages: [] as object[],
  findError: null as null | Error,
  sent: [] as object[]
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
  prepareMnemonic: async () => () => () => {},
  readMnemonic: async () => ({ mnemonic: 'made up', record: 'made up' }),
  hasMnemonic: () => false,
  clearAllSparkWallets: () => {},
  hasLegacyMnemonic: () => false,
  migrateLegacyMnemonic: async () => {}
}));
vi.mock('@breeztech/breez-sdk-spark/web', () => ({
  default: async () => void h.order.push('init'),
  initLogging: async (log: typeof h.log, filter: string) => {
    h.order.push('logging');
    h.log = log;
    h.filter = filter;
  },
  defaultConfig: () => ({}),
  connect: async () => {
    h.order.push('connect');
    return {
      addEventListener: async () => 'listener',
      removeEventListener: async () => {},
      disconnect: async () => {},
      getInfo: async () => ({
        identityPubkey: IDENTITY,
        balanceSats: 1234,
        tokenBalances: new Map([
          [
            'usd',
            {
              balance: 5n,
              tokenMetadata: {
                identifier: 'btkn1xgrvjwey5ngcagvap2dzzvsy4uk8ua9x69k82dwvt5e7ef9drm9qztux87'
              }
            }
          ]
        ])
      }),
      getUserSettings: async () => ({}),
      getLightningAddress: async () => null,
      syncWallet: async () => {
        for (const { line, instanceId } of h.lines) h.log?.log({ line, level: 'INFO', instanceId });
        return h.synced;
      },
      listPayments: async (request: { offset: number; limit: number }) => {
        h.pages.push(request);
        return { payments: h.payments.slice(request.offset, request.offset + request.limit) };
      },
      getPayment: async ({ paymentId }: { paymentId: string }) => {
        if (h.findError) throw h.findError;
        return { payment: { id: paymentId } };
      },
      parse: async () => ({ type: 'bitcoinAddress' }),
      prepareSendPayment: async () => ({ paymentMethod: { type: 'bitcoinAddress' } }),
      sendPayment: async (request: object) => {
        h.sent.push(request);
        return { payment: { id: 'p' } };
      }
    };
  }
}));

const line = (state = 'wallet: true, wallet_state: true') =>
  `sync_wallet_internal: Wallet sync completed in 1.2s: InternalSyncedEvent { ${state}, lnurl_metadata: true, deposits: true, storage_incoming: None }`;
const now = () => Math.floor(Date.now() / 1000);

let spark: typeof import('./index');
beforeEach(async () => {
  vi.resetModules();
  Object.assign(h, {
    order: [],
    lines: [{ line: line(), instanceId: IDENTITY }],
    synced: { lastSyncedAt: now() + 5 },
    payments: [],
    pages: [],
    findError: null,
    sent: []
  });
  vi.stubGlobal('window', { location: { hostname: 'localhost' } });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  spark = await import('./index');
  await spark.connectWallet('a'.repeat(64), 'made-up');
});

it('the log is set up once, before connecting, for the sync lines only', () => {
  expect(h.order).toEqual(['init', 'logging', 'connect']);
  expect(h.filter).toBe('breez_sdk_spark::sdk::sync=info');
});

it('the installed SDK still writes the line that is looked for', () => {
  const wasm = readFileSync(
    'node_modules/@breeztech/breez-sdk-spark/web/breez_sdk_spark_wasm_bg.wasm'
  );
  for (const text of [
    'sync_wallet_internal: Wallet sync completed in ',
    'InternalSyncedEvent',
    'wallet_state',
    'breez_sdk_spark::sdk::sync'
  ])
    expect(wasm.includes(text), text).toBe(true);
});

describe('a sync counts', () => {
  const counted = async () => (await spark.onchainWallet()).sync();

  it('when the answer is good and the line came', async () => {
    expect(await counted()).toBe(true);
  });

  for (const [name, change] of [
    ['an error in the answer', { synced: { lastSyncedAt: now() + 5, lastSyncError: {} } }],
    ['an old time in the answer', { synced: { lastSyncedAt: now() - 60 } }],
    ['no time in the answer', { synced: {} }],
    ['no line', { lines: [] }],
    [
      'no list or balance',
      { lines: [{ line: line('wallet: true, wallet_state: false'), instanceId: IDENTITY }] }
    ],
    [
      'no wallet',
      { lines: [{ line: line('wallet: false, wallet_state: true'), instanceId: IDENTITY }] }
    ],
    ["another wallet's line", { lines: [{ line: line(), instanceId: 'other' }] }],
    ['a line from no wallet', { lines: [{ line: line() }] }],
    [
      'another line',
      { lines: [{ line: 'wallet: true, wallet_state: true', instanceId: IDENTITY }] }
    ]
  ] as [string, object][])
    it(`not with ${name}`, async () => {
      Object.assign(h, change);
      expect(await counted()).toBe(false);
    });

  it('not with a line from before', async () => {
    const wallet = await spark.onchainWallet();
    h.log!.log({ line: line(), level: 'INFO', instanceId: IDENTITY });
    h.lines = [];
    expect(await wallet.sync()).toBe(false);
  });
});

it('shows and keeps nothing of the log', async () => {
  const { logger } = await import('$lib/logger');
  const shown = [vi.mocked(console.log), ...Object.values(vi.mocked(logger))] as ReturnType<
    typeof vi.fn
  >[];
  for (const f of shown) f.mockClear();
  const set = vi.fn();
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: set, removeItem() {} });
  h.log!.log({ line: 'payment to bc1qprivate', level: 'INFO', instanceId: IDENTITY });
  h.log!.log({ line: line(), level: 'INFO', instanceId: IDENTITY });
  for (const f of [...shown, set]) expect(f).not.toHaveBeenCalled();
});

describe('the wallet', () => {
  it('gives its key and both balances', async () => {
    const wallet = await spark.onchainWallet();
    expect(wallet.identity).toBe(IDENTITY);
    expect(await wallet.balances()).toEqual({ sats: 1234n, usd: 5n });
  });

  it('lists every payment, page by page', async () => {
    h.payments = Array.from({ length: 250 }, (_, i) => ({ id: String(i) }));
    const all = await (await spark.onchainWallet()).paymentsSince(77);
    expect(all).toHaveLength(250);
    expect(h.pages).toHaveLength(3);
    expect(h.pages[0]).toMatchObject({ fromTimestamp: 77 });
  });

  it('knows "not found" from any other error', async () => {
    const wallet = await spark.onchainWallet();
    expect(await wallet.find('k')).toEqual({ id: 'k' });
    h.findError = new Error("Storage error: Payment with id 'k' not found");
    expect(await wallet.find('k')).toBeNull();
    h.findError = new Error('Storage error: database not found');
    await expect(wallet.find('k')).rejects.toThrow('database');
  });

  it('sends with the key', async () => {
    const wallet = await spark.onchainWallet();
    await wallet.send({} as never, 'made-up-key');
    expect(h.sent).toMatchObject([{ idempotencyKey: 'made-up-key' }]);
  });

  it('sends nothing once another one is connected', async () => {
    const wallet = await spark.onchainWallet();
    await spark.disconnectWallet();
    await expect(wallet.send({} as never, 'k')).rejects.toMatchObject({
      message: 'The wallet is not connected'
    });
    expect(h.sent).toEqual([]);
  });
});

it('the other way to pay sends nothing to a Bitcoin address', async () => {
  await expect(spark.sendPayment('bitcoin:bc1qmadeup?amount=1')).rejects.toThrow('Bitcoin address');
  expect(h.sent).toEqual([]);
});
