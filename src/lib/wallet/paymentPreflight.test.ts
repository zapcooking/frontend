import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  wallet: null as null | { id: number; kind: number },
  ready: false,
  connects: true,
  onConnect: () => {},
  saved: null as number | null,
  real: null as number | null,
  ensure: vi.fn(),
  refresh: vi.fn()
}));
vi.mock('./walletStore', () => ({
  getActiveWallet: () => m.wallet,
  walletBalance: { subscribe: (f: (v: number | null) => void) => (f(m.saved), () => {}) }
}));
vi.mock('./walletManager', () => ({
  isWalletReady: () => m.ready,
  ensurePaymentWalletReady: m.ensure,
  refreshBalance: m.refresh
}));

import { preflightPayment } from './paymentPreflight';

const wanted = () => true;

beforeEach(() => {
  Object.assign(m, {
    wallet: { id: 1, kind: 4 },
    ready: false,
    connects: true,
    saved: 5000,
    real: 5000
  });
  m.onConnect = () => {};
  m.ensure.mockReset().mockImplementation(async () => {
    m.onConnect();
    return m.ready || m.connects;
  });
  m.refresh.mockReset().mockImplementation(async () => m.real);
});

describe('preflightPayment', () => {
  it('connects a wallet that is set up but not connected yet', async () => {
    expect(await preflightPayment(1000, wanted)).toBe('ready');
    expect(m.ensure).toHaveBeenCalledTimes(1);
  });

  it('has no wallet when there is none, or it cannot connect', async () => {
    m.connects = false;
    expect(await preflightPayment(1000, wanted)).toBe('no-wallet');
    m.wallet = null;
    expect(await preflightPayment(1000, wanted)).toBe('no-wallet');
  });

  it('checks the synced balance after connecting, not the saved one', async () => {
    m.saved = 10;
    expect(await preflightPayment(1000, wanted)).toBe('ready');
    expect(m.refresh).toHaveBeenCalledWith(true);
    m.saved = 5000;
    m.real = 10;
    expect(await preflightPayment(1000, wanted)).toBe('insufficient');
  });

  it('uses the balance on screen when already connected', async () => {
    m.ready = true;
    expect(await preflightPayment(1000, wanted)).toBe('ready');
    expect(m.refresh).not.toHaveBeenCalled();
    m.saved = 10;
    expect(await preflightPayment(1000, wanted)).toBe('insufficient');
  });

  it('lets the wallet decide when the balance is unknown', async () => {
    m.real = null;
    expect(await preflightPayment(1000, wanted)).toBe('ready');
    m.refresh.mockRejectedValue(new Error('not supported'));
    expect(await preflightPayment(1000, wanted)).toBe('ready');
  });

  it('never goes on to pay once the member has closed it', async () => {
    let open = true;
    m.onConnect = () => (open = false);
    expect(await preflightPayment(1000, () => open)).toBe('cancelled');
    // Not 'no-wallet': that opens Bitcoin Connect.
    open = true;
    m.connects = false;
    expect(await preflightPayment(1000, () => open)).toBe('cancelled');
    open = true;
    m.connects = true;
    m.onConnect = () => {};
    m.refresh.mockImplementation(async () => {
      open = false;
      return 5000;
    });
    expect(await preflightPayment(1000, () => open)).toBe('cancelled');
  });
});
