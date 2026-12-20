// Browser check: opening Cheffy while the account's passkey is locked asks the person to
// unlock, then loads their free messages by itself.
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/cheffy-locked-passkey/demo.mjs
//   # another host: QA_URL=https://…
//
// The app is served at zap.cooking, because passkeys only work there. Throwaway accounts, a
// pretend passkey device (Chromium only), and every relay and API faked, so nothing is published.
import { generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const SITE = 'https://zap.cooking';
const browser = await playwright.chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined
});
const ERROR = /could not be checked/i;
const PROMPT = 'Unlock with your passkey to cook with Cheffy.';
let failed = 0;

async function device() {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 1280, height: 900 }
  });
  context.setDefaultTimeout(15000);
  // Answered already, so the notification question isn't part of this.
  await context.grantPermissions(['notifications'], { origin: SITE });
  const d = { context, members: new Set(), left: {}, broken: false, asked: [], memberships: true };
  await context.routeWebSocket(/.*/, (ws) => {
    ws.onMessage((raw) => {
      const [type, body] = JSON.parse(String(raw));
      if (type === 'EVENT') ws.send(JSON.stringify(['OK', body.id, true, '']));
      if (type === 'REQ') ws.send(JSON.stringify(['EOSE', body]));
    });
  });
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== SITE) return route.abort();
    if (url.pathname === '/qa-blank')
      return route.fulfill({ contentType: 'text/html', body: 'blank' });
    if (url.pathname === '/api/zappy/trial-status') {
      const { pubkey } = JSON.parse(atob(request.headers().authorization.split(' ')[1]));
      d.asked.push(pubkey);
      if (d.broken) return route.fulfill({ status: 503, json: {} });
      return route.fulfill({ json: { remaining: d.left[pubkey] ?? 3, limit: 3 } });
    }
    if (url.pathname === '/api/membership') {
      while (!d.memberships) await new Promise((resolve) => setTimeout(resolve, 50));
      const asked = url.searchParams.get('pubkeys').split(',');
      const answer = (pk) =>
        d.members.has(pk)
          ? { active: true, state: 'active', tier: 'cook_plus', expiresAt: '2030-01-01T00:00:00Z' }
          : { active: false, state: 'inactive' };
      return route
        .fulfill({ json: Object.fromEntries(asked.map((pk) => [pk, answer(pk)])) })
        .catch(() => {}); // the page closed
    }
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
  // Kitchen help is hidden once the app knows the passkey is locked, so the chat window can
  // only be opened before that. This makes it take a moment longer to find out.
  await context.addInitScript(() => {
    if (location.pathname !== '/my-kitchen') return;
    const now = PublicKeyCredential.getClientCapabilities?.bind(PublicKeyCredential);
    PublicKeyCredential.getClientCapabilities = async () => {
      while (!document.querySelector('[aria-labelledby="cheffy-dialog-title"]'))
        await new Promise((done) => setTimeout(done, 50));
      await new Promise((done) => setTimeout(done, 500));
      return now ? now() : {};
    };
  });
  d.page = await context.newPage();
  d.cdp = await context.newCDPSession(d.page);
  await d.cdp.send('WebAuthn.enable');
  await d.cdp.send('WebAuthn.addVirtualAuthenticator', {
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
  return d;
}

const open = (d, path) => d.page.goto(SITE + path, { waitUntil: 'domcontentloaded' });
const me = (d) => d.page.evaluate(() => localStorage.getItem('nostrcooking_loggedInPublicKey'));
const chipIn = (place) => place.getByRole('button', { name: /^Continue( |$)/ });

/** Sign up with a passkey and unlock once, so only the passkey can open the key. */
async function makeLockedAccount(d) {
  const { page } = d;
  await open(d, '/login?join=1');
  await page.locator('#signup-name').fill('Alice');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('button', { name: /^Protect with/ }).click();
  const finish = page.getByRole('button', { name: 'Finish', exact: true });
  await finish.waitFor();
  // The copy of the key couldn't be uploaded, so it asks for a backup key.
  await page
    .getByRole('button', { name: /reveal/i })
    .first()
    .click({ timeout: 3000 })
    .catch(() => {});
  const download = page.getByRole('button', { name: /download/i }).first();
  if (await download.isVisible()) await download.click();
  await finish.click();
  await page.waitForFunction(() => localStorage.getItem('nostrcooking_loggedInPublicKey'));
  const pubkey = await me(d);
  await open(d, '/feed');
  await chipIn(page).first().click();
  await page.waitForFunction(() => !localStorage.getItem('nostrcooking_privateKey'));
  await open(d, '/qa-blank');
  d.asked.length = 0;
  return pubkey;
}

const PLACES = {
  page: {
    async open(d) {
      await open(d, '/cheffy');
      return d.page.locator('#app-content');
    },
    ready: (place, left) => place.getByText(`${left} of 3 free messages left`).waitFor(),
    composer: (place) => place.locator('#cheffy-input').waitFor()
  },
  'chat window': {
    async open(d) {
      await open(d, '/my-kitchen');
      await d.page.getByRole('button', { name: 'Kitchen help' }).first().click();
      await d.page.getByRole('menuitem', { name: /Ask Cheffy/ }).click();
      return d.page.locator('[aria-labelledby="cheffy-dialog-title"]');
    },
    ready: (place) => place.locator('textarea').waitFor(),
    composer: (place) => place.locator('textarea').waitFor()
  }
};

/** Opens Cheffy with the passkey locked, and checks it asks for that and shows no error. */
async function openLocked(d, where) {
  const place = await PLACES[where].open(d);
  await place.getByText(PROMPT).waitFor();
  await noError(d, place);
  return place;
}
async function noError(d, place) {
  await d.page.waitForTimeout(1000);
  if (await place.getByText(ERROR).count()) throw new Error('shows an error');
  if (d.asked.length) throw new Error('asked the server while locked');
}

const steps = {
  'unlocking loads the free messages': async (d, where) => {
    const pubkey = await makeLockedAccount(d);
    const place = await openLocked(d, where);
    d.left[pubkey] = 2;
    await chipIn(place).click();
    await PLACES[where].ready(place, 2);
    if (d.asked.join() !== pubkey) throw new Error(`asked for ${d.asked.length} accounts`);
  },
  'cancelling keeps asking, with no error': async (d, where) => {
    await makeLockedAccount(d);
    const place = await openLocked(d, where);
    await d.page.evaluate(() => {
      const { credentials } = navigator;
      const get = credentials.get.bind(credentials);
      credentials.get = async () => {
        credentials.get = get;
        throw new DOMException('cancelled', 'NotAllowedError');
      };
    });
    await chipIn(place).click();
    await d.page.getByText("Passkey sign-in didn't finish").waitFor();
    await place.getByText(PROMPT).waitFor();
    await noError(d, place);
    await chipIn(place).click();
    await PLACES[where].ready(place, 3);
  },
  'unlocking a Cook+ account': async (d, where) => {
    d.members.add(await makeLockedAccount(d));
    // Found to be a member only after unlocking.
    d.memberships = where === 'page';
    if (where === 'page') {
      // Known to be a member while still locked: never asked about free messages.
      const place = await PLACES.page.open(d);
      await chipIn(d.page).first().waitFor();
      if (await place.getByText(PROMPT).count()) throw new Error('offers free messages');
      await chipIn(d.page).first().click();
      await PLACES.page.composer(place);
      await noError(d, place);
      return;
    }
    const place = await openLocked(d, where);
    await chipIn(place).click();
    d.memberships = true;
    await PLACES[where].composer(place);
    await d.page.waitForTimeout(1500);
    if (await place.getByText(/free message/i).count()) throw new Error('still a free sample');
  },
  'switching to another account': async (d, where) => {
    const alice = await makeLockedAccount(d);
    const place = await openLocked(d, where);
    const secret = generateSecretKey();
    const bob = getPublicKey(secret);
    d.left = { [alice]: 1, [bob]: 2 };
    await d.page.evaluate(() => {
      const link = document.createElement('a');
      link.href = '/login?redirect=/cheffy';
      document.body.append(link);
      link.click();
      link.remove();
    });
    const { page } = d;
    const more = page.getByRole('button', { name: 'More options' });
    await more.waitFor();
    if ((await more.getAttribute('aria-expanded')) !== 'true') await more.click();
    await page.getByRole('button', { name: 'Sign in by importing a private key' }).click();
    await page.locator('[data-nsec-field]').fill(nip19.nsecEncode(secret));
    await page.getByRole('button', { name: 'Login', exact: true }).click();
    await page
      .getByRole('button', { name: /replace/i })
      .first()
      .click();
    await page.waitForFunction(
      (pubkey) => localStorage.getItem('nostrcooking_loggedInPublicKey') === pubkey,
      bob
    );
    if (where === 'page') await PLACES.page.ready(page.locator('#app-content'), 2);
    else await PLACES[where].ready(await PLACES[where].open(d), 2);
    if (d.asked.includes(alice)) throw new Error("asked about the first account's messages");
    if (await place.getByText(PROMPT).count()) throw new Error('still asks to unlock');
  },
  'a real failure still offers Try again': async (d, where) => {
    await makeLockedAccount(d);
    const place = await openLocked(d, where);
    d.broken = true;
    await chipIn(place).click();
    await place.getByText(ERROR).waitFor();
    d.broken = false;
    await place.getByRole('button', { name: 'Try again' }).click();
    await PLACES[where].ready(place, 3);
  }
};

async function step(name, where, run) {
  const d = await device();
  const label = `${name} (${where})`;
  try {
    await run(d, where);
    console.log(`PASS ${label}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${label}\n     ${String(e.message).slice(0, 400)}`);
    if (process.env.SHOTS)
      await d.page.screenshot({ path: `${process.env.SHOTS}/${label.replace(/\W+/g, '-')}.png` });
  } finally {
    await d.context.close();
  }
}

const all = Object.entries(steps).flatMap(([name, run]) =>
  Object.keys(PLACES).map((where) => [name, where, run])
);
while (all.length) await Promise.all(all.splice(0, 5).map((s) => step(...s)));

await browser.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
