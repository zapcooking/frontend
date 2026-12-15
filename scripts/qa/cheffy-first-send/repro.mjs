// Issue #1066 repro: send the first Cheffy message the moment the composer appears.
//   CHEFFY_PLAYWRIGHT_MODULE=…/playwright-core/index.mjs node scripts/qa/cheffy-first-send/repro.mjs [runs]
// Env: CHEFFY_QA_URL (default http://127.0.0.1:4173), CHEFFY_LOGIN=nsec|nip07, CHEFFY_ENTRY=page|messenger
import { createRequire } from 'node:module';
const { chromium } = await import(process.env.CHEFFY_PLAYWRIGHT_MODULE || 'playwright');
const require = createRequire(process.cwd() + '/package.json');
const { generateSecretKey, getPublicKey } = require('nostr-tools/pure');
const hex = (b) => Buffer.from(b).toString('hex');
const BASE = process.env.CHEFFY_QA_URL || 'http://127.0.0.1:4173';
const LOGIN = process.env.CHEFFY_LOGIN || 'nsec';
const ENTRY = process.env.CHEFFY_ENTRY || 'page';
const RUNS = Number(process.argv[2] || 3);
const VERBOSE = process.env.CHEFFY_VERBOSE === '1';

const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH || undefined });
let failures = 0;
for (let run = 1; run <= RUNS; run++) {
  const sk = generateSecretKey();
  const pk = getPublicKey(sk);
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await ctx.routeWebSocket(/^wss?:\/\//, (ws) => {
    ws.onMessage((raw) => {
      let m;
      try { m = JSON.parse(String(raw)); } catch { return; }
      if (m[0] === 'REQ') ws.send(JSON.stringify(['EOSE', m[1]]));
      else if (m[0] === 'EVENT') ws.send(JSON.stringify(['OK', m[1].id, true, '']));
    });
  });
  const active = { active: true, tier: 'cook_plus', state: 'active', expiresAt: '2027-12-31T00:00:00Z' };
  await ctx.route('**/api/membership**', (r) => r.fulfill({ json: { [pk]: active } }));
  const zappy = [];
  await ctx.route('**/api/zappy**', (r) => {
    zappy.push(r.request().postData());
    return r.fulfill({ json: { ok: true, output: 'Synthetic Cheffy reply.' } });
  });
  await ctx.addInitScript(({ pk, sk, login }) => {
    localStorage.setItem('nostrcooking_loggedInPublicKey', pk);
    if (login === 'nsec') localStorage.setItem('nostrcooking_privateKey', sk);
    else if (login === 'nip07-missing') localStorage.setItem('nostrcooking_authMethod', 'nip07');
    else {
      localStorage.setItem('nostrcooking_authMethod', 'nip07');
      window.nostr = {
        getPublicKey: async () => pk,
        signEvent: async (e) => ({ ...e, pubkey: pk, id: '0'.repeat(64), sig: '0'.repeat(128) })
      };
    }
  }, { pk, sk: hex(sk), login: LOGIN });
  const page = await ctx.newPage();
  const logs = [];
  page.on('console', (m) => logs.push(m.type() + ': ' + m.text().slice(0, 200)));
  page.on('pageerror', (e) => logs.push('pageerror: ' + e.message));
  const t0 = Date.now();
  let box;
  if (ENTRY === 'page') {
    await page.goto(BASE + '/cheffy');
    box = page.locator('#cheffy-input');
  } else {
    await page.goto(BASE + '/my-kitchen');
    await page.getByRole('button', { name: 'Kitchen help' }).first().click({ timeout: 20000 });
    await page.getByRole('menuitem', { name: /Ask Cheffy/ }).click();
    box = page.locator('[aria-labelledby="cheffy-dialog-title"] textarea');
  }
  await box.waitFor({ timeout: 30000 });
  const tReady = Date.now() - t0;
  await box.fill('What can I make with eggs and spinach?');
  await box.press('Enter');
  await page.waitForTimeout(LOGIN === 'nip07-missing' ? 9000 : 6000);
  const bubbles = await page.getByText('What can I make with eggs and spinach?').count();
  const draft = await box.inputValue().catch(() => '?');
  const shot = process.env.CHEFFY_SHOT_DIR;
  if (shot) await page.screenshot({ path: `${shot}/first-send-${ENTRY}-${LOGIN}-${run}.png` });
  const retry = await page.getByRole('button', { name: /Try again/i }).count();
  const signInLine = await page.getByTestId('cheffy-held-message').count();
  if (LOGIN === 'nip07-missing') {
    // No extension: the restore fails. Nothing may be sent; the message must stay visible
    // (in the thread with Try again, or back in the composer).
    const visible = bubbles > 0 || draft.includes('eggs and spinach') || signInLine > 0;
    const ok2 = zappy.length === 0 && visible;
    if (!ok2) failures++;
    console.log(`run ${run} [${ENTRY}/${LOGIN}] composer at ${tReady}ms → zappy=${zappy.length} bubble=${bubbles} draft=${JSON.stringify(draft)} retry=${retry} signInLine=${signInLine} ${ok2 ? 'OK (kept, not sent)' : 'LOST'}`);
    await ctx.close();
    continue;
  }
  const ok = zappy.length === 1 && bubbles > 0;
  if (!ok) failures++;
  console.log(`run ${run} [${ENTRY}/${LOGIN}] composer at ${tReady}ms → zappy=${zappy.length} bubble=${bubbles} draft=${JSON.stringify(draft)} ${ok ? 'OK' : 'DROPPED'}`);
  if (VERBOSE || !ok) for (const l of logs.filter((l) => /1066|cheffy|error|snag|NDK|auth|session/i.test(l)).slice(0, 40)) console.log('   ' + l);
  await ctx.close();
}
await browser.close();
console.log(`${failures}/${RUNS} dropped`);
process.exit(failures ? 1 : 0);
