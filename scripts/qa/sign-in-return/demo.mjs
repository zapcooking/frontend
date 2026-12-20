// Browser check: opening a page that needs an account, then signing in, brings
// you back to that page. A `?redirect=` to another site is ignored.
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/sign-in-return/demo.mjs
//   # another host: QA_URL=https://…
//
// Signs in with a key made for each step. Every relay and API is faked, so
// nothing is published.
import { generateSecretKey, nip19 } from 'nostr-tools';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const browser = await playwright.chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined
});
const someone = 'c'.repeat(64);
const naddr = nip19.naddrEncode({ kind: 30023, pubkey: someone, identifier: 'baked-cod' });
const evil = 'evil.example';
let failed = 0;

/** Open `path` signed out, sign in, and expect to end up on `end`. */
async function step(path, end = path) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const left = [];
  await context.route('**/api/**', (route) => route.fulfill({ status: 503, json: {} }));
  await context.route(`**://${evil}/**`, (route) => {
    left.push(route.request().url());
    return route.fulfill({ body: 'another site' });
  });
  await context.routeWebSocket(/.*/, (ws) => {
    ws.onMessage((raw) => {
      const [type, id] = JSON.parse(String(raw));
      if (type === 'EVENT') ws.send(JSON.stringify(['OK', id.id, true, '']));
      if (type === 'REQ') ws.send(JSON.stringify(['EOSE', id]));
    });
  });
  const page = await context.newPage();
  const here = () => page.url().slice(new URL(BASE).origin.length);
  // Every address the app puts in the address bar, so a later redirect can't hide one.
  const seen = [];
  page.on('framenavigated', (frame) => frame === page.mainFrame() && seen.push(here()));
  try {
    await page.goto(BASE + path);
    await page.waitForURL((url) => url.pathname === '/login', { timeout: 30000 });
    const more = page.getByRole('button', { name: 'More options' });
    await more.waitFor({ timeout: 30000 });
    if ((await more.getAttribute('aria-expanded')) !== 'true') await more.click();
    await page.getByRole('button', { name: 'Sign in by importing a private key' }).click();
    await page.locator('[data-nsec-field]').fill(nip19.nsecEncode(generateSecretKey()));
    seen.length = 0;
    await page.getByRole('button', { name: 'Login', exact: true }).click();
    await page.waitForURL((url) => url.pathname !== '/login', { timeout: 30000 });
    if (seen[0] !== end) throw new Error(`went to ${seen[0]}, not ${end}`);
    if (left.length) throw new Error(`left for ${left[0]}`);
    console.log(`PASS ${path}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${path}\n     ${String(e.message).split('\n')[0]} (now at ${page.url()})`);
  } finally {
    await context.close();
  }
}

const redirect = (to) => `/login?redirect=${encodeURIComponent(to)}`;
const steps = [
  ['/my-kitchen'],
  ['/my-kitchen/planner'],
  ['/my-kitchen/grocery'],
  ['/my-kitchen/grocery/my-list-123?from=planner#dairy'],
  ['/create?draft=draft_123'],
  [`/fork/${naddr}`],
  ['/my-store'],
  ['/my-store/new'],
  ['/my-store/kitchen'],
  ['/my-store/edit/product-123'],
  // Worked before, and still should.
  ['/my-kitchen/pantry'],
  // Not pages on this site: the usual page after signing in instead.
  ...[`https://${evil}/`, `//${evil}/`, `/\\${evil}/`, `/..//${evil}/`, 'javascript:alert(1)'].map(
    (to) => [redirect(to), process.env.QA_START || '/feed']
  )
];
while (steps.length) await Promise.all(steps.splice(0, 6).map((s) => step(...s)));

await browser.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
