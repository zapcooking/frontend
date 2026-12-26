// Browser check: the Renew notice for members who pay by Lightning. The account, the relays and
// every answer from our server are made up, so nothing is paid or posted.
//
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs QA_URL=https://<preview>.pages.dev \
//     node scripts/qa/membership/renew-notice.mjs
//   # Safari's engine: BROWSER=webkit   Screenshots: SHOTS=/some/folder
//
// QA_URL is a build with memberships switched on: a pull request's preview, or `pnpm preview`.
// Needs `nak` on PATH (scripts/qa/lib/localRelays.mjs).
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { generateSecretKey, getPublicKey } from 'nostr-tools';
import { startRelayNet } from '../lib/localRelays.mjs';
import { goTo } from '../lib/goTo.mjs';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { SHOTS, BROWSER = 'chromium' } = process.env;
const BASE = (process.env.QA_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (name, ok, got = '') => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : `  got: ${JSON.stringify(got)}`}`);
};

const SIZES = { phone: { width: 375, height: 740 }, computer: { width: 1280, height: 900 } };
const DAY = 86400_000;
const sk = generateSecretKey();
const pk = getPublicKey(sk);
const net = await startRelayNet();
const browser = await playwright[BROWSER].launch({
  executablePath: process.env.CHROME_PATH || undefined
});
const day = (ms) =>
  new Date(ms).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });

/** `endsIn` is in days. `known`: this browser already has the end date, as after a payment. */
async function visit(name, options, run) {
  const { size = 'phone', dark = false, endsIn = 5, known = true, method = 'lightning' } = options;
  const end = Date.now() + endsIn * DAY;
  const context = await browser.newContext({
    viewport: SIZES[size],
    colorScheme: dark ? 'dark' : 'light',
    serviceWorkers: 'block'
  });
  const server = { end, active: endsIn > 0, signedAsks: 0 };
  await net.route(context);
  await context.route(/^https?:/, (r) =>
    r.request().url().startsWith(BASE) ? r.fallback() : r.abort()
  );
  // The browser reports our local relays as blocked connections.
  await context.route('**/api/csp-report', (r) => r.fulfill({ status: 204 }));
  await context.route('**/api/membership?**', (r) =>
    r.fulfill({
      json: {
        [pk]: {
          active: server.active,
          state: server.active ? 'active' : 'inactive',
          tier: 'standard',
          expiresAt: new Date(server.end).toISOString()
        }
      }
    })
  );
  await context.route('**/api/membership/check-status', (r) => {
    server.signedAsks += 1;
    r.fulfill({
      json: {
        found: true,
        owner: true,
        isActive: server.active,
        isExpired: !server.active,
        member: {
          pubkey: pk,
          tier: 'standard',
          status: 'active',
          subscription_start: new Date(end - 30 * DAY).toISOString(),
          subscription_end: new Date(end).toISOString(),
          payment_method: method
        }
      }
    });
  });
  await context.addInitScript(
    ([p, k, term]) => {
      if (localStorage.getItem('nostrcooking_loggedInPublicKey')) return;
      localStorage.setItem('nostrcooking_loggedInPublicKey', p);
      localStorage.setItem('nostrcooking_privateKey', k);
      if (term) localStorage.setItem(`zapcooking_lightning_term:${p}`, term);
    },
    [
      pk,
      Buffer.from(sk).toString('hex'),
      known ? JSON.stringify({ end, period: 'monthly', closed: [] }) : null
    ]
  );
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  try {
    await run(page, server, end);
  } catch (e) {
    check(name, false, String(e.message).split('\n').slice(0, 3).join(' '));
    await shot(page, `failed-${name.replace(/\W+/g, '-')}`).catch(() => {});
  } finally {
    await context.close();
  }
}
const shot = async (page, name) => {
  if (!SHOTS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
};
const open = (page, path = '/recipes') => goTo(page, `${BASE}${path}`);
const bar = (page) => page.getByTestId('renew-notice');
/** Long enough for the page to have asked about the member. */
const none = async (page) => {
  await page.waitForTimeout(3000);
  return (await bar(page).count()) === 0;
};

for (const size of ['phone', 'computer'])
  for (const dark of [false, true]) {
    const look = `${size}, ${dark ? 'dark' : 'light'}`;
    await visit(`${look}: ending`, { size, dark }, async (page, server, end) => {
      await open(page);
      await bar(page).waitFor();
      const text = await bar(page).locator('p').innerText();
      check(
        `${look}: the words before the end`,
        text === `Your Cook+ ends on ${day(end)}. It won't renew by itself.`,
        text
      );
      const fits = await bar(page).evaluate((el) => {
        const box = el.getBoundingClientRect();
        return el.scrollWidth <= el.clientWidth && box.left >= 0 && box.right <= innerWidth;
      });
      check(`${look}: it fits`, fits);
      check(`${look}: nothing was signed to show it`, server.signedAsks === 0, server.signedAsks);
      await shot(page, `ending-${size}-${dark ? 'dark' : 'light'}`);
    });
    await visit(`${look}: ended`, { size, dark, endsIn: -2 }, async (page, _server, end) => {
      await open(page);
      await bar(page).waitFor();
      const text = await bar(page).locator('p').innerText();
      check(`${look}: the words after`, text === `Your Cook+ ended on ${day(end)}.`, text);
      await shot(page, `ended-${size}-${dark ? 'dark' : 'light'}`);
    });
  }

await visit('Renew', {}, async (page) => {
  await open(page);
  await bar(page).getByRole('link', { name: 'Renew' }).click();
  await page.waitForURL('**/membership/cook-plus-checkout?period=monthly');
  await page.locator('.checkout-price .period', { hasText: '/mo' }).waitFor();
  check('Renew opens checkout with their plan', true);
  check('no notice on checkout', await none(page));
});

await visit('Membership page', {}, async (page) => {
  await open(page, '/membership');
  await bar(page).waitFor();
  check('it shows on the Membership page, where the reminder links', true);
  await shot(page, 'on-membership-page');
});

for (const size of ['phone', 'computer'])
  await visit(`${size}: create button`, { size }, async (page) => {
    const button = page.locator('.create-button');
    await open(page);
    await bar(page).waitFor();
    check(`${size}: the create button makes room for it`, (await button.count()) === 0);
    await bar(page).getByRole('button', { name: 'Close' }).click();
    // The app bar was waiting for the notice, and holds the button back too.
    const appBar = page.locator('.app-banner');
    await appBar.waitFor();
    check(`${size}: the app bar comes only after it`, (await bar(page).count()) === 0);
    await appBar.getByRole('button').click();
    await button.waitFor();
    check(`${size}: the create button is back once both are closed`, true);
    await shot(page, `closed-${size}`);
  });

await visit('close', {}, async (page) => {
  await open(page);
  await bar(page).getByRole('button', { name: 'Close' }).click();
  check('it closes', (await bar(page).count()) === 0);
  await page.reload();
  check('and stays closed after a reload', await none(page));
});

await visit('Settings', { known: false }, async (page, server) => {
  await open(page);
  check('a browser that knows nothing: no notice', await none(page));
  check('and no signature asked for', server.signedAsks === 0);
  await open(page, '/settings');
  await bar(page).waitFor();
  check('it shows once Settings has been opened', true);
  await open(page);
  await bar(page).waitFor();
  check('and on other pages after that', true);
});

await visit('card', { known: false, method: 'stripe' }, async (page) => {
  await open(page, '/settings');
  check('a card member never gets it', await none(page));
});

await visit('early', { endsIn: 8 }, async (page) => {
  await open(page);
  check('8 days before the end: not yet', await none(page));
});

await visit('renewed elsewhere', {}, async (page, server) => {
  server.end += 30 * DAY;
  await open(page);
  check('renewed in another browser: no notice', await none(page));
});

net.verify(check);
await browser.close();
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
