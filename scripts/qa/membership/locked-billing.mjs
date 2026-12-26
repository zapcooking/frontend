// Browser check: "Manage or cancel membership" while the member's passkey is locked. It asks
// them to unlock, survives a cancelled unlock, and then opens billing. Nothing real is
// touched: the account, the passkey device, billing and every other answer are made up.
//
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs QA_URL=https://<preview>.pages.dev \
//     node scripts/qa/membership/locked-billing.mjs
//   # Screenshots: SHOTS=/some/folder
//
// QA_URL is a build with MEMBERSHIP_ENABLED=true. It is shown as zap.cooking, because passkeys
// only work there. Chromium only: the pretend passkey device is Chromium's.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { SHOTS } = process.env;
const BASE = (process.env.QA_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
const SITE = 'https://zap.cooking';
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (name, ok, got = '') => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : `  got: ${JSON.stringify(got)}`}`);
};

const browser = await playwright.chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined
});
const context = await browser.newContext({
  serviceWorkers: 'block',
  viewport: { width: 375, height: 740 }
});
context.setDefaultTimeout(20000);
await context.grantPermissions(['notifications'], { origin: SITE });
let profile; // the one signing up publishes: every relay has it from then on
await context.routeWebSocket(/.*/, (ws) => {
  ws.onMessage((raw) => {
    const [type, body, ...filters] = JSON.parse(String(raw));
    if (type === 'EVENT') {
      if (body.kind === 0) profile = body;
      ws.send(JSON.stringify(['OK', body.id, true, '']));
    }
    if (type === 'REQ') {
      const wanted = (f) => f.kinds?.includes(0) && f.authors?.includes(profile?.pubkey);
      if (filters.some(wanted)) ws.send(JSON.stringify(['EVENT', body, profile]));
      ws.send(JSON.stringify(['EOSE', body]));
    }
  });
});
const asked = [];
await context.route('**/*', async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  if (url.origin !== SITE) return route.abort();
  if (url.pathname === '/qa-billing')
    return route.fulfill({ contentType: 'text/html', body: '<h1>Billing page</h1>' });
  if (url.pathname === '/api/stripe/create-portal-session') {
    const auth = request.headers().authorization ?? '';
    asked.push({
      pubkey: request.postDataJSON().pubkey,
      signedBy: auth && JSON.parse(atob(auth.split(' ')[1])).pubkey
    });
    return route.fulfill({ json: { url: `${SITE}/qa-billing` } });
  }
  if (url.pathname === '/api/membership') {
    const all = url.searchParams.get('pubkeys').split(',');
    const member = {
      active: true,
      state: 'active',
      tier: 'cook_plus',
      expiresAt: new Date(Date.now() + 31 * 86400_000).toISOString()
    };
    return route.fulfill({ json: Object.fromEntries(all.map((pk) => [pk, member])) });
  }
  if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 503, json: {} });
  try {
    const response = await route.fetch({ url: BASE + url.pathname + url.search, maxRedirects: 0 });
    await route.fulfill({ response });
  } catch {
    await route.abort().catch(() => {}); // the page closed
  }
});
const page = await context.newPage();
const cdp = await context.newCDPSession(page);
await cdp.send('WebAuthn.enable');
await cdp.send('WebAuthn.addVirtualAuthenticator', {
  options: {
    protocol: 'ctap2',
    ctap2Version: 'ctap2_1',
    transport: 'internal',
    hasResidentKey: true,
    hasUserVerification: true,
    isUserVerified: true,
    hasPrf: true,
    automaticPresenceSimulation: true
  }
});
const open = (path) => page.goto(SITE + path, { waitUntil: 'domcontentloaded' });
const chipIn = (place) => place.getByRole('button', { name: /^Continue( |$)/ });
const shot = async (name) => {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) });
};

try {
  // Sign up with a passkey and unlock once, so only the passkey can open the key.
  await open('/login?join=1');
  await page.locator('#signup-name').fill('Alice');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('button', { name: /^Protect with/ }).click();
  const finish = page.getByRole('button', { name: 'Finish', exact: true });
  await finish.waitFor();
  await page
    .getByRole('button', { name: /reveal/i })
    .first()
    .click({ timeout: 3000 })
    .catch(() => {});
  const download = page.getByRole('button', { name: /download/i }).first();
  if (await download.isVisible()) await download.click();
  await finish.click();
  await page.waitForFunction(() => localStorage.getItem('nostrcooking_loggedInPublicKey'));
  const pubkey = await page.evaluate(() => localStorage.getItem('nostrcooking_loggedInPublicKey'));
  await open('/feed');
  await chipIn(page).first().click();
  await page.waitForFunction(() => !localStorage.getItem('nostrcooking_privateKey'));

  await open('/membership');
  await chipIn(page).first().waitFor(); // the header knows the passkey is locked
  const members = page.getByTestId('members-page');
  const manage = page.getByRole('button', { name: 'Manage or cancel membership' });
  const says = members.getByText('Unlock with your passkey');
  await manage.click();
  await says.waitFor();
  await chipIn(members).scrollIntoViewIfNeeded();
  const label = chipIn(members).locator('.continue-chip-text');
  await label.getByText('Alice').waitFor();
  await shot('locked');
  check(
    'locked: the whole button text can be read',
    (await label.innerText()) === 'Continue as Alice' &&
      (await label.evaluate((el) => el.scrollWidth <= el.clientWidth)),
    await label.innerText()
  );
  check('locked: asks to unlock, support by email is there', true);
  check('locked: billing was not asked', asked.length === 0, asked);
  check(
    'locked: the email names the account',
    (await members.locator('.manage a').getAttribute('href')).includes(pubkey)
  );

  await page.evaluate(() => {
    const { credentials } = navigator;
    const get = credentials.get.bind(credentials);
    credentials.get = async () => {
      credentials.get = get;
      throw new DOMException('cancelled', 'NotAllowedError');
    };
  });
  await chipIn(members).click();
  await page.getByText("Passkey sign-in didn't finish").waitFor();
  await page.waitForTimeout(1000);
  await shot('cancelled');
  check('cancelled: still the members page, still offers to unlock', await says.isVisible());

  await chipIn(members).click();
  await says.waitFor({ state: 'detached' });
  await shot('unlocked');
  await manage.click();
  await page.waitForURL('**/qa-billing');
  check(
    'unlocked: billing opens, signed by the member',
    asked.length === 1 && asked[0].pubkey === pubkey && asked[0].signedBy === pubkey,
    asked
  );
} catch (e) {
  check('the whole run', false, String(e.message).split('\n').slice(0, 3).join(' '));
  await shot('failed');
}
await browser.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
