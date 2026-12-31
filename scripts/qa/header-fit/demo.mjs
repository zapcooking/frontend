// Browser check: the phone header fits, signed in and signed out, with its normal space at
// the right edge. Signed out on a small phone, the timer is in the menu instead.
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/header-fit/demo.mjs
//   # another host: QA_URL=https://…   Safari's engine: BROWSER=webkit   Screenshots: SHOTS=<folder>
//
// A made-up account. Nothing leaves this computer: other hosts and relays are blocked.
import { mkdirSync } from 'node:fs';
import { goTo } from '../lib/goTo.mjs';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const SHOTS = process.env.SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const engine = process.env.BROWSER || 'chromium';
const browser = await playwright[engine].launch({
  executablePath: process.env.CHROME_PATH || undefined
});
/** The header's own space at each side. */
const SPACE = 16;
const ACCOUNT = '1'.repeat(64);
let failed = 0;
const check = (name, ok, got = '') => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}  (${got})`);
};

for (const signedIn of [false, true])
  for (const width of [320, 360, 375, 390, 399, 400, 412, 430]) {
    const context = await browser.newContext({
      viewport: { width, height: 740 },
      hasTouch: true,
      serviceWorkers: 'block'
    });
    context.setDefaultTimeout(20000);
    const host = new URL(BASE).host;
    await context.route(
      (url) => url.host !== host,
      (r) => r.abort()
    );
    await context.routeWebSocket(/.*/, () => {});
    if (signedIn)
      await context.addInitScript((pk) => {
        localStorage.setItem('nostrcooking_loggedInPublicKey', pk);
        window.nostr = { getPublicKey: async () => pk, signEvent: async () => null };
      }, ACCOUNT);
    const page = await context.newPage();
    const name = `${width}, signed ${signedIn ? 'in' : 'out'}`;
    try {
      const last = signedIn
        ? page.locator('.header-blur').getByRole('button', { name: 'Open user menu' })
        : page.locator('.header-blur').getByRole('button', { name: 'Join free' });
      const timer = page.locator('.header-blur [data-cooking-tools-button]');
      for (const path of width === 320 ? ['/recipes'] : ['/explore', '/recipes', '/membership']) {
        await goTo(page, `${BASE}${path}`);
        await last.waitFor();
        await page.evaluate(() => document.fonts.ready);
        const box = await last.boundingBox();
        const left = width - box.x - box.width;
        // 320 isn't promised. It only shows how far down it goes.
        if (width === 320) console.log(`     ${name}: ${left.toFixed(1)} left at the edge`);
        else check(`${name}, ${path}: the header fits`, left >= SPACE - 0.5, left.toFixed(1));
        const wide = await page.evaluate(() => document.documentElement.scrollWidth);
        check(`${name}, ${path}: nothing makes the page wider`, wide <= width, wide);
      }
      const shows = await timer.isVisible();
      check(
        `${name}: the timer is ${shows ? 'in the header' : 'not in the header'}`,
        shows === (signedIn || width >= 400),
        shows
      );
      if (SHOTS)
        await page.screenshot({
          path: `${SHOTS}/${engine}-${width}-${signedIn ? 'in' : 'out'}.png`,
          clip: { x: 0, y: 0, width, height: 70 }
        });
      if (!shows) {
        await page.getByRole('button', { name: 'Open navigation menu' }).click();
        const gadgets = page.getByRole('button', { name: 'Gadgets' });
        const kitchen = page.getByRole('button', { name: /my kitchen/i });
        await kitchen.or(gadgets).first().waitFor();
        if (!(await gadgets.isVisible())) await kitchen.first().click();
        await gadgets.click();
        await page.getByText('Timer', { exact: true }).first().waitFor();
        check(`${name}: Gadgets in the menu opens the timer`, true);
      }
    } catch (error) {
      check(name, false, error.message.split('\n')[0]);
    }
    await context.close();
  }
await browser.close();
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exitCode = failed ? 1 : 0;
