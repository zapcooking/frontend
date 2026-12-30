import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * One-tap zaps count as sent only after the wallet confirms the payment;
 * every other outcome undoes the optimistic count.
 */

const m = vi.hoisted(() => ({
  availability: 'ready' as 'ready' | 'connectable' | 'none',
  canConnect: true,
  createZap: vi.fn(),
  sendPayment: vi.fn(),
  optimistic: vi.fn(),
  revert: vi.fn(),
  completedMark: vi.fn(),
  notice: null as string | null,
  toast: vi.fn()
}));

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('f'.repeat(64)) };
});
vi.mock('$lib/wallet', async () => {
  const { writable } = await import('svelte/store');
  return { activeWallet: writable({ id: 's', kind: 4, data: 'x' }) };
});
vi.mock('$lib/autoZapSettings', async () => {
  const { writable } = await import('svelte/store');
  return {
    oneTapZapEnabled: writable(true),
    oneTapZapAmount: writable(21),
    defaultZapMessage: writable('')
  };
});
vi.mock('$lib/wallet/walletManager', () => ({
  sendPayment: m.sendPayment,
  walletAvailability: () => m.availability,
  ensurePaymentWalletReady: async () => m.availability !== 'none' && m.canConnect
}));
vi.mock('$lib/wallet/payer', () => ({ standInNotice: () => m.notice }));
vi.mock('$lib/toast', () => ({ showToast: m.toast }));
vi.mock('$lib/zapManager', () => ({
  ZapManager: class {
    createZap = m.createZap;
  }
}));
vi.mock('$lib/engagementCache', () => ({
  optimisticZapUpdate: m.optimistic,
  revertOptimisticZap: m.revert,
  markSelfZapCompleted: m.completedMark
}));
vi.mock('@nostr-dev-kit/ndk', () => ({
  NDKUser: class {},
  NDKEvent: class {}
}));

const target = {
  id: 'e'.repeat(64),
  pubkey: 'b'.repeat(64),
  author: { hexpubkey: 'b'.repeat(64) }
} as never;

beforeEach(() => {
  m.availability = 'ready';
  m.canConnect = true;
  m.notice = null;
  for (const f of [m.createZap, m.sendPayment, m.optimistic, m.revert, m.completedMark, m.toast])
    f.mockReset();
  m.createZap.mockResolvedValue({ invoice: 'lnbc1...' });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

async function zap() {
  const { sendOneTapZap } = await import('./oneTapZap');
  return sendOneTapZap(target);
}

describe('sendOneTapZap', () => {
  it("says so before paying when it isn't the wallet they picked", async () => {
    m.sendPayment.mockImplementation(async () => {
      expect(m.toast).toHaveBeenCalledTimes(1);
      return { success: true, status: 'completed' };
    });
    m.notice = "Sidecar isn't available, so your Spark wallet is paying.";
    expect((await zap()).status).toBe('completed');
    expect(m.toast.mock.calls[0].slice(0, 2)).toEqual(['info', m.notice]);
    m.notice = null;
    m.toast.mockReset();
    m.sendPayment.mockResolvedValue({ success: true, status: 'completed' });
    await zap();
    expect(m.toast).not.toHaveBeenCalled();
  });

  it('sends nothing when the account changed while the invoice was fetched', async () => {
    const user = (await import('$lib/nostr')).userPublickey as unknown as { set(v: string): void };
    m.createZap.mockImplementation(async () => {
      user.set('c'.repeat(64));
      return { invoice: 'lnbc1...' };
    });
    expect((await zap()).success).toBe(false);
    user.set('f'.repeat(64));
    expect(m.sendPayment).not.toHaveBeenCalled();
    expect(m.optimistic).not.toHaveBeenCalled();
  });

  it('no wallet on this site: "No wallet connected" at once, no invoice, no optimistic zap', async () => {
    m.availability = 'none';
    expect(await zap()).toEqual({
      success: false,
      status: 'unavailable',
      error: 'No wallet connected'
    });
    expect(m.createZap).not.toHaveBeenCalled();
    expect(m.optimistic).not.toHaveBeenCalled();
  });

  it("a wallet that can't connect here: same, before any invoice", async () => {
    m.availability = 'connectable';
    m.canConnect = false;
    expect((await zap()).status).toBe('unavailable');
    expect(m.createZap).not.toHaveBeenCalled();
  });

  it('to your own post: refused before any invoice or optimistic zap', async () => {
    const own = { id: 'e'.repeat(64), pubkey: 'f'.repeat(64), author: { hexpubkey: 'f'.repeat(64) } };
    const { sendOneTapZap } = await import('./oneTapZap');
    expect(await sendOneTapZap(own as never)).toMatchObject({
      success: false,
      error: "You can't zap yourself"
    });
    expect(m.createZap).not.toHaveBeenCalled();
    expect(m.optimistic).not.toHaveBeenCalled();
  });

  it('completed: sent, the optimistic count stays, the celebration fires', async () => {
    m.sendPayment.mockResolvedValue({ success: true, status: 'completed', preimage: 'p' });
    expect(await zap()).toMatchObject({ success: true, status: 'completed', amount: 21 });
    expect(m.optimistic).toHaveBeenCalledTimes(1);
    expect(m.revert).not.toHaveBeenCalled();
    expect(m.completedMark).toHaveBeenCalledTimes(1);
  });

  for (const status of ['pending', 'failed', 'unavailable'] as const) {
    it(`${status}: not sent, the optimistic count is undone`, async () => {
      m.sendPayment.mockResolvedValue({ success: false, status, error: 'x' });
      expect(await zap()).toMatchObject({ success: false, status });
      expect(m.revert).toHaveBeenCalledTimes(1);
      expect(m.completedMark).not.toHaveBeenCalled();
    });
  }

  it('failing before the payment (no Lightning address) is a preparation failure', async () => {
    m.createZap.mockRejectedValue(new Error('User has no lightning address'));
    expect(await zap()).toMatchObject({ success: false, status: 'prepare' });
    expect(m.sendPayment).not.toHaveBeenCalled();
    expect(m.optimistic).not.toHaveBeenCalled();
  });
});

/**
 * The invoice card's "Zap N sats instead" sends through the same flow with
 * the amount chosen by the caller.
 */
describe('sendZapAmount', () => {
  const RECIPIENT = 'b'.repeat(64);
  const NOTE_ID = 'e'.repeat(64);
  const ME = 'f'.repeat(64);

  async function zapAmount(amount: number, t: unknown = target, options?: { comment?: string }) {
    const { sendZapAmount } = await import('./oneTapZap');
    return sendZapAmount(t as never, amount, options);
  }
  const paid = () => m.sendPayment.mockResolvedValue({ success: true, status: 'completed', preimage: 'p' });

  it('zaps exactly the amount it is given, as a zap of the note', async () => {
    paid();
    expect(await zapAmount(69000)).toMatchObject({ success: true, status: 'completed', amount: 69000 });
    // Recipient, millisats, no comment, and the note the zap is attached to.
    expect(m.createZap).toHaveBeenCalledWith(RECIPIENT, 69000000, '', NOTE_ID, undefined, {
      addressTag: undefined
    });
    expect(m.sendPayment).toHaveBeenCalledWith('lnbc1...', {
      amount: 69000,
      description: 'Zap to bbbbbbbb...',
      comment: undefined,
      pubkey: RECIPIENT
    });
    // The note's zap total counts it, and the celebration fires once it is paid.
    expect(m.optimistic).toHaveBeenCalledWith(NOTE_ID, 69000000, ME, undefined);
    expect(m.completedMark).toHaveBeenCalledWith(NOTE_ID);
  });

  it('needs no one-tap setting, and ignores the stored one-tap amount', async () => {
    const settings = await import('$lib/autoZapSettings');
    settings.oneTapZapEnabled.set(false);
    settings.oneTapZapAmount.set(21);
    try {
      paid();
      expect(await zapAmount(69)).toMatchObject({ success: true, amount: 69 });
      expect(m.createZap).toHaveBeenCalledWith(RECIPIENT, 69000, '', NOTE_ID, undefined, {
        addressTag: undefined
      });
    } finally {
      settings.oneTapZapEnabled.set(true);
      settings.oneTapZapAmount.set(21);
    }
  });

  it('a comment given is the zap message', async () => {
    paid();
    await zapAmount(69, target, { comment: 'yum' });
    expect(m.createZap).toHaveBeenCalledWith(RECIPIENT, 69000, 'yum', NOTE_ID, undefined, {
      addressTag: undefined
    });
  });

  it('pays with WebLN too: no in-app wallet is fine while a wallet can pay on this site', async () => {
    const store = (await import('$lib/wallet')).activeWallet as unknown as {
      set(wallet: unknown): void;
    };
    store.set(null);
    try {
      paid();
      expect(await zapAmount(69)).toMatchObject({ success: true, amount: 69 });
    } finally {
      store.set({ id: 's', kind: 4, data: 'x' });
    }
  });

  it('a profile is zapped with no note attached', async () => {
    const { NDKUser } = await import('@nostr-dev-kit/ndk');
    paid();
    const profile = Object.assign(new NDKUser(undefined as never), { pubkey: 'c'.repeat(64) });
    expect(await zapAmount(69, profile)).toMatchObject({ success: true });
    expect(m.createZap).toHaveBeenCalledWith('c'.repeat(64), 69000, '', undefined, undefined, {
      addressTag: undefined
    });
    expect(m.optimistic).not.toHaveBeenCalled();
  });

  it('no wallet on this site: said at once, no invoice', async () => {
    m.availability = 'none';
    expect(await zapAmount(69)).toEqual({
      success: false,
      status: 'unavailable',
      error: 'No wallet connected'
    });
    expect(m.createZap).not.toHaveBeenCalled();
  });

  it('a payment that did not complete: the optimistic count is undone, nothing celebrated', async () => {
    m.sendPayment.mockResolvedValue({ success: false, status: 'failed', error: 'No route found.' });
    expect(await zapAmount(69)).toMatchObject({ success: false, status: 'failed', error: 'No route found.' });
    expect(m.revert).toHaveBeenCalledWith(NOTE_ID, 69000, ME);
    expect(m.completedMark).not.toHaveBeenCalled();
  });
});

it('an invoice for another amount: nothing is paid or counted', async () => {
  const { InvoiceAmountError, INVOICE_AMOUNT_MESSAGE } = await import('./invoiceAmount');
  const { sendZapAmount } = await import('./oneTapZap');
  m.createZap.mockRejectedValue(new InvoiceAmountError());
  for (const result of [await zap(), await sendZapAmount(target, 21)]) {
    expect(result).toEqual({ success: false, status: 'prepare', error: INVOICE_AMOUNT_MESSAGE });
  }
  expect(m.createZap).toHaveBeenCalledTimes(2);
  expect(m.sendPayment).not.toHaveBeenCalled();
  expect(m.optimistic).not.toHaveBeenCalled();
});
