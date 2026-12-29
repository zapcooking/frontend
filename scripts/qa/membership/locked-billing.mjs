// Browser check: the Membership page while the member's passkey is locked. "Manage or cancel
// membership", the name window and "Add to profile" each ask them to unlock, survive a cancelled
// unlock, send nothing by themselves, and work after it. Nothing real is
// touched: the account, the passkey device, billing, names and every other answer are made up.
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
const claims = [];
let name = 'alice_old';
const signer = (request) => {
  const auth = request.headers().authorization ?? '';
  return auth && JSON.parse(atob(auth.split(' ')[1])).pubkey;
};
await context.route('**/*', async (route) => {
  const request = route.request();
  const url = new URL(request.url());
  if (url.origin !== SITE) return route.abort();
  if (url.pathname === '/qa-billing')
    return route.fulfill({ contentType: 'text/html', body: '<h1>Billing page</h1>' });
  if (url.pathname === '/api/stripe/create-portal-session') {
    asked.push({ pubkey: request.postDataJSON().pubkey, signedBy: signer(request) });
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
  if (url.pathname === '/api/nip05/name') return route.fulfill({ json: { name } });
  if (url.pathname === '/api/nip05/check-availability')
    return route.fulfill({ json: { available: true } });
  if (url.pathname === '/api/nip05/claim') {
    const { username, pubkey } = request.postDataJSON();
    claims.push({ username, pubkey, signedBy: signer(request) });
    name = username;
    return route.fulfill({
      json: { success: true, username, nip05: `${username}@zap.cooking` }
    });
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
const cancelNextUnlock = () =>
  page.evaluate(() => {
    const { credentials } = navigator;
    const get = credentials.get.bind(credentials);
    credentials.get = async () => {
      credentials.get = get;
      throw new DOMException('cancelled', 'NotAllowedError');
    };
  });
const profileName = () => JSON.parse(profile.content).nip05;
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

  await cancelNextUnlock();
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

  // The name window. Every page load locks the passkey again.
  const LOCKED = 'Unlock with your passkey, then try again.';
  const reopen = async () => {
    await open('/membership');
    await chipIn(page).first().waitFor();
  };
  await reopen();
  await members.getByRole('button', { name: 'Change name' }).click();
  const dialog = page.getByRole('dialog', { name: 'Change your zap.cooking name' });
  await dialog.getByLabel('Your name').fill('alice_new');
  await dialog.getByText('Available!').waitFor();
  const choose = dialog.getByRole('button', { name: 'Choose this name' });
  await choose.click();
  await dialog.getByText(LOCKED).waitFor();
  const inWindow = chipIn(dialog).locator('.continue-chip-text');
  await inWindow.getByText('Alice').waitFor();
  await page.waitForTimeout(500);
  await shot('name-locked');
  check(
    'name, locked: the whole button text can be read, and it fits',
    (await inWindow.innerText()) === 'Continue as Alice' &&
      (await inWindow.evaluate((el) => el.scrollWidth <= el.clientWidth)) &&
      (await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)),
    await inWindow.innerText()
  );
  check(
    'name, locked: nothing sent, and nothing looks saved',
    claims.length === 0 &&
      (await dialog.getByText('Your name is set').count()) === 0 &&
      (await dialog.getByText('app or extension').count()) === 0,
    claims
  );
  await cancelNextUnlock();
  await chipIn(dialog).click();
  await page.getByText("Passkey sign-in didn't finish").waitFor();
  await page.waitForTimeout(1000);
  await shot('name-cancelled');
  check(
    'name, cancelled: the window, the typed name and the unlock button are still there',
    (await dialog.getByText(LOCKED).isVisible()) &&
      (await dialog.getByLabel('Your name').inputValue()) === 'alice_new',
    await page.getByRole('dialog').count()
  );
  await chipIn(dialog).click();
  await dialog.getByText(LOCKED).waitFor({ state: 'detached' });
  await page.waitForTimeout(1500);
  await shot('name-unlocked');
  check(
    'name, unlocked: the typed name is still there, and nothing was sent by itself',
    (await dialog.getByLabel('Your name').inputValue()) === 'alice_new' && claims.length === 0,
    claims
  );
  const before = profileName();
  await choose.click();
  await page.getByRole('heading', { name: 'Your name is set' }).waitFor();
  check(
    'name, pressed again: saved, signed by the member',
    claims.length === 1 &&
      claims[0].username === 'alice_new' &&
      claims[0].pubkey === pubkey &&
      claims[0].signedBy === pubkey,
    claims
  );
  await page.getByText('Your name is on your profile.').first().waitFor();
  check('name: the profile has it', profileName() === 'alice_new@zap.cooking', [
    before,
    profileName()
  ]);

  // "Add to profile": their name changed since, so the profile has an older one.
  name = 'alice_newer';
  await page.evaluate(() => localStorage.removeItem('zc_saved_name'));
  await reopen();
  const add = members.getByRole('button', { name: 'Add to profile' });
  await add.click();
  await members.getByText(LOCKED).waitFor();
  await chipIn(members).scrollIntoViewIfNeeded();
  await chipIn(members).getByText('Alice').waitFor();
  await shot('add-locked');
  await cancelNextUnlock();
  await chipIn(members).click();
  await page.getByText("Passkey sign-in didn't finish").waitFor();
  await page.waitForTimeout(1000);
  check('add, cancelled: still asks to unlock', await members.getByText(LOCKED).isVisible());
  await chipIn(members).click();
  await add.waitFor();
  await page.waitForTimeout(1500);
  check(
    'add, unlocked: waits for another press',
    (await add.isVisible()) && profileName() === 'alice_new@zap.cooking',
    profileName()
  );
  await add.click();
  await members.getByText('Your name is on your profile.').waitFor();
  check('add, pressed again: the profile has it', profileName() === `${name}@zap.cooking`, [
    profileName()
  ]);

  // The page after payment, for someone without a name.
  name = null;
  await page.evaluate(() => localStorage.removeItem('zc_saved_name'));
  await open('/membership/confirmation?payment_method=lightning&tier=cook');
  await chipIn(page).first().waitFor();
  const card = page.locator('.claim-card');
  await card.getByRole('textbox').fill('alice_paid');
  await card.getByRole('button', { name: 'Choose alice_paid@zap.cooking' }).click();
  await card.getByText(LOCKED).waitFor();
  await chipIn(card).getByText('Alice').waitFor();
  await chipIn(card).scrollIntoViewIfNeeded();
  await shot('paid-locked');
  await chipIn(card).click();
  await card.getByText(LOCKED).waitFor({ state: 'detached' });
  await page.waitForTimeout(1500);
  check(
    'after payment, unlocked: the typed name is still there, and nothing was sent by itself',
    (await card.getByRole('textbox').inputValue()) === 'alice_paid' && claims.length === 1,
    claims
  );
} catch (e) {
  check('the whole run', false, String(e.message).split('\n').slice(0, 3).join(' '));
  await shot('failed');
}
await browser.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
