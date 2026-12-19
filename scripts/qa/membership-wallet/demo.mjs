// Browser check: paying for a membership from the member's own wallet.
//
//   pnpm build && MEMBERSHIP_ENABLED=true pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/membership-wallet/demo.mjs
//   # another host: QA_URL=https://…   Safari's engine: BROWSER=webkit   Screenshots: SHOTS=<folder>
//
// No money moves: the wallet (NWC), the relays and the payment endpoints are all pretend. The
// app's own code connects to the wallet, asks it to pay and waits for the "server".
import { finalizeEvent, generateSecretKey, getPublicKey, nip04 } from 'nostr-tools';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const shots = process.env.SHOTS;
const engine = process.env.BROWSER || 'chromium';
const browser = await playwright[engine].launch({
  executablePath: process.env.CHROME_PATH || undefined
});
const hex = (bytes) => Buffer.from(bytes).toString('hex');
const ME = getPublicKey(generateSecretKey());
// The example invoice from the BOLT 11 specification.
const INVOICE =
  'lnbc2500u1pvjluezpp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpuaztrnwngzn3kdzw5hydlzf03qdgm2hdq27cqv3agm2awhz5se903vruatfhq77w3ls4evs3ch9zw97j25emudupq63nyw24cg27h2rspfj9srp';
/** The first is real, the rest only need to differ. */
const invoiceNumber = (n) => (n === 1 ? INVOICE : `${INVOICE}${n}`);
const SATS = 49_300;
let failed = 0;

const ensure = (ok, what) => {
  if (!ok) throw new Error(what);
};

async function step(name, { wallet = 'pays', size = [1280, 900], slowFirst = false }, run) {
  const context = await browser.newContext({
    viewport: { width: size[0], height: size[1] },
    // Safari's engine sends requests past the pretend server through the service worker.
    serviceWorkers: 'block'
  });
  context.setDefaultTimeout(20000);
  const walletKey = generateSecretKey();
  const clientKey = generateSecretKey();
  const s = { wallet, payRequests: 0, minted: [], paid: false, stripe: 0, paidInvoices: [] };
  // The first tab's wallet answers only once this is called, if the step asks for that.
  const slow = slowFirst && new Promise((resolve) => (s.letFirstConnect = resolve));

  await context.addInitScript(
    ({ me, nwc }) => {
      if (localStorage.getItem('qa')) return;
      localStorage.setItem('qa', '1');
      localStorage.setItem('nostrcooking_loggedInPublicKey', me);
      localStorage.setItem('nostrcooking_authMethod', 'nip07');
      if (nwc)
        localStorage.setItem(
          'zapcooking_wallets',
          JSON.stringify([{ id: 1, kind: 3, name: 'Pretend wallet', active: true, data: nwc }])
        );
    },
    {
      me: ME,
      nwc:
        wallet &&
        `nostr+walletconnect://${getPublicKey(walletKey)}?relay=${encodeURIComponent('wss://wallet.test')}&secret=${hex(clientKey)}`
    }
  );
  await context.addInitScript((me) => {
    window.nostr = {
      getPublicKey: async () => me,
      signEvent: async () => {
        throw new Error('read only');
      }
    };
  }, ME);

  // Relays: empty, except the wallet's, which answers as the pretend wallet.
  const relay = (ready) => async (ws) => {
    const isWallet = ws.url().includes('wallet.test');
    const subs = new Map();
    if (isWallet) await ready;
    ws.onMessage(async (raw) => {
      const message = JSON.parse(String(raw));
      if (message[0] === 'REQ') {
        subs.set(message[1], message[2]);
        ws.send(JSON.stringify(['EOSE', message[1]]));
      }
      if (message[0] !== 'EVENT') return;
      const event = message[1];
      ws.send(JSON.stringify(['OK', event.id, true, '']));
      if (!isWallet || event.kind !== 23194) return;
      const request = JSON.parse(await nip04.decrypt(hex(walletKey), event.pubkey, event.content));
      let answer = { result_type: request.method, result: { balance: 1_000_000_000, methods: [] } };
      if (request.method === 'pay_invoice') {
        s.payRequests++;
        s.askedFor = request.params.invoice;
        if (s.wallet === 'silent') return;
        if (s.wallet === 'pays') {
          s.paidInvoices.push(request.params.invoice);
          answer = { result_type: 'pay_invoice', result: { preimage: 'c'.repeat(64) } };
        } else
          answer = {
            result_type: 'pay_invoice',
            error: { code: 'INSUFFICIENT_BALANCE', message: 'Not enough sats in your wallet' }
          };
      }
      const reply = finalizeEvent(
        {
          kind: 23195,
          created_at: Math.floor(Date.now() / 1000),
          tags: [
            ['p', event.pubkey],
            ['e', event.id]
          ],
          content: await nip04.encrypt(hex(walletKey), event.pubkey, JSON.stringify(answer))
        },
        walletKey
      );
      for (const [id, filter] of subs)
        if (filter['#e']?.includes(event.id)) ws.send(JSON.stringify(['EVENT', id, reply]));
    });
  };
  await context.routeWebSocket(/.*/, relay());

  const page = await context.newPage();
  if (slow) await page.routeWebSocket(/.*/, relay(slow));
  const json = (route, status, body) => route.fulfill({ status, json: body });
  await context.route(/bitcoin-price-quote/, (r) =>
    json(r, 200, { discountedUsdAmount: 46.55, amountSats: SATS, discountPercent: 5 })
  );
  await context.route(/create-lightning-invoice/, (r) => {
    s.minted.push(r.request().postDataJSON());
    return json(r, 200, {
      invoice: invoiceNumber(s.minted.length),
      paymentHash: 'hash',
      receiveRequestId: `req-${s.minted.length}`,
      expiresAt: Math.floor(Date.now() / 1000) + 1800,
      amountSats: SATS,
      discountedUsdAmount: 46.55
    });
  });
  await context.route(/verify-lightning-payment/, (r) =>
    s.paid ||
    s.paidInvoices.includes(invoiceNumber(+r.request().postDataJSON().receiveRequestId.slice(4)))
      ? json(r, 200, { success: true, verified: true, founderNumber: 7, nip05Username: 'me' })
      : json(r, 402, { error: 'Payment not yet completed' })
  );
  await context.route(/create(-genesis)?-session/, (r) => {
    s.stripe++;
    return json(r, 200, { url: `${BASE}/robots.txt` });
  });

  try {
    const note = await run(page, s);
    console.log(`PASS ${name}${note ? ` (${note})` : ''}`);
  } catch (error) {
    failed++;
    console.log(`FAIL ${name}\n     ${error.message.split('\n')[0]}`);
  }
  if (shots) await page.screenshot({ path: `${shots}/${engine}-${name.replace(/\W+/g, '-')}.png` });
  await context.close();
}

// WebKit can reload a page that is being left, which cancels the move (#1132).
const go = async (page, path) => {
  for (let tries = 1; ; tries++) {
    try {
      return await page.goto(`${BASE}${path}`);
    } catch (error) {
      if (tries === 3 || !/interrupted by another navigation/.test(error.message)) throw error;
      await page.waitForLoadState();
    }
  }
};
const open = async (page, plan, method = 'Bitcoin Lightning', query = '') => {
  await go(page, `/membership/${plan}-checkout${query}`);
  await page.getByText(`${SATS.toLocaleString()} sats`).waitFor();
  await page.getByText(method, { exact: true }).click();
};
const pay = (page) => page.locator('.checkout-button').click();
const payWindow = (page) => page.locator('bc-payment, bc-payment-flow, bci-connecting').first();
const pendingNotice = (page) => page.getByText('Payment still pending, check your wallet');
const offer = (page) => page.getByRole('button', { name: 'Open payment window' });

for (const [plan, tier] of [
  ['cook-plus', 'cook'],
  ['pro-kitchen', 'pro'],
  ['genesis', 'genesis']
])
  await step(`${plan}: one press pays from the wallet`, {}, async (page, s) => {
    await open(page, plan);
    await page.getByText('Pays from your Zap Cooking wallet').waitFor();
    await pay(page);
    await page.waitForURL(/\/membership\/confirmation/);
    ensure(page.url().includes(`tier=${tier}`), page.url());
    ensure(s.payRequests === 1 && s.minted.length === 1, `${s.payRequests}/${s.minted.length}`);
    ensure(s.askedFor === INVOICE, 'paid another invoice');
    ensure((await page.locator('bc-modal').count()) === 0, 'the payment window opened');
  });

await step(
  'wallet says no: the same invoice, another way',
  { wallet: 'refuses' },
  async (page, s) => {
    await open(page, 'cook-plus');
    await pay(page);
    const reason = page.getByText('Not enough sats in your wallet');
    await reason.waitFor();
    const gap = await page.evaluate(() => {
      const top = (selector) => document.querySelector(selector).getBoundingClientRect().top;
      return top('.payment-status') - top('.checkout-button');
    });
    ensure(gap > 0 && gap < 150, `the reason is ${gap}px from the button`);
    await offer(page).click();
    await payWindow(page).waitFor({ state: 'attached' });
    ensure(s.minted.length === 1, `${s.minted.length} invoices`);
    s.paid = true;
    await page.waitForURL(/\/membership\/confirmation/);
  }
);

await step('wallet says no: card still works', { wallet: 'refuses' }, async (page, s) => {
  await open(page, 'cook-plus');
  await pay(page);
  await offer(page).waitFor();
  await page.getByText('Credit Card', { exact: true }).click();
  await pay(page);
  await page.waitForURL(/robots\.txt/);
  ensure(s.stripe === 1, 'no card session');
});

await step(
  'wallet never answers: nothing can be paid twice, even after a reload',
  { wallet: 'silent' },
  async (page, s) => {
    await open(page, 'cook-plus');
    await pay(page);
    await pendingNotice(page).waitFor({ timeout: 45000 });
    ensure(await page.locator('.checkout-button').isDisabled(), 'the button is on');
    await page.reload();
    await pendingNotice(page).waitFor();
    ensure(await page.locator('.checkout-button').isDisabled(), 'on after a reload');
    for (const plan of ['pro-kitchen', 'genesis']) {
      await go(page, `/membership/${plan}-checkout`);
      await pendingNotice(page).waitFor();
      ensure(await page.locator('.checkout-button').isDisabled(), `on for ${plan}`);
    }
    ensure(s.payRequests === 1 && s.minted.length === 1 && s.stripe === 0, 'paid again');
    s.paid = true;
    await page.waitForURL(/\/membership\/confirmation\?.*tier=cook/);
  }
);

await step('no wallet: the payment window, as today', { wallet: null }, async (page, s) => {
  await open(page, 'cook-plus');
  await page.getByText('Instant payment via Bitcoin Lightning Network').waitFor();
  await pay(page);
  await payWindow(page).waitFor({ state: 'attached' });
  ensure(s.payRequests === 0, 'asked a wallet');
  s.paid = true;
  await page.waitForURL(/\/membership\/confirmation/);
});

await step('phone: the offer fits', { wallet: 'refuses', size: [375, 740] }, async (page) => {
  await open(page, 'cook-plus');
  await pay(page);
  await offer(page).scrollIntoViewIfNeeded();
  const b = await offer(page).boundingBox();
  ensure(b.height >= 44 && b.x >= 0 && b.x + b.width <= 375, JSON.stringify(b));
  const wide = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth
  );
  ensure(!wide, 'scrolls sideways');
});

// Two tabs: the first one's wallet is still connecting when the second one pays.
async function secondTab(page, plan, method, query) {
  await open(page, 'cook-plus', 'Bitcoin Lightning', '?period=annual');
  const two = await page.context().newPage();
  await open(two, plan, method, query);
  await pay(page);
  await page.getByText('Waiting for payment').first().waitFor();
  await pay(two);
  return two;
}
const movedOn = (page) =>
  page.getByText('Another payment was started in a different tab.').waitFor();
for (const [what, plan, query] of [
  ['the other period', 'cook-plus', '?period=monthly'],
  ['the other plan', 'pro-kitchen', '?period=annual']
])
  await step(`two tabs, ${what}: only one is paid`, { slowFirst: true }, async (page, s) => {
    const two = await secondTab(page, plan, 'Bitcoin Lightning', query);
    await two.waitForURL(/\/membership\/confirmation/);
    s.letFirstConnect();
    await movedOn(page);
    ensure(s.paidInvoices.join() === invoiceNumber(2), `${s.paidInvoices.length} paid`);
  });

await step(
  'two tabs, then the card: the wallet pays nothing',
  { slowFirst: true },
  async (page, s) => {
    const two = await secondTab(page, 'cook-plus', 'Credit Card');
    await two.waitForURL(/robots\.txt/);
    s.letFirstConnect();
    await movedOn(page);
    ensure(s.stripe === 1 && s.payRequests === 0, `${s.stripe} card, ${s.payRequests} wallet`);
  }
);

await browser.close();
console.log(failed ? `${failed} failed` : 'All passed');
process.exit(failed ? 1 : 0);
