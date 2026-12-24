// Browser check: the Membership page for members, and that each perk opens. The account, the
// relays and every answer from our server are made up, so nothing is paid, posted or cancelled.
//
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs QA_URL=https://<preview>.pages.dev \
//     node scripts/qa/membership/members-page.mjs
//   # Safari's engine: BROWSER=webkit   Screenshots: SHOTS=/some/folder
//
// QA_URL is a build with MEMBERSHIP_ENABLED=true: a pull request's preview, or `pnpm preview`.
// Needs `nak` on PATH (scripts/qa/lib/localRelays.mjs).
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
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

const SIZES = {
  phone: { width: 375, height: 740 },
  computer: { width: 1280, height: 900 }
};
const sk = generateSecretKey();
const pk = getPublicKey(sk);
const net = await startRelayNet();
await net.seedEverywhere(
  finalizeEvent(
    {
      kind: 0,
      tags: [],
      content: '{"name":"Ana Cooks"}',
      created_at: Math.floor(Date.now() / 1000) - 60
    },
    sk
  )
);
const browser = await playwright[BROWSER].launch({
  executablePath: process.env.CHROME_PATH || undefined
});

const inAMonth = new Date(Date.now() + 31 * 86400_000).toISOString();
const COOK = { active: true, tier: 'cook_plus', expiresAt: inAMonth };

/** `answer` is what the membership check says: a status, or null for a failed check. */
async function visit(name, { size = 'phone', dark = false, answer = COOK, signedIn = true }, run) {
  const context = await browser.newContext({
    viewport: SIZES[size],
    colorScheme: dark ? 'dark' : 'light',
    serviceWorkers: 'block'
  });
  const server = {
    answer,
    name: 'ana',
    claims: [],
    delay: 0,
    billing: { status: 404, json: { error: 'none' } },
    asked: []
  };
  await net.route(context);
  await context.route(/^https?:/, (r) =>
    r.request().url().startsWith(BASE) ? r.fallback() : r.abort()
  );
  await context.route('**/api/membership?**', async (r) => {
    if (server.delay) await new Promise((done) => setTimeout(done, server.delay));
    if (!server.answer) return r.fulfill({ status: 503, json: {} });
    r.fulfill({ json: { [pk]: server.answer } });
  });
  await context.route('**/api/nip05/name?**', (r) =>
    server.name === undefined
      ? r.fulfill({ status: 503, json: {} })
      : r.fulfill({ json: { name: server.name } })
  );
  await context.route('**/api/nip05/check-availability*', (r) =>
    r.fulfill({ json: { available: true } })
  );
  await context.route('**/api/nip05/claim', (r) => {
    const { username } = r.request().postDataJSON();
    server.claims.push(username);
    r.fulfill({ json: { success: true, username, nip05: `${username}@zap.cooking` } });
  });
  await context.route('**/api/membership/check-status', (r) =>
    r.fulfill({ json: { isActive: server.answer?.active === true } })
  );
  await context.route('**/api/stripe/create-portal-session', (r) => {
    server.asked.push({
      body: r.request().postDataJSON(),
      auth: r.request().headers().authorization
    });
    r.fulfill(server.billing);
  });
  await context.route('**/billing-page', (r) =>
    r.fulfill({ contentType: 'text/html', body: '<h1>Billing page</h1>' })
  );
  if (signedIn)
    await context.addInitScript(
      ([p, k]) => {
        localStorage.setItem('nostrcooking_loggedInPublicKey', p);
        localStorage.setItem('nostrcooking_privateKey', k);
      },
      [pk, Buffer.from(sk).toString('hex')]
    );
  // Was the sales page ever on screen? Watched from before the first paint.
  await context.addInitScript(() => {
    const look = () => {
      if (document.querySelector('#hero-heading')?.getClientRects().length) window.sawSales = true;
      requestAnimationFrame(look);
    };
    look();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  try {
    await run(page, server);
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
  // The app scrolls inside #app-scroll: make the window as tall as what's in it.
  const height = await page.evaluate(() => {
    const el = document.getElementById('app-scroll');
    return el ? el.scrollHeight + window.innerHeight - el.clientHeight : 0;
  });
  const size = page.viewportSize();
  if (height > size.height) await page.setViewportSize({ ...size, height: Math.min(height, 5000) });
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
  await page.setViewportSize(size);
};
const open = (page) => goTo(page, `${BASE}/membership`);
const says = (page, text) => page.getByText(text).first().waitFor();
const heading = (page, name) => page.getByRole('heading', { name, exact: true }).waitFor();
const members = (page) => page.getByTestId('members-page');

const LINKS = {
  'Save a recipe': '/souschef',
  'Ask Cheffy': '/cheffy',
  'Plan my week': '/my-kitchen/planner',
  'Check a recipe': '/nourish',
  'Open Fresh': '/feed?tab=fresh',
  'Browse topics': '/feed?tab=fresh',
  'On this day': '/feed?tab=fresh',
  'Time machine': '/feed?tab=fresh',
  'Pick a theme': '/themes',
  'Start a group': '/groups',
  'Open the feed': '/feed',
  'Open the Pantry': '/pantry',
  'See my profile': `/user/${nip19.npubEncode(pk)}`
};

for (const size of ['phone', 'computer']) {
  for (const dark of [false, true])
    await visit(`${size}, ${dark ? 'dark' : 'light'}`, { size, dark }, async (page) => {
      await open(page);
      await heading(page, 'Welcome to your Cook+ kitchen');
      const text = await members(page).innerText();
      const until = new Date(inAMonth).toLocaleDateString('en-US', {
        year: 'numeric',
        month: 'short',
        day: 'numeric'
      });
      check(`${size}: plan and end date`, text.includes(`Cook+ · Active until ${until}`), text);
      check(
        `${size}: nothing members don't get`,
        !/upgrade|market|collection|early|roadmap|vote|recipes published|member since/i.test(text)
      );
      check(`${size}: the sales page never showed`, !(await page.evaluate(() => window.sawSales)));
      const wide = await page.evaluate(() => {
        const el = document.getElementById('app-scroll') ?? document.documentElement;
        return el.scrollWidth - el.clientWidth;
      });
      check(`${size}: no sideways scrolling`, wide <= 0, wide);
      await shot(page, `members-${size}-${dark ? 'dark' : 'light'}`);
      if (!dark) {
        const focusable = await members(page).locator('a[href], button').count();
        await members(page).locator('a[href], button').first().focus();
        const names = [];
        for (let i = 0; i < focusable; i++) {
          names.push(await page.evaluate(() => document.activeElement?.textContent?.trim() ?? ''));
          await page.keyboard.press('Tab');
        }
        // Safari only tabs to links when the reader has turned that on.
        if (BROWSER !== 'webkit')
          check(
            `${size}: every link and button by keyboard`,
            new Set(names).size === focusable && names.at(-1) === 'Manage or cancel membership',
            names
          );
      }
    });

  await visit(`${size}: perks`, { size }, async (page) => {
    for (const [text, path] of Object.entries(LINKS)) {
      await open(page);
      await members(page)
        .getByRole('link', { name: new RegExp(`^${text}`) })
        .click();
      let at = '';
      const arrived = async () => {
        const url = new URL(page.url());
        at = url.pathname + url.search;
        return at === path || (path === '/feed' && at.startsWith('/feed?tab='));
      };
      for (let i = 0; i < 40 && !(await arrived()); i++) await page.waitForTimeout(250);
      check(`${size}: ${text} opens ${path}`, await arrived(), at);
      if (text === 'Browse topics') await heading(page, 'Topics');
      if (text === 'On this day') await heading(page, 'On this day');
      if (text === 'Time machine') await page.getByLabel('Older month').waitFor();
      await page.waitForTimeout(800);
      check(`${size}: ${text} stays there`, await arrived(), at);
      const pitch = await page
        .getByText(/become a member|unlock cook\+|join cook\+|members only|membership required/i)
        .filter({ visible: true })
        .allInnerTexts();
      check(`${size}: ${text} doesn't ask a member to join`, pitch.length === 0, pitch);
      await shot(page, `opens-${size}-${text.toLowerCase().replace(/\W+/g, '-')}`);
    }
  });
}

await visit('a view that does not exist', {}, async (page) => {
  await goTo(page, `${BASE}/feed?tab=fresh&view=nonsense`);
  await page.waitForURL(`${BASE}/feed?tab=fresh`);
  check('a view that does not exist just opens Fresh', true);
});

for (const [tier, title, line] of [
  ['founders', 'Welcome to your Founders Club kitchen', 'Founders Club · Lifetime'],
  ['lifetime', 'Welcome to your kitchen', 'Lifetime'],
  ['pro_kitchen', 'Welcome to your Pro Kitchen', 'Pro Kitchen · Active until'],
  ['member', 'Welcome to your Cook+ kitchen', 'Cook+ · Active until']
])
  await visit(`${tier}`, { answer: { active: true, tier, expiresAt: inAMonth } }, async (page) => {
    await open(page);
    await heading(page, title);
    const text = await members(page).innerText();
    check(`${tier}: plan line`, text.includes(line), text.slice(0, 120));
    const forLife = text.includes('Your membership is for life.');
    const manage = text.includes('Manage or cancel membership');
    const lifetime = tier === 'founders' || tier === 'lifetime';
    check(`${tier}: bottom of the page`, forLife === lifetime && manage !== lifetime);
    check(`${tier}: no date for a lifetime plan`, !lifetime || !text.includes('Active until'));
    await shot(page, `members-${tier}`);
  });

await visit('a slow check', {}, async (page, server) => {
  server.delay = 2500;
  await open(page);
  await says(page, 'Checking your membership…');
  await shot(page, 'checking');
  await heading(page, 'Welcome to your Cook+ kitchen');
  check('a slow check never shows the sales page', !(await page.evaluate(() => window.sawSales)));
});

await visit('a failed check', { answer: null }, async (page, server) => {
  await open(page);
  await says(page, 'We couldn’t check your membership right now.');
  check('a failed check never shows the sales page', !(await page.evaluate(() => window.sawSales)));
  await shot(page, 'could-not-check');
  server.answer = COOK;
  await page.getByRole('button', { name: 'Try again' }).click();
  await heading(page, 'Welcome to your Cook+ kitchen');
  check('Try again works', true);
});

for (const [who, options] of [
  ['signed out', { signedIn: false }],
  ['not a member', { answer: { active: false } }]
])
  await visit(who, options, async (page) => {
    await open(page);
    await page.locator('#hero-heading').waitFor();
    check(`${who}: the sales page`, (await members(page).count()) === 0);
    await page.getByText('Your own zap.cooking name').first().waitFor();
    await shot(page, `sales-${who.replace(' ', '-')}`);
  });

const NAME = 'Your zap.cooking name: ';
for (const [look, options] of [
  ['phone', {}],
  ['phone-dark', { dark: true }],
  ['computer', { size: 'computer' }]
])
  await visit(`changing a name, ${look}`, options, async (page, server) => {
    // A name of their own on the profile would be there from the last round.
    server.name = 'a1b2c3d4';
    const next = `ana_${look.replace('-', '_')}`;
    await open(page);
    await says(page, `${NAME}a1b2c3d4@zap.cooking`);
    await shot(page, `name-row-${look}`);
    const change = page.getByRole('button', { name: 'Change name', exact: true });
    await change.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Change your zap.cooking name' });
    await dialog.waitFor();
    const reached = [];
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Tab');
      reached.push(
        await dialog.evaluate((el) => {
          const at = document.activeElement;
          return el.contains(at) ? at.getAttribute('aria-label') || at.textContent.trim() : null;
        })
      );
    }
    check(
      `${look}: Tab stays in the window, and reaches its buttons`,
      !reached.includes(null) && reached.includes('Not now'),
      reached
    );
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    check(
      `${look}: focus goes back to the button`,
      await change.evaluate((el) => el === document.activeElement)
    );
    await change.click();
    await page.getByLabel('Your name').fill(next);
    await says(page, 'Available!');
    await shot(page, `name-change-${look}`);
    await page.getByRole('button', { name: 'Choose this name' }).click();
    await says(page, 'Your name is on your profile.');
    await shot(page, `name-changed-${look}`);
    await page.getByRole('button', { name: 'Continue' }).click();
    await says(page, `${NAME}${next}@zap.cooking`);
    // Our server can still say the old one for a few minutes.
    await page.reload();
    await says(page, `${NAME}${next}@zap.cooking`);
    check(`${look}: the new name shows at once`, server.claims.join() === next, server.claims);
  });

await visit('no name yet', {}, async (page, server) => {
  server.name = null;
  await open(page);
  await says(page, 'You haven’t chosen your zap.cooking name yet.');
  await page.getByRole('button', { name: 'Choose a name' }).waitFor();
  check('no name yet: offered', true);
  await shot(page, 'name-row-none');
});

await visit('name lookup down', {}, async (page, server) => {
  server.name = undefined;
  await open(page);
  await heading(page, 'Welcome to your Cook+ kitchen');
  await page.waitForTimeout(1500);
  check(
    'name lookup down: nothing about names',
    !/Choose a name|Change name/.test(await members(page).innerText())
  );
});

await visit('billing', {}, async (page, server) => {
  const manage = page.getByRole('button', { name: 'Manage or cancel membership' });
  await open(page);
  server.billing = { status: 500, json: { error: 'pg: secret detail' } };
  await manage.click();
  await says(page, 'We couldn’t open your billing page. Try again, or email');
  check('a server error is not shown', (await page.getByText('secret detail').count()) === 0);
  await shot(page, 'billing-failed');
  server.billing = { status: 404, json: { error: 'none' } };
  await manage.click();
  await says(page, 'to cancel your membership.');
  check('no card subscription: support', true);
  await shot(page, 'billing-by-email');
  server.billing = { json: { url: `${BASE}/billing-page` } };
  await manage.click();
  await page.waitForURL('**/billing-page');
  check(
    'card: the billing page, asked for with a signature',
    server.asked.every((a) => a.body.pubkey === pk && a.auth?.startsWith('Nostr ')),
    server.asked
  );
});

await visit('a signer that refuses', { signedIn: false }, async (page, server) => {
  const context = page.context();
  await context.exposeFunction('qaSign', (event) => finalizeEvent(event, sk));
  await context.addInitScript((p) => {
    localStorage.setItem('nostrcooking_loggedInPublicKey', p);
    window.nostr = {
      getPublicKey: async () => p,
      signEvent: async (event) => {
        if (window.refuse && event.kind === 27235) throw new Error('denied');
        return window.qaSign({ ...event, tags: [...event.tags] });
      }
    };
  }, pk);
  const manage = page.getByRole('button', { name: 'Manage or cancel membership' });
  await open(page);
  await manage.waitFor();
  await page.evaluate(() => (window.refuse = true));
  await manage.click();
  await says(page, 'We didn’t get approval from your signer.');
  check('refused: billing was not asked', server.asked.length === 0, server.asked);
  await shot(page, 'billing-not-approved');
  await page.evaluate(() => (window.refuse = false));
  server.billing = { json: { url: `${BASE}/billing-page` } };
  await manage.click();
  await page.waitForURL('**/billing-page');
  check('approved on the second try: billing opens', server.asked.length === 1, server.asked);
});

await visit('after payment', {}, async (page, server) => {
  server.name = null;
  await goTo(page, `${BASE}/membership/confirmation?payment_method=lightning&tier=cook`);
  await heading(page, "What's yours now");
  await says(page, 'Choose your zap.cooking name');
  const [name, perks] = await Promise.all([
    page.getByText('Choose your zap.cooking name').boundingBox(),
    page.getByText("What's yours now").boundingBox()
  ]);
  check('after payment: the name step comes first', name.y < perks.y);
  const text = await page.locator('#app-scroll').innerText();
  for (const link of Object.keys(LINKS))
    if (!text.includes(link)) check(`after payment: ${link}`, false);
  await shot(page, 'after-payment');
});

net.verify(check);
await browser.close();
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
