// Browser check: signing in doesn't wait for the "allow notifications?" question.
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/notification-question/demo.mjs
//   # another host: QA_URL=https://…   Safari's engine (no passkey steps): BROWSER=webkit
//
// The question is a pretend one that stays open until a step answers it. The app is served
// at zap.cooking, because passkeys only work there. Throwaway keys, a pretend passkey
// device, and every relay and API faked, so nothing is published.
//
// Without the fix, the first and last kinds of visit fail while the question is open.
import { generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const SITE = 'https://zap.cooking';
const engine = process.env.BROWSER || 'chromium';
const browser = await playwright[engine].launch({
  executablePath: process.env.CHROME_PATH || undefined
});
const ANSWERS = [null, 'granted', 'denied', 'default'];
const SAY = { granted: 'allowed', denied: 'blocked', default: 'dismissed' };
let failed = 0;

async function device() {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 1280, height: 900 }
  });
  context.setDefaultTimeout(15000);
  await context.addInitScript(() => {
    const asked = [];
    window.__answer = (said) => {
      Notification.permission = said;
      for (const done of asked.splice(0)) done(said);
    };
    window.__asked = 0;
    window.Notification = class {
      static permission = localStorage.getItem('qa_permission') || 'default';
      static requestPermission() {
        window.__asked++;
        return new Promise((done) => asked.push(done));
      }
    };
  });
  await context.routeWebSocket(/.*/, (ws) => {
    ws.onMessage((raw) => {
      const [type, body] = JSON.parse(String(raw));
      if (type === 'EVENT') ws.send(JSON.stringify(['OK', body.id, true, '']));
      if (type === 'REQ') ws.send(JSON.stringify(['EOSE', body]));
    });
  });
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== SITE) return route.abort();
    if (url.pathname === '/qa-blank')
      return route.fulfill({ contentType: 'text/html', body: 'blank' });
    if (url.pathname === '/api/zappy/trial-status')
      return route.fulfill({ json: { remaining: 3, limit: 3 } });
    if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 503, json: {} });
    try {
      const response = await route.fetch({
        url: BASE + url.pathname + url.search,
        maxRedirects: 0
      });
      await route.fulfill({ response });
    } catch {
      await route.abort().catch(() => {}); // the page closed
    }
  });
  const page = await context.newPage();
  return { context, page };
}

const stored = (page, key) => page.evaluate((k) => localStorage.getItem(k), key);
const asked = (page) => page.waitForFunction(() => window.__asked === 1);
const open = (page, path) => page.goto(SITE + path, { waitUntil: 'domcontentloaded' });
const freeMessages = (page) => page.getByText('3 of 3 free messages left').waitFor();

/** Answers the question, if this step does, and checks it was asked once. */
async function answer(page, said) {
  await asked(page);
  if (said) await page.evaluate((s) => window.__answer(s), said);
}
async function onceOnly(page, said) {
  const times = await page.evaluate(() => window.__asked);
  if (times !== 1) throw new Error(`asked ${times} times`);
  const marked = await stored(page, 'zc_notification_permission_requested');
  if (marked !== (said ? 'true' : null)) throw new Error(`marked as asked: ${marked}`);
}

async function step(name, said, run) {
  const { context, page } = await device();
  const label = `${name}, question ${said ? SAY[said] : 'still open'}`;
  try {
    await run(page, said);
    await onceOnly(page, said);
    console.log(`PASS ${label}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${label}\n     ${String(e.message).slice(0, 400)}`);
    if (process.env.SHOTS)
      await page.screenshot({ path: `${process.env.SHOTS}/${label.replace(/\W+/g, '-')}.png` });
  } finally {
    await context.close();
  }
}

/** Someone whose browser already has their key opens Cheffy. */
async function signedIn(page, said) {
  const secret = generateSecretKey();
  await open(page, '/qa-blank');
  await page.evaluate(
    ([key, pubkey]) => {
      localStorage.setItem('nostrcooking_privateKey', key);
      localStorage.setItem('nostrcooking_loggedInPublicKey', pubkey);
    },
    [Buffer.from(secret).toString('hex'), getPublicKey(secret)]
  );
  await open(page, '/cheffy');
  await answer(page, said);
  await freeMessages(page);
  if ((await stored(page, 'nostrcooking_loggedInPublicKey')) !== getPublicKey(secret))
    throw new Error('signed in as someone else');
}

/** Someone with no account here signs in, then lands on Cheffy. */
async function firstSignIn(page, said) {
  const secret = generateSecretKey();
  await open(page, '/login?redirect=/cheffy');
  await answer(page, said);
  const more = page.getByRole('button', { name: 'More options' });
  await more.waitFor();
  if ((await more.getAttribute('aria-expanded')) !== 'true') await more.click();
  await page.getByRole('button', { name: 'Sign in by importing a private key' }).click();
  await page.locator('[data-nsec-field]').fill(nip19.nsecEncode(secret));
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await freeMessages(page);
  if ((await stored(page, 'nostrcooking_loggedInPublicKey')) !== getPublicKey(secret))
    throw new Error('signed in as someone else');
}

/** Someone whose key is locked by a passkey: nothing opens until they tap Continue. */
async function lockedPasskey(page, said) {
  const cdp = await page.context().newCDPSession(page);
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
  const chip = page.getByRole('button', { name: /^Continue (as|with)/ }).first();
  // Set up: sign up, and unlock once, so only the passkey can open the key.
  await open(page, '/qa-blank');
  await page.evaluate(() => localStorage.setItem('qa_permission', 'denied'));
  await open(page, '/login?join=1');
  await page.locator('#signup-name').fill('Alice');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('button', { name: /^Protect with/ }).click();
  const finish = page.getByRole('button', { name: 'Finish', exact: true });
  const key = () => page.evaluate(() => localStorage.getItem('nostrcooking_loggedInPublicKey'));
  await finish.waitFor();
  await backupKeyIfAsked(page);
  await finish.click();
  await page.waitForFunction(() => localStorage.getItem('nostrcooking_loggedInPublicKey'));
  const me = await key();
  await open(page, '/feed');
  await chip.click();
  await page.waitForFunction(() => !localStorage.getItem('nostrcooking_privateKey'));

  // The visit being checked.
  await open(page, '/qa-blank');
  await page.evaluate(() => {
    localStorage.removeItem('qa_permission');
    localStorage.removeItem('zc_notification_permission_requested');
  });
  await open(page, '/cheffy');
  await answer(page, said);
  await chip.waitFor();
  if (await stored(page, 'nostrcooking_privateKey')) throw new Error('the key was left unlocked');
  await chip.click();
  await page.waitForFunction(() => !document.querySelector('.continue-chip'));
  // Before Cheffy waited for the unlock (cheffy-locked-passkey), they needed "Try again".
  const again = page.getByRole('button', { name: 'Try again' });
  await page.getByText('3 of 3 free messages left').or(again).waitFor();
  if (await again.isVisible()) await again.click();
  await freeMessages(page);
  if ((await key()) !== me) throw new Error('unlocked someone else');
}

/** The sign-up asks for a backup key when the copy of the key couldn't be uploaded. */
async function backupKeyIfAsked(page) {
  const download = page.getByRole('button', { name: /download/i }).first();
  await page
    .getByRole('button', { name: /reveal/i })
    .first()
    .click({ timeout: 3000 })
    .catch(() => {});
  if (await download.isVisible()) await download.click();
}

const steps = ANSWERS.flatMap((said) => [
  ['signed in already', said, signedIn],
  ['signing in for the first time', said, firstSignIn],
  ...(engine === 'chromium' ? [['locked by a passkey', said, lockedPasskey]] : [])
]);
while (steps.length) await Promise.all(steps.splice(0, 4).map((s) => step(...s)));

await browser.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
