import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * sendPayment reports what the wallet actually did: sent only when the
 * payment completed (Breez status, or a real NWC / WebLN preimage).
 */

const PRE = 'cd'.repeat(32);

const m = vi.hoisted(() => ({
  wallet: null as null | { id: string; kind: number; data: string; name: string; active: boolean },
  sparkReady: false,
  stored: true,
  restoring: false,
  sendZap: vi.fn(),
  payNwcInvoice: vi.fn(),
  payWeblnInvoice: vi.fn(),
  weblnConnected: false,
  nwcConnectedTo: true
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
    wallets,
    activeWallet: derived(wallets, () => m.wallet),
    walletBalance: writable(null),
    walletLoading: writable(false),
    walletLastSync: writable(null),
    walletsDecrypted: writable(true),
    walletRestoring: { subscribe: (f: (v: boolean) => void) => (f(m.restoring), () => {}) },
    addWallet: vi.fn(),
    removeWallet: vi.fn(),
    setActiveWallet: vi.fn(),
    getActiveWallet: () => m.wallet
  };
});
vi.mock('./nwc', () => ({
  connectNwc: vi.fn(),
  disconnectNwc: vi.fn(),
  getNwcBalance: vi.fn(async () => 0),
  payNwcInvoice: m.payNwcInvoice,
  payNwcLightningAddress: vi.fn(),
  isLightningAddress: () => false,
  createNwcInvoice: vi.fn(),
  lookupNwcInvoice: vi.fn(),
  isNwcConnected: () => true,
  isNwcConnectedTo: () => m.nwcConnectedTo,
  getNwcDisplayName: () => 'nwc',
  getNwcInfo: vi.fn(),
  listNwcTransactions: vi.fn(async () => [])
}));
vi.mock('./webln', () => ({
  canUseWebln: () => m.weblnConnected,
  connectWebln: vi.fn(),
  payWeblnInvoice: m.payWeblnInvoice,
  isWeblnConnected: () => m.weblnConnected,
  forgetWeblnBalance: vi.fn()
}));
vi.mock('./payer', () => ({
  payerFellBack: { subscribe: () => () => {} },
  payer: { subscribe: (f: (v: string | null) => void) => (f(m.weblnConnected ? 'webln' : null), () => {}) },
  payWithWallet: vi.fn(),
  keepPick: vi.fn(),
  settlePayer: vi.fn(),
  startPayer: vi.fn()
}));
vi.mock('$lib/spark', async () => {
  const { writable } = await import('svelte/store');
  return {
    walletBalance: writable(0),
    walletInitialized: { subscribe: (f: (v: boolean) => void) => (f(m.sparkReady), () => {}) },
    lightningAddress: writable(null),
    connectWallet: vi.fn(async () => true),
    disconnectWallet: vi.fn(),
    listPayments: vi.fn(async () => []),
    refreshBalance: vi.fn(async () => {}),
    receivePayment: vi.fn(),
    recentSparkPayments: writable([]),
    sendZap: m.sendZap
  };
});
vi.mock('$lib/spark/storage', () => ({ hasStoredMnemonic: () => m.stored }));

const spark = { id: 's', kind: 4, data: 'spark-id', name: 'Breez Spark', active: true };
const nwc = { id: 'n', kind: 3, data: 'nostr+walletconnect://x', name: 'NWC', active: true };

beforeEach(() => {
  vi.stubEnv('VITE_BREEZ_API_KEY', 'test-key');
  m.wallet = spark;
  m.sparkReady = true;
  m.stored = true;
  m.restoring = false;
  m.weblnConnected = false;
  m.nwcConnectedTo = true;
  m.sendZap.mockReset();
  m.payNwcInvoice.mockReset();
  m.payWeblnInvoice.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

async function pay() {
  const { sendPayment } = await import('./walletManager');
  return sendPayment('lnbc1...', { amount: 21 });
}

describe('Breez (Spark)', () => {
  it('completed → sent, with the preimage from the HTLC details', async () => {
    m.sendZap.mockResolvedValue({
      payment: {
        status: 'completed',
        details: { type: 'lightning', htlcDetails: { preimage: PRE } }
      }
    });
    expect(await pay()).toEqual({ success: true, status: 'completed', preimage: PRE });
  });
  it('still pending after the completion wait → pending, never sent', async () => {
    m.sendZap.mockResolvedValue({ payment: { status: 'pending' } });
    const r = await pay();
    expect(r).toMatchObject({
      success: false,
      status: 'pending',
      error: 'Payment still pending, check your wallet'
    });
  });
  it('failed → a clear error', async () => {
    m.sendZap.mockResolvedValue({ payment: { status: 'failed' } });
    expect(await pay()).toMatchObject({ success: false, status: 'failed' });
  });
  it('the SDK throwing → failed with its message; a timeout → pending', async () => {
    m.sendZap.mockRejectedValue(new Error('insufficient funds'));
    expect(await pay()).toMatchObject({ status: 'failed', error: 'insufficient funds' });
    m.sendZap.mockRejectedValue(new Error('request timed out'));
    expect((await pay()).status).toBe('pending');
  });
  it('the SDK rejecting during prepare with a plain string (wasm error) → failed, never thrown', async () => {
    m.sendZap.mockRejectedValue(
      'invalid type: string "lnbc1u1p4vgx…", expected internally tagged enum PaymentRequest'
    );
    const r = await pay();
    expect(r.status).toBe('failed');
    expect(r.error).toContain('expected internally tagged enum PaymentRequest');
  });
  it('no Breez seed on this site (a preview) → "No wallet connected" at once, nothing attempted', async () => {
    m.sparkReady = false;
    m.stored = false;
    expect(await pay()).toEqual({
      success: false,
      status: 'unavailable',
      error: 'No wallet connected'
    });
    expect(m.sendZap).not.toHaveBeenCalled();
  });
  it('a seed still being restored after login is connectable, not missing', async () => {
    const { walletAvailability } = await import('./walletManager');
    m.sparkReady = false;
    m.stored = false;
    m.restoring = true;
    expect(walletAvailability()).toBe('connectable');
  });
});

describe('NWC', () => {
  beforeEach(() => {
    m.wallet = nwc;
  });
  it('a real preimage → sent', async () => {
    m.payNwcInvoice.mockResolvedValue({ preimage: PRE });
    expect(await pay()).toMatchObject({ success: true, preimage: PRE });
  });
  it('an answer without a preimage → pending, not sent', async () => {
    m.payNwcInvoice.mockResolvedValue({ preimage: undefined });
    expect((await pay()).status).toBe('pending');
  });
  it('a request timeout → pending (it may still pay), never failed', async () => {
    m.payNwcInvoice.mockRejectedValue(new Error('NWC request timeout'));
    expect((await pay()).status).toBe('pending');
  });
  it('a wallet error → failed', async () => {
    m.payNwcInvoice.mockRejectedValue(new Error('INSUFFICIENT_BALANCE'));
    expect((await pay()).status).toBe('failed');
  });
});

describe('WebLN / Alby (no wallet entry)', () => {
  beforeEach(() => {
    m.wallet = null;
    m.weblnConnected = true;
  });
  it('a preimage → sent; none → pending; rejection → failed', async () => {
    m.payWeblnInvoice.mockResolvedValue({ preimage: PRE });
    expect((await pay()).status).toBe('completed');
    m.payWeblnInvoice.mockResolvedValue({});
    expect((await pay()).status).toBe('pending');
    m.payWeblnInvoice.mockRejectedValue(new Error('User rejected'));
    expect((await pay()).status).toBe('failed');
  });
  it('no wallet at all → unavailable', async () => {
    m.weblnConnected = false;
    expect((await pay()).status).toBe('unavailable');
  });
});

describe('a Spark payment that settles after the send returned', () => {
  async function sendToAddress() {
    const wm = await import('./walletManager');
    wm.clearPendingTransactions();
    const r = await wm.sendPayment('zapcooking@wallet.example', {
      amount: 5000,
      description: 'Payment to zapcooking@wallet.example'
    });
    const { get } = await import('svelte/store');
    return { wm, r, rows: () => get(wm.pendingTransactions) };
  }

  it('the pending row is tied to its SDK payment, then clears to completed on paymentSucceeded', async () => {
    m.sendZap.mockResolvedValue({ payment: { id: 'pay-9', status: 'pending' } });
    const { r, rows } = await sendToAddress();
    expect(r.status).toBe('pending');
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ status: 'pending', sdkPaymentId: 'pay-9', amount: 5000 });

    const { recentSparkPayments } = await import('$lib/spark');
    recentSparkPayments.set([{ id: 'pay-9', status: 'completed' }]);
    expect(rows()[0].status).toBe('completed');
  });

  it('a payment that already succeeded by the time the send returned clears at once', async () => {
    const { recentSparkPayments } = await import('$lib/spark');
    recentSparkPayments.set([{ id: 'pay-10', status: 'completed' }]);
    m.sendZap.mockResolvedValue({ payment: { id: 'pay-10', status: 'pending' } });
    const { rows } = await sendToAddress();
    expect(rows()[0].status).toBe('completed');
  });

  it('a payment for someone else leaves the row pending', async () => {
    m.sendZap.mockResolvedValue({ payment: { id: 'pay-11', status: 'pending' } });
    const { rows } = await sendToAddress();
    const { recentSparkPayments } = await import('$lib/spark');
    recentSparkPayments.set([{ id: 'unrelated', status: 'completed' }]);
    expect(rows()[0].status).toBe('pending');
  });
});

describe('reconcilePendingWithHistory', () => {
  const now = 1_800_000_000;
  const WINDOW = 30 * 60;
  const row = (over: Record<string, unknown>) =>
    ({ id: 'local', type: 'outgoing', amount: 5000, timestamp: now - 10, status: 'pending', ...over }) as any;
  const real = (over: Record<string, unknown>) =>
    ({ id: 'pay-1', type: 'outgoing', amount: 5000, timestamp: now - 5, status: 'completed', ...over }) as any;

  it('a still-"pending" row tied to an SDK payment migrates onto that history row and goes', async () => {
    const { reconcilePendingWithHistory } = await import('./walletManager');
    const r = reconcilePendingWithHistory([row({ sdkPaymentId: 'pay-1' })], [real({})], now, WINDOW);
    expect(r.remove).toEqual(['local']);
    expect(r.migrate).toHaveLength(1);
    expect(r.migrate[0].pending.id).toBe('local');
    expect(r.migrate[0].realIndex).toBe(0);
  });

  it('matches by id, not amount, when tied (the SDK row may differ from the typed amount)', async () => {
    const { reconcilePendingWithHistory } = await import('./walletManager');
    const history = [real({ id: 'other', amount: 5000 }), real({ id: 'pay-1', amount: 4927 })];
    const r = reconcilePendingWithHistory([row({ sdkPaymentId: 'pay-1' })], history, now, WINDOW);
    expect(r.migrate[0].realIndex).toBe(1);
  });

  it('a failed SDK payment drops the row without migrating', async () => {
    const { reconcilePendingWithHistory } = await import('./walletManager');
    const r = reconcilePendingWithHistory(
      [row({ sdkPaymentId: 'pay-1' })],
      [real({ status: 'failed' })],
      now,
      WINDOW
    );
    expect(r).toEqual({ migrate: [], remove: ['local'] });
  });

  it('untied rows keep the old rules: completed matches by amount, pending only expires', async () => {
    const { reconcilePendingWithHistory } = await import('./walletManager');
    expect(
      reconcilePendingWithHistory([row({ status: 'completed' })], [real({})], now, WINDOW).remove
    ).toEqual(['local']);
    expect(reconcilePendingWithHistory([row({})], [real({})], now, WINDOW).remove).toEqual([]);
    expect(
      reconcilePendingWithHistory([row({ timestamp: now - WINDOW - 1 })], [], now, WINDOW).remove
    ).toEqual(['local']);
  });

  it('an unsettled row does not expire, and goes once its payment is in the history', async () => {
    const { reconcilePendingWithHistory } = await import('./walletManager');
    const old = row({ unsettled: true, sdkPaymentId: 'pay-1', timestamp: now - 9 * 86400 });
    expect(reconcilePendingWithHistory([old], [], now, WINDOW).remove).toEqual([]);
    expect(reconcilePendingWithHistory([old], [real({})], now, WINDOW).remove).toEqual(['local']);
  });
});

describe('pending rows after a reload', () => {
  it('old ones are gone, unsettled ones are still there', async () => {
    const old = { type: 'outgoing', amount: 1, timestamp: 1000, status: 'pending' };
    const rows = [
      { ...old, id: 'old' },
      { ...old, id: 'unsettled', unsettled: true }
    ];
    vi.stubGlobal('window', { addEventListener() {} });
    vi.stubGlobal('localStorage', {
      getItem: (key: string) =>
        key === 'zapcooking_pending_transactions' ? JSON.stringify(rows) : null,
      setItem() {},
      removeItem() {}
    });
    try {
      vi.resetModules();
      const { pendingTransactions } = await import('./walletManager');
      const { get } = await import('svelte/store');
      expect(get(pendingTransactions).map((tx) => tx.id)).toEqual(['unsettled']);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});

describe('connecting a wallet', () => {
  it('adds nothing if another account signs in before the wallet answers', async () => {
    const { connectWallet } = await import('./walletManager');
    const { addWallet } = await import('./walletStore');
    const { getNwcInfo, disconnectNwc } = await import('./nwc');
    const { userPublickey } = await import('$lib/nostr');
    const account = userPublickey as unknown as { set(p: string): void };
    vi.mocked(getNwcInfo).mockImplementationOnce(async () => {
      account.set('b'.repeat(64));
      return { alias: 'Alby' } as never;
    });
    try {
      const result = await connectWallet(3, 'nostr+walletconnect://x');
      expect(result).toEqual({ success: false, error: 'The signed-in account changed' });
      expect(addWallet).not.toHaveBeenCalled();
      expect(disconnectNwc).toHaveBeenCalled();
    } finally {
      account.set('a'.repeat(64));
    }
  });
});
