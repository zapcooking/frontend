// @vitest-environment jsdom
/**
 * Which wallet pays, and how a browser wallet is found and paid with. The real stores and
 * the real payment path, with a made-up extension in window.webln; no signer and no relays.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get, writable } from 'svelte/store';
import { ASKED_MSATS, RIGHT_INVOICE } from '../../test/fixtures/invoices';

const ME = 'a'.repeat(64);
const YOU = 'b'.repeat(64);
const PRE = 'cd'.repeat(32);

vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$lib/nostr', () => ({
  ndk: writable({}),
  userPublickey: writable(''),
  ndkReady: Promise.resolve()
}));

type Extension = NonNullable<Window['webln']>;
const extension = (over: Partial<Extension> = {}): Extension => ({
  enable: vi.fn(async () => ({ enabled: true })),
  getInfo: vi.fn(async () => ({ node: { alias: 'My Alby' } })),
  sendPayment: vi.fn(async () => ({ preimage: PRE })),
  getBalance: vi.fn(async () => ({ balance: 2100 })),
  ...over
});

async function load(webln?: Extension, me = ME) {
  vi.resetModules();
  if (webln) window.webln = webln;
  else delete window.webln;
  const nostr = await import('$lib/nostr');
  const user = nostr.userPublickey as unknown as ReturnType<typeof writable<string>>;
  user.set(me);
  const store = await import('./walletStore');
  const browserWallet = await import('./webln');
  const payer = await import('./payer');
  const bitcoinConnect = await import('./bitcoinConnect');
  await vi.advanceTimersByTimeAsync(10);
  payer.startPayer();
  await vi.advanceTimersByTimeAsync(10);
  return { user, store, browserWallet, bitcoinConnect, ...payer, pays: () => get(payer.payer) };
}
/** The page is loaded again, with what was kept in the browser. */
const reload = load;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  sessionStorage.clear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('finding a browser wallet', () => {
  for (const name of ['Sidecar', 'Coaster']) {
    it(`${name} is used without being connected, and its balance is not asked for`, async () => {
      const webln = extension({ [`is${name}`]: true });
      const app = await load(webln);
      expect(app.pays()).toBe('webln');
      expect(get(app.browserWallet.weblnWalletName)).toBe(name);
      expect(webln.getBalance).not.toHaveBeenCalled();
    });
  }

  it('one that arrives after the page has loaded is found', async () => {
    const app = await load();
    expect(app.pays()).toBe(null);
    window.webln = extension({ isSidecar: true });
    window.dispatchEvent(new Event('webln:ready'));
    await vi.advanceTimersByTimeAsync(10);
    expect(app.pays()).toBe('webln');
  });

  it('one without a wallet in it is not offered', async () => {
    const app = await load(extension({ isSidecar: true, enable: vi.fn(async () => ({ enabled: false })) }));
    expect(app.pays()).toBe(null);
  });

  it('nothing is asked of any extension while signed out', async () => {
    const webln = extension({ isSidecar: true });
    const app = await load(webln, '');
    expect(app.pays()).toBe(null);
    expect(webln.enable).not.toHaveBeenCalled();
  });

  it('another extension is connected by hand once, and is not touched on the next load', async () => {
    const webln = extension();
    let app = await load(webln);
    expect(app.pays()).toBe(null);
    expect(webln.enable).not.toHaveBeenCalled();
    await app.browserWallet.enableWebln();
    expect(app.pays()).toBe('webln');
    const again = extension();
    app = await reload(again);
    expect(app.pays()).toBe('webln');
    expect(get(app.browserWallet.weblnWalletName)).toBe('My Alby');
    expect(again.enable).not.toHaveBeenCalled();
  });

  it('an account change forgets the extension until it said yes to the next one', async () => {
    const enable = vi.fn(async () => ({ enabled: true }));
    const app = await load(extension({ isSidecar: true, enable }));
    expect(app.browserWallet.isWeblnConnected()).toBe(true);
    enable.mockReturnValue(new Promise(() => {}));
    app.user.set(YOU);
    expect(app.browserWallet.isWeblnConnected()).toBe(false);
    await expect(app.browserWallet.payWeblnInvoice('lnbc1')).rejects.toThrow('not connected');
  });

  it("the next account doesn't see the last one's balance", async () => {
    const app = await load(extension({ isSidecar: true }));
    await app.browserWallet.readWeblnBalance('open');
    expect(get(app.browserWallet.weblnBalance)).toBe(2100);
    app.user.set(YOU);
    expect(get(app.browserWallet.weblnBalance)).toBe(null);
  });

  it('after a no, the balance is asked for only when they press for it', async () => {
    const getBalance = vi.fn(async () => {
      throw new Error('User rejected');
    });
    let app = await load(extension({ isSidecar: true, getBalance }));
    await app.browserWallet.readWeblnBalance('open');
    expect(getBalance).toHaveBeenCalledTimes(1);
    app = await reload(extension({ isSidecar: true, getBalance }));
    await app.browserWallet.readWeblnBalance('open');
    expect(getBalance).toHaveBeenCalledTimes(1);
    await app.browserWallet.readWeblnBalance('press');
    expect(getBalance).toHaveBeenCalledTimes(2);
  });

  it('is not asked for the balance on returning to the page or after a payment, only on a press', async () => {
    const webln = extension({ isSidecar: true });
    const app = await load(webln);
    await app.browserWallet.readWeblnBalance('open');
    expect(webln.getBalance).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 3; i++) {
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(10);
    }
    const { sendPayment } = await import('./walletManager');
    expect((await sendPayment('lnbc1', { amount: 21 })).status).toBe('completed');
    await vi.advanceTimersByTimeAsync(10);
    expect(webln.getBalance).toHaveBeenCalledTimes(1);
    // What was read before the payment is not shown as if it still held.
    expect(get(app.browserWallet.weblnBalance)).toBe(null);
    await app.browserWallet.readWeblnBalance('press');
    expect(get(app.browserWallet.weblnBalance)).toBe(2100);
  });

  it('shows its Lightning address once the balance was shared, where the extension gives one', async () => {
    const getInfo = vi.fn(async () => ({ node: {}, lud16: 'cook@example.com' }));
    const app = await load(extension({ isSidecar: true, getInfo }));
    const address = () => get(app.browserWallet.weblnAddress);
    expect(getInfo).not.toHaveBeenCalled();
    await app.browserWallet.readWeblnBalance('open');
    await vi.advanceTimersByTimeAsync(10);
    expect(address()).toBe('cook@example.com');
    getInfo.mockResolvedValue({ node: {} } as never);
    await app.browserWallet.readWeblnBalance('press');
    await vi.advanceTimersByTimeAsync(10);
    expect(address()).toBeNull();
    // The next account doesn't see it.
    getInfo.mockResolvedValue({ node: {}, lud16: 'cook@example.com' });
    await app.browserWallet.readWeblnBalance('press');
    await vi.advanceTimersByTimeAsync(10);
    app.user.set('d'.repeat(64));
    expect(address()).toBeNull();
  });
});

describe('which one pays', () => {
  it('their own wallet here comes first', async () => {
    const app = await load(extension({ isSidecar: true }));
    const { id } = app.store.addWallet(4, 'Spark', 'spark');
    app.payWithWallet(id);
    expect(app.pays()).toBe('spark');
    await vi.advanceTimersByTimeAsync(5000);
    expect(app.pays()).toBe('spark');
  });

  it('what they pick is kept after a reload, and the other stays connected', async () => {
    let app = await load(extension({ isSidecar: true }));
    app.payWithWallet(app.store.addWallet(4, 'Spark', 'spark').id);
    app.payWithOutside('webln');
    expect(app.pays()).toBe('webln');
    app = await reload(extension({ isSidecar: true }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(app.pays()).toBe('webln');
    expect(get(app.store.wallets)).toHaveLength(1);
  });

  it('the extension is gone: the wallet that paid before pays again', async () => {
    let app = await load(extension({ isSidecar: true }));
    app.store.addWallet(3, 'First', 'nostr+walletconnect://x');
    vi.advanceTimersByTime(5); // ids are times
    app.payWithWallet(app.store.addWallet(4, 'Spark', 'spark').id);
    app.payWithOutside('webln');
    app = await reload();
    await vi.advanceTimersByTimeAsync(5000);
    expect(app.pays()).toBe('spark');
  });

  it('a wallet put back at sign-in does not take over from the pick', async () => {
    const app = await load(extension({ isSidecar: true }));
    app.payWithOutside('webln');
    const { id } = app.store.addWallet(4, 'Spark', 'spark');
    app.store.setActiveWallet(id);
    app.keepPick(id);
    expect(app.pays()).toBe('webln');
  });

  it('removing a wallet that does not pay leaves the pick alone', async () => {
    const app = await load(extension({ isSidecar: true }));
    const { id } = app.store.addWallet(4, 'Spark', 'spark');
    vi.advanceTimersByTime(5); // ids are times
    app.store.addWallet(3, 'NWC', 'nostr+walletconnect://x');
    app.payWithOutside('webln');
    app.store.removeWallet(id);
    app.settlePayer();
    expect(app.pays()).toBe('webln');
  });

  it("the pick is this account's, not the next one's", async () => {
    const app = await load(extension({ isSidecar: true }));
    app.bitcoinConnect.bitcoinConnectEnabled.set(true);
    app.payWithOutside('webln');
    app.user.set(YOU);
    expect(app.pays()).toBe('bitcoin-connect');
    app.user.set(ME);
    await vi.advanceTimersByTimeAsync(10);
    expect(app.pays()).toBe('webln');
  });
});

describe('when something is missing', () => {
  const locked = [
    { id: 1, kind: 3, name: 'Alby', active: true, data: { enc: 'CIPHER', method: 'nip44v2' } }
  ];

  it('another wallet does not pay while their own is still locked, unless they pick it', async () => {
    localStorage.setItem('zapcooking_wallets', JSON.stringify(locked));
    const app = await load(extension({ isSidecar: true }));
    expect(get(app.browserWallet.weblnConnected)).toBe(true);
    expect(app.pays()).toBe(null);
    await vi.advanceTimersByTimeAsync(4000);
    expect(app.pays()).toBe(null);
    app.payWithOutside('webln');
    expect(app.pays()).toBe('webln');
  });

  it('Sidecar was picked but has no wallet now: their own pays, until it has one again', async () => {
    const enable = vi.fn(async () => ({ enabled: true }));
    const app = await load(extension({ isSidecar: true, enable }));
    app.payWithWallet(app.store.addWallet(4, 'Spark', 'spark').id);
    await vi.advanceTimersByTimeAsync(5000);
    app.payWithOutside('webln');
    enable.mockResolvedValue({ enabled: false });
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(10);
    expect(app.pays()).toBe('spark');
    expect(app.standInNotice()).toBe("Sidecar isn't available, so your Spark wallet is paying.");
    enable.mockResolvedValue({ enabled: true });
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(10);
    expect(app.pays()).toBe('webln');
    expect(app.standInNotice()).toBe(null);
  });

  it('a wallet here that takes over is told to connect', async () => {
    let app = await load(extension({ isSidecar: true }));
    app.store.addWallet(3, 'First', 'nostr+walletconnect://x');
    app.payWithOutside('webln');
    app = await reload();
    const before = get(app.payerFellBack);
    await vi.advanceTimersByTimeAsync(5000);
    expect(app.pays()).toBe('nwc');
    expect(get(app.payerFellBack)).toBe(before + 1);
  });

  it("Bitcoin Connect's own copy of the connection is gone at once, before a reload can come", async () => {
    await load();
    localStorage.setItem('bc:config', '{"nwcUrl":"made up"}');
    const { clearAccountLocalStorage } = await import('$lib/sessionCleanup');
    clearAccountLocalStorage();
    expect(localStorage.getItem('bc:config')).toBeNull();
  });

  it("an extension that never answers doesn't hold up the next account's balance", async () => {
    const getBalance = vi.fn((): Promise<{ balance: number }> => new Promise(() => {}));
    const app = await load(extension({ isSidecar: true, getBalance }));
    void app.browserWallet.readWeblnBalance('press');
    await vi.advanceTimersByTimeAsync(10);
    app.user.set(YOU);
    await vi.advanceTimersByTimeAsync(10);
    expect(get(app.browserWallet.weblnBalanceLoading)).toBe(false);
    getBalance.mockResolvedValue({ balance: 77 });
    expect(await app.browserWallet.readWeblnBalance('press')).toBe(77);
  });

  it('signing out forgets every connection', async () => {
    const app = await load(extension());
    await app.browserWallet.enableWebln();
    app.bitcoinConnect.bitcoinConnectEnabled.set(true);
    app.bitcoinConnect.bitcoinConnectBalance.set(500);
    const { clearAccountLocalStorage } = await import('$lib/sessionCleanup');
    clearAccountLocalStorage();
    app.user.set(YOU);
    await vi.advanceTimersByTimeAsync(10);
    expect(app.pays()).toBe(null);
    expect(get(app.browserWallet.weblnConnected)).toBe(false);
    expect(get(app.bitcoinConnect.bitcoinConnectBalance)).toBe(null);
  });
});

describe('receiving with it', () => {
  it('Sidecar makes the invoice, and only one for the right amount is used', async () => {
    const makeInvoice = vi.fn(async () => ({ paymentRequest: RIGHT_INVOICE }));
    await load(extension({ isSidecar: true, makeInvoice }));
    const { createInvoice } = await import('./walletManager');
    expect(await createInvoice(ASKED_MSATS / 1000, 'Soup')).toEqual({ invoice: RIGHT_INVOICE });
    expect(makeInvoice).toHaveBeenCalledWith({ amount: ASKED_MSATS / 1000, defaultMemo: 'Soup' });
    await expect(createInvoice(ASKED_MSATS / 1000 + 1)).rejects.toThrow("didn't match");
  });

  it('the balance is watched without asking, until they say no', async () => {
    const getBalance = vi.fn(async () => ({ balance: 2100 }));
    const app = await load(extension({ isSidecar: true, getBalance }));
    expect(await app.browserWallet.readWeblnBalance('watch')).toBe(2100);
    getBalance.mockRejectedValue(new Error('User rejected the request'));
    expect(await app.browserWallet.readWeblnBalance('watch')).toBe(null);
    expect(await app.browserWallet.readWeblnBalance('watch')).toBe(null);
    expect(getBalance).toHaveBeenCalledTimes(2);
  });

  it('a read that failed stops the watching until they press', async () => {
    const getBalance = vi.fn(async () => ({ balance: 2100 }));
    const app = await load(extension({ isSidecar: true, getBalance }));
    const { readWeblnBalance } = app.browserWallet;
    expect(await readWeblnBalance('watch')).toBe(2100);
    getBalance.mockRejectedValueOnce(new Error('Keystore is locked'));
    expect(await readWeblnBalance('watch')).toBe(null);
    expect(await readWeblnBalance('watch')).toBe(null);
    expect(getBalance).toHaveBeenCalledTimes(2);
    expect(await readWeblnBalance('press')).toBe(2100);
    expect(await readWeblnBalance('watch')).toBe(2100);
  });

  it('another extension is not asked for the balance just to watch', async () => {
    const webln = extension();
    const app = await load(webln);
    await app.browserWallet.enableWebln();
    expect(await app.browserWallet.readWeblnBalance('watch')).toBe(null);
    expect(webln.getBalance).not.toHaveBeenCalled();
  });
});

describe('paying a Lightning address with it', () => {
  const answers = (pr: string) =>
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
      ok: true,
      json: async () => (String(url).includes('lnurlp') ? { callback: 'https://soup.example/cb' } : { pr })
    })));
  afterEach(() => vi.unstubAllGlobals());

  it('the invoice from the address is what Sidecar pays', async () => {
    const webln = extension({ isSidecar: true });
    await load(webln);
    answers(RIGHT_INVOICE);
    const { sendPayment } = await import('./walletManager');
    expect((await sendPayment('cook@soup.example', { amount: ASKED_MSATS / 1000 })).status).toBe('completed');
    expect(webln.sendPayment).toHaveBeenCalledWith(RIGHT_INVOICE);
  });

  it('the account changes while the invoice is fetched: nothing is paid', async () => {
    const webln = extension({ isSidecar: true });
    const app = await load(webln);
    let answer: (v: object) => void = () => {};
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      String(url).includes('lnurlp')
        ? { ok: true, json: async () => ({ callback: 'https://soup.example/cb' }) }
        : new Promise((r) => (answer = r))
    ));
    const { sendPayment } = await import('./walletManager');
    const paying = sendPayment('cook@soup.example', { amount: ASKED_MSATS / 1000 });
    await vi.advanceTimersByTimeAsync(10);
    app.user.set(YOU);
    await vi.advanceTimersByTimeAsync(10);
    // The next account may pay with the same extension.
    expect(app.pays()).toBe('webln');
    answer({ ok: true, json: async () => ({ pr: RIGHT_INVOICE }) });
    expect((await paying).status).toBe('failed');
    expect(webln.sendPayment).not.toHaveBeenCalled();
  });

  it('an invoice for another amount, or no answer, is a failure and nothing is paid', async () => {
    const webln = extension({ isSidecar: true });
    await load(webln);
    const { sendPayment } = await import('./walletManager');
    answers(RIGHT_INVOICE);
    expect((await sendPayment('cook@soup.example', { amount: 1 })).status).toBe('failed');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    expect((await sendPayment('cook@soup.example', { amount: 1 })).status).toBe('failed');
    expect(webln.sendPayment).not.toHaveBeenCalled();
  });
});

describe('paying with it', () => {
  const pay = async (webln: Extension) => {
    await load(webln);
    const { sendPayment } = await import('./walletManager');
    const paying = sendPayment('lnbc1', { amount: 21 });
    await vi.advanceTimersByTimeAsync(210_000);
    return paying;
  };

  it('a preimage: sent', async () => {
    expect(await pay(extension({ isSidecar: true }))).toMatchObject({ success: true, preimage: PRE });
  });
  it('a no: failed, and it can be tried again', async () => {
    const sendPayment = vi.fn(async () => Promise.reject(new Error('User rejected')));
    expect((await pay(extension({ isSidecar: true, sendPayment }))).status).toBe('failed');
  });
  for (const said of [
    'Extension did not respond in time',
    'Message port closed before a response',
    'Sidecar was updated \u2014 reload this page to reconnect.',
    'Coaster was updated \u2014 reload this page to reconnect.',
    'Sidecar response could not be delivered.'
  ]) {
    it(`"${said}": it may have been paid, so it is not offered again`, async () => {
      const sendPayment = vi.fn(async () => Promise.reject(new Error(said)));
      expect((await pay(extension({ isSidecar: true, sendPayment }))).status).toBe('pending');
    });
  }
  it('no answer at all: pending', async () => {
    const sendPayment = vi.fn(() => new Promise<never>(() => {}));
    expect((await pay(extension({ isSidecar: true, sendPayment }))).status).toBe('pending');
  });
});
