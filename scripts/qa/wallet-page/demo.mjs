// Browser check: /wallet leaves the wallet open (#1288).
//   - opened directly, and from Settings > Wallet, which forwards there by itself
//   - from each start page a member can choose, at phone and computer size
//   - moving to another page still closes it, and Back doesn't return to /wallet
//   - signed out, it asks for a sign-in
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/wallet-page/demo.mjs
//   # another host: QA_URL=https://…   Safari's engine: BROWSER=webkit   Screenshots: SHOTS=<folder>
//
// The account is made for the run and has no wallet. Relays and every API are pretend, so nothing
// is published or paid.
import { generateSecretKey, getPublicKey } from 'nostr-tools';
import { goTo } from '../lib/goTo.mjs';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const engine = process.env.BROWSER || 'chromium';
const browser = await playwright[engine].launch({
  executablePath: process.env.CHROME_PATH || undefined
});
const ensure = (ok, what) => {
  if (!ok) throw new Error(what);
};

async function setUp({ size, signedIn = true, start = 'feed' }) {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: size[0], height: size[1] }
  });
  context.setDefaultTimeout(20000);
  if (signedIn) {
    await context.addCookies([{ name: 'zapcooking_start_section', value: start, url: BASE }]);
    await context.addInitScript(
      ([me, section]) => {
        localStorage.setItem('nostrcooking_loggedInPublicKey', me);
        localStorage.setItem('nostrcooking_authMethod', 'nip07');
        localStorage.setItem('zapcooking_start_section', section);
        window.nostr = {
          getPublicKey: async () => me,
          signEvent: async () => {
            throw new Error('read only');
          }
        };
      },
      [getPublicKey(generateSecretKey()), start]
    );
  }
  await context.route('**/api/**', (route) => route.fulfill({ status: 503, json: {} }));
  await context.route('**/qa-blank', (route) =>
    route.fulfill({ contentType: 'text/html', body: 'blank' })
  );
  await context.routeWebSocket(/.*/, (ws) =>
    ws.onMessage((raw) => {
      const [type, body] = JSON.parse(String(raw));
      if (type === 'REQ') ws.send(JSON.stringify(['EOSE', body]));
      if (type === 'EVENT') ws.send(JSON.stringify(['OK', body.id, true, '']));
    })
  );
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return { context, page, errors, wallet: page.locator('dialog .wallet-panel-root') };
}

const on = (page, path) => page.waitForURL((url) => url.pathname === path);
/** Open, and still open once anything that would close it has had its chance. */
async function staysOpen({ page, wallet }) {
  await wallet.waitFor();
  await page.waitForTimeout(1500);
  ensure(await wallet.isVisible(), 'the wallet closed again');
}

const steps = [];
const step = (name, options, run) => steps.push({ name, options, run });
for (const [screen, size] of [
  ['phone', [390, 844]],
  ['computer', [1280, 900]]
]) {
  for (const start of ['feed', 'explore', 'recipes'])
    step(`${screen}: /wallet opens the wallet, start page ${start}`, { size, start }, async (t) => {
      await goTo(t.page, `${BASE}/wallet`);
      await on(t.page, `/${start}`);
      await staysOpen(t);
    });
  step(`${screen}: Settings > Wallet opens the wallet`, { size }, async (t) => {
    await goTo(t.page, `${BASE}/settings/wallet`);
    await on(t.page, '/feed');
    await staysOpen(t);
  });
  step(`${screen}: another page closes it, and Back stays off /wallet`, { size }, async (t) => {
    await goTo(t.page, `${BASE}/qa-blank`);
    await goTo(t.page, `${BASE}/wallet`);
    await on(t.page, '/feed');
    await staysOpen(t);
    // The link itself, as on a computer the wallet's backdrop covers the menu.
    await t.page
      .locator('a[href="/recipes"]')
      .first()
      .evaluate((link) => link.click());
    await on(t.page, '/recipes');
    await t.wallet.waitFor({ state: 'detached' });
    await t.page.goBack();
    await on(t.page, '/feed');
    await t.page.goBack();
    await on(t.page, '/qa-blank');
  });
  step(`${screen}: signed out, it asks for a sign-in`, { size, signedIn: false }, async (t) => {
    await goTo(t.page, `${BASE}/wallet`);
    await on(t.page, '/login');
    await t.wallet.waitFor({ state: 'detached' });
  });
}

let failed = 0;
const waiting = steps.filter(({ name }) => name.includes(process.env.ONLY || ''));
async function worker() {
  for (let next; (next = waiting.shift());) {
    const { name, options, run } = next;
    const t = await setUp(options);
    try {
      await run(t);
      ensure(!t.errors.length, `page errors: ${t.errors}`);
      console.log(`PASS ${name}`);
    } catch (error) {
      failed++;
      console.log(`FAIL ${name}\n     ${String(error.message).split('\n').slice(0, 3).join(' ')}`);
      console.log(`     at ${t.page.url()}`);
    }
    if (process.env.SHOTS)
      await t.page
        .screenshot({
          path: `${process.env.SHOTS}/${`${engine} ${name}`.replace(/\W+/g, '-')}.png`
        })
        .catch(() => {});
    await t.context.close();
  }
}
await Promise.all(Array.from({ length: Number(process.env.AT_ONCE) || 3 }, worker));
await browser.close();
console.log(failed ? `${failed} failed` : 'All passed');
process.exit(failed ? 1 : 0);
