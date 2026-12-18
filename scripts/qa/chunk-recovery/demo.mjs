// Browser check: what happens when one of the app's own files fails to load (#1090).
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/chunk-recovery/demo.mjs
//   # another host: QA_URL=https://…   Safari's engine: BROWSER=webkit
//
// Files are made to fail the way a dropped connection does. Nothing is signed in or saved.
const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const PAGE = '/privacy';
const RELOAD = '#zc-load-failed button:has-text("Reload")';

const browser = await playwright[process.env.BROWSER || 'chromium'].launch();
let failed = 0;

async function step(name, run) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const page = await context.newPage();
  let loads = 0;
  // Pages that arrive, not requests: during a reload SvelteKit can ask for the
  // same page again, and the browser then cancels the first request.
  page.on('response', (r) => {
    if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) loads += 1;
  });
  try {
    await run(page, () => loads);
    console.log(`PASS ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${String(e.message).split('\n')[0]}`);
  } finally {
    await context.close();
  }
}

function expect(ok, message) {
  if (!ok) throw new Error(message);
}

/** Fail every request for `file`, for as long as `when` says so. */
async function failing(page, file, when = () => true) {
  await page.route(
    (url) => url.pathname === file,
    (route) => (when() ? route.abort('connectionfailed') : route.continue())
  );
}

/** The files for the shared layout and PAGE itself, and the one that starts the app. */
async function findFiles() {
  const page = await (await browser.newContext({ serviceWorkers: 'block' })).newPage();
  const seen = [];
  page.on('request', (r) => seen.push(new URL(r.url()).pathname));
  await page.goto(BASE + PAGE);
  await opened(page);
  await page.context().close();
  const node = seen.filter((p) => /\/immutable\/nodes\/(?!0\.)/.test(p)).at(-1);
  const entry = seen.find((p) => /\/immutable\/entry\/app\./.test(p));
  const layout = seen.find((p) => /\/immutable\/nodes\/0\./.test(p));
  expect(node && entry && layout, 'could not find the app files');
  return { node, entry, layout };
}

/** SvelteKit adds this element once the page is running, not just drawn. */
const opened = (page) =>
  page.locator('#svelte-announcer').waitFor({ state: 'attached', timeout: 15000 });
const reloadBar = (page) => page.locator(RELOAD).waitFor({ timeout: 10000 });
/** Long enough for an unwanted extra reload to start. */
const settle = (page) => page.waitForTimeout(1500);
const heading = (page) => page.locator('h1').first().innerText();

const { node, entry, layout } = await findFiles();

async function staysOn(page, loads, expected) {
  await settle(page);
  expect(loads() === expected, `expected ${expected} load(s), got ${loads()}`);
}

await Promise.all([
  ...[
    ['page file', node],
    ['layout file', layout],
    ['app start file', entry]
  ].flatMap(([what, file]) => [
    step(`first load, ${what} fails on the first try: recovers by itself`, async (page, loads) => {
      await failing(page, file, () => loads() === 1);
      await page.goto(BASE + PAGE);
      await opened(page);
      const h1 = await heading(page);
      expect(!/^500/.test(h1), `stuck on "${h1}" after ${loads()} load(s)`);
      await staysOn(page, loads, 2);
      expect((await page.locator(RELOAD).count()) === 0, 'Reload bar should not show');
    }),
    step(
      `first load, ${what} keeps failing: one reload, then a Reload button that works`,
      async (page, loads) => {
        await failing(page, file);
        await page.goto(BASE + PAGE);
        await reloadBar(page);
        await staysOn(page, loads, 2);
        await page.unrouteAll();
        await page.locator(RELOAD).click();
        await page.waitForLoadState();
        await opened(page);
        const h1 = await heading(page);
        expect(!/^500/.test(h1), `button did not fix the page: "${h1}"`);
      }
    )
  ]),
  step(
    'open page, something typed: no reload, text stays, Reload button shows',
    async (page, loads) => {
      const box = await openWithBox(page);
      await box.fill('Half a message I have not sent');
      await failing(page, node);
      await page.locator(`a[href="${PAGE}"]`).last().hover(); // preloads the page file
      await reloadBar(page);
      await staysOn(page, loads, 1);
      expect((await box.inputValue()).startsWith('Half a message'), 'typed text was lost');
    }
  ),
  step('open page, nothing typed: reloads once', async (page, loads) => {
    await openWithBox(page);
    await failing(page, node);
    const reloaded = page.waitForEvent('framenavigated', { timeout: 10000 });
    await page.locator(`a[href="${PAGE}"]`).last().hover();
    await reloaded;
    await staysOn(page, loads, 2);
  })
]);

async function openWithBox(page) {
  await page.goto(`${BASE}/explore`);
  await opened(page);
  const box = page.locator('input:visible, textarea:visible').first();
  await box.waitFor({ timeout: 10000 });
  return box;
}

await browser.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
