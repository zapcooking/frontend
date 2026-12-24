// Browser check: the Market is out of the menus, and who still gets My Store.
//
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs QA_URL=https://<preview>.pages.dev \
//     node scripts/qa/hide-market/demo.mjs
//   # Safari's engine: BROWSER=webkit   Screenshots: SHOTS=/some/folder
//
// Accounts made for the run; every relay, API and other website is faked, so nothing is published.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { goTo } from '../lib/goTo.mjs';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { SHOTS, BROWSER = 'chromium' } = process.env;
const BASE = (process.env.QA_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const secret = generateSecretKey();
const me = getPublicKey(secret);
const now = Math.floor(Date.now() / 1000);
const make = (kind, content, tags, ago) =>
  finalizeEvent({ kind, content, tags, created_at: now - ago }, secret);
const YEAR = 365 * 86400;
const store = make(30017, JSON.stringify({ name: 'Ana’s Pantry Shop' }), [['d', 'shop']], YEAR);
const listing = make(
  30402,
  'Smoked salt',
  [
    ['d', 'salt'],
    ['title', 'Smoked salt'],
    ['price', '1000', 'SATS'],
    ['image', 'https://image.example/1.png']
  ],
  YEAR
);

const matches = (f, e) =>
  (!f.ids || f.ids.includes(e.id)) &&
  (!f.kinds || f.kinds.includes(e.kind)) &&
  (!f.authors || f.authors.includes(e.pubkey)) &&
  (!f.since || e.created_at >= f.since) &&
  (!f.until || e.created_at <= f.until) &&
  Object.entries(f).every(
    ([k, v]) => k[0] !== '#' || e.tags.some((t) => t[0] === k[1] && v.includes(t[1]))
  );
let failed = 0;
const check = (what, ok, got = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${ok ? '' : `  got: ${JSON.stringify(got)}`}`);
};
const browser = await playwright[BROWSER].launch({
  executablePath: process.env.CHROME_PATH || undefined
});
const SIZES = { phone: { width: 390, height: 844 }, computer: { width: 1280, height: 900 } };

async function visit(name, options, run) {
  const { size = 'phone', signedIn = true, member = true, events = [], down = false } = options;
  const world = { member, events, down };
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: SIZES[size] });
  await context.route(/^https?:/, (r) =>
    r.request().url().startsWith(BASE) ? r.fallback() : r.abort()
  );
  await context.route('**/api/**', (r) => r.fulfill({ status: 503, json: {} }));
  await context.route('**/api/membership?**', (r) =>
    world.member === null
      ? r.fulfill({ status: 503, json: {} })
      : r.fulfill({ json: { [me]: { active: world.member, tier: 'cook_plus' } } })
  );
  await context.route('**/api/membership/check-status', (r) =>
    world.member === null
      ? r.fulfill({ status: 503, json: {} })
      : r.fulfill({ json: { isActive: world.member } })
  );
  await context.routeWebSocket(/.*/, (ws) => {
    // One of the Market's two relays is down when `down` is set.
    const dead = () => world.down && ws.url().includes('relay.nostr.net');
    if (dead()) return ws.close();
    ws.onMessage((raw) => {
      const [type, id, ...filters] = JSON.parse(String(raw));
      if (type === 'EVENT') ws.send(JSON.stringify(['OK', id.id, true, '']));
      if (type !== 'REQ') return;
      for (const e of world.events)
        if (filters.some((f) => matches(f, e))) ws.send(JSON.stringify(['EVENT', id, e]));
      ws.send(JSON.stringify(['EOSE', id]));
    });
  });
  if (signedIn)
    await context.addInitScript(
      ([p, k]) => {
        localStorage.setItem('nostrcooking_loggedInPublicKey', p);
        localStorage.setItem('nostrcooking_privateKey', k);
        localStorage.setItem('zc_seller_ack', '1');
      },
      [me, Buffer.from(secret).toString('hex')]
    );
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  try {
    await run(page, world);
  } catch (e) {
    check(name, false, String(e.message).split('\n').slice(0, 2).join(' '));
    await shot(page, `failed-${name.replace(/\W+/g, '-')}`);
  } finally {
    await context.close();
  }
}
const shot = async (page, name) => {
  if (!SHOTS) return;
  await page.waitForTimeout(500);
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
};
const says = (page, text) => page.getByText(text).first().waitFor();
const CLOSED = "Stores aren't available right now";
const PAGES = ['/my-store', '/my-store/kitchen', '/my-store/new'];

for (const size of ['phone', 'computer'])
  for (const signedIn of [true, false]) {
    const who = `${size}, signed ${signedIn ? 'in' : 'out'}`;
    await visit(`menu: ${who}`, { size, signedIn }, async (page) => {
      await goTo(page, `${BASE}/recipes`);
      // Buttons are on screen before the app's code runs, so an early tap does nothing.
      const tapUntil = async (done, button) => {
        for (let i = 0; i < 20 && !(await done()); i++) {
          await button.click();
          await page.waitForTimeout(500);
        }
      };
      if (size === 'phone')
        await tapUntil(
          () => page.getByRole('dialog', { name: 'Navigation' }).isVisible(),
          page.getByRole('button', { name: 'Open navigation menu' })
        );
      const community = page
        .getByRole('button', { name: /^Community/ })
        .filter({ visible: true })
        .first();
      await community.waitFor();
      await tapUntil(
        async () => (await community.getAttribute('aria-expanded')) === 'true',
        community
      );
      await page.getByRole('link', { name: 'Polls' }).filter({ visible: true }).first().waitFor();
      check(`menu: ${who}: no Market`, (await page.locator('a[href^="/market"]').count()) === 0);
      await shot(page, `menu-${size}-signed-${signedIn ? 'in' : 'out'}`);
    });
  }

for (const [who, options] of [
  ['not a member', { member: false }],
  ['not a member, with a store', { member: false, events: [store] }],
  ['a member with neither', {}]
])
  await visit(who, options, async (page) => {
    for (const path of PAGES) {
      await goTo(page, BASE + path);
      await says(page, CLOSED);
      const all = await page.locator('#app-scroll').innerText();
      check(`${who}: ${path} shows the message`, !/View Membership|Create/.test(all), all);
      check(
        `${who}: ${path} links to recipes and support`,
        (await page.getByRole('link', { name: 'Back to recipes' }).getAttribute('href')) ===
          '/explore' &&
          (await page.getByRole('link', { name: 'Contact support.' }).getAttribute('href')) ===
            '/support'
      );
      await shot(page, `closed-${who.replace(/\W+/g, '-')}${path.replace(/\//g, '-')}`);
    }
  });

await visit('a member with only a store', { events: [store] }, async (page) => {
  await goTo(page, `${BASE}/my-store`);
  await says(page, 'Ana’s Pantry Shop');
  await shot(page, 'store-only');
  await goTo(page, `${BASE}/my-store/kitchen`);
  await page.getByRole('heading', { name: 'Edit Store' }).waitFor();
  check('store only: can open and edit it', true);
});
await visit('a member with only an old listing', { events: [listing] }, async (page) => {
  await goTo(page, `${BASE}/my-store/new`);
  await page.getByRole('heading', { name: 'Create New Product' }).waitFor();
  await goTo(page, `${BASE}/my-store`);
  await page.getByRole('link', { name: 'New Product' }).waitFor();
  check('old listing only: today’s pages', (await page.getByText(CLOSED).count()) === 0);
});
await visit('a failed lookup', { down: true }, async (page, world) => {
  for (const path of PAGES) {
    await goTo(page, BASE + path);
    await says(page, "We couldn't check whether you have a store.");
    check(`failed lookup: ${path}: not the message`, (await page.getByText(CLOSED).count()) === 0);
  }
  await shot(page, 'failed-lookup');
  world.down = false;
  await page.getByRole('button', { name: 'Try again' }).click();
  await says(page, CLOSED);
  check('failed lookup: Try again asks again', true);
});
await visit(
  'listings only, one relay down',
  { events: [listing], down: true },
  async (page, world) => {
    const failed = "We couldn't load your store right now.";
    for (const path of ['/my-store', '/my-store/kitchen']) {
      world.down = true;
      await goTo(page, BASE + path);
      await says(page, failed);
      await page.getByRole('button', { name: 'Try again' }).click();
      await says(page, failed);
      if (path === '/my-store') await shot(page, 'store-did-not-load');
      world.down = false;
      await page.getByRole('button', { name: 'Try again' }).click();
      await says(page, 'Create Store');
      check(`listings only: ${path}: Try again clears it`, !(await page.getByText(failed).count()));
    }
  }
);
await visit('a failed membership check', { member: null }, async (page) => {
  await goTo(page, `${BASE}/my-store`);
  await says(page, "We couldn't check your membership right now.");
  await page.getByRole('button', { name: 'Try again' }).waitFor();
  check('failed membership check: Try again', true);
});

await visit('direct links', { events: [store] }, async (page) => {
  for (const path of ['/market', '/market/products']) {
    await goTo(page, BASE + path);
    await page.getByRole('heading', { name: 'The Market' }).waitFor();
    const all = await page.locator('#app-scroll').innerText();
    check(
      `${path} opens, with no invitation to sell`,
      !/Create|Be the first|^List$/m.test(all),
      all
    );
    // Drawn once the page knows who is signed in. Times out if it never is.
    await page.getByRole('link', { name: 'My Store' }).waitFor();
    check(`${path} keeps the My Store tab`, true);
    await shot(page, `direct${path.replace(/\//g, '-')}`);
  }
  await goTo(page, `${BASE}/market/kitchen/${nip19.npubEncode(me)}`);
  await says(page, 'Ana’s Pantry Shop');
  check('a shop’s own link opens', true);
});

await browser.close();
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
