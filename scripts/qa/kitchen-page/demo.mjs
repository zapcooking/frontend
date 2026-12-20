// Browser check: a cook's public page at /kitchen/<name>, with made-up cooks and recipes.
// It starts the built website itself, once with pages on and once with them off. Every relay
// is a local one, in the browser and on the server, so nothing is read or published outside.
//
//   pnpm build
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/kitchen-page/demo.mjs
//   # Safari's engine: BROWSER=webkit   Screenshots: SHOTS=/some/folder
//
// Needs `nak` on PATH (scripts/qa/lib/localRelays.mjs).
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { startRelayNet } from '../lib/localRelays.mjs';
import { goTo } from '../lib/goTo.mjs';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const SHOTS = process.env.SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const dir = mkdtempSync(join(tmpdir(), 'kitchen-page-'));
const CONTROL = join(dir, 'control.json');
const now = Math.floor(Date.now() / 1000);
let failed = 0;
const check = (name, ok, got = '') => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : `  got: ${JSON.stringify(got)}`}`);
};

// ── Made-up cooks ────────────────────────────────────────────────
const person = () => {
  const sk = generateSecretKey();
  const pk = getPublicKey(sk);
  const sign = (kind, tags, content = '', at = now) =>
    finalizeEvent({ kind, tags, content, created_at: at }, sk);
  return {
    pk,
    profile: (p) => sign(0, [], JSON.stringify(p)),
    settings: (s) =>
      sign(
        30078,
        [['d', 'zapcooking-kitchen-page']],
        JSON.stringify({ schemaVersion: 1, page: 'on', ...s })
      ),
    // Imported together: published on Nostr in the order they happen to have been read.
    recipe: (i, title = `Made-up dish ${String(i).padStart(3, '0')}`, extra = [], text = 'flour') =>
      sign(
        30023,
        [
          ['d', `dish-${i}`],
          ['title', title],
          ['published_at', String(now - 86400 * (i + 1))],
          ['t', 'zapcooking'],
          ...extra
        ],
        `## Details\n\n- ⏲️ Prep time: 5 min\n- 🍳 Cook time: 10 min\n- 🍽️ Servings: 2\n\n## Ingredients\n\n- 1 cup ${text}\n- 2 eggs\n\n## Directions\n\n1. Mix it all.\n2. Bake it well.\n`,
        now - 5000 + ((i * 37) % 1000)
      ),
    pack: (d, title, recipes) =>
      sign(30004, [
        ['d', d],
        ['title', title],
        ['t', 'recipe-pack'],
        ...recipes.map((a) => ['a', a])
      ]),
    a: (kind, d) => `${kind}:${pk}:${d}`
  };
};
const photo = (i) => ['image', `https://image.example/${i}.png`];
const big = person();
const small = person();
const bare = person();
const closed = person();
const other = person();
const wordy = person();
const prose = person();
/** 31 lines, the fourth of them blank, with links at the top, at the cut and at the end. */
const LONG_BIO = [
  'I test pages. https://top.example',
  'Second line.',
  'Third line.',
  '',
  'Fifth line. https://hidden.example',
  ...Array.from({ length: 25 }, (_, i) => `Made-up fact ${i + 1}.`),
  'The very end.'
].join('\n');
/** No line breaks: more than four lines on a phone, and fewer on a computer. */
const PROSE_BIO = 'Made-up words about cooking for a test. '.repeat(6).trim();

const net = await startRelayNet();
const relay = await net.local('wss://nos.lol');
const seeds = [
  big.profile({
    name: 'Pat Testcook',
    about: 'Made-up recipes for tests. See https://blog.example for more.',
    picture: 'https://image.example/me.png',
    banner: 'https://image.example/banner.png'
  }),
  big.settings({
    featured: [big.a(30023, 'dish-399'), big.a(30023, 'dish-5')],
    collections: [big.a(30004, 'sweet')]
  }),
  big.pack('sweet', 'Sweet things', [big.a(30023, 'dish-1'), big.a(30023, 'dish-2')]),
  ...Array.from({ length: 400 }, (_, i) =>
    big.recipe(
      i,
      undefined,
      [photo(i)],
      i === 390 ? 'crème de test' : i === 5 ? 'saffron' : 'flour'
    )
  ),
  small.profile({ name: 'Sam Small' }),
  small.settings({}),
  ...Array.from({ length: 20 }, (_, i) => small.recipe(i, undefined, i === 3 ? [] : [photo(i)])),
  bare.profile({ name: 'Bo Bare' }),
  bare.settings({}),
  closed.profile({ name: 'Cam Closed' }),
  closed.settings({ page: 'off' }),
  wordy.profile({ name: 'Wes Wordy', about: LONG_BIO }),
  wordy.settings({ featured: [wordy.a(30023, 'dish-3')] }),
  ...Array.from({ length: 30 }, (_, i) => wordy.recipe(i, undefined, [photo(i)])),
  prose.profile({ name: 'Pru Prose', about: PROSE_BIO }),
  prose.settings({}),
  ...Array.from({ length: 5 }, (_, i) => prose.recipe(i, undefined, [photo(i)])),
  other.profile({ name: 'Oli Other' }),
  other.settings({}),
  other.recipe(0, 'Other dish', [photo(0)])
];
for (let i = 0; i < seeds.length; i += 40)
  await Promise.all(seeds.slice(i, i + 40).map((e) => net.seedEverywhere(e)));

const names = {
  pat: big.pk,
  sam: small.pk,
  bo: bare.pk,
  cam: closed.pk,
  wes: wordy.pk,
  pru: prose.pk,
  oli: other.pk
};
const control = (relays = 'ok') => writeFileSync(CONTROL, JSON.stringify({ names, relays }));
control();

// ── The website, with pages on and off ───────────────────────────
const servers = [];
/** A port nothing else is using: another check may be running at the same time. */
const freePort = () =>
  new Promise((done) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => done(port));
    });
  });
async function serve(on) {
  const port = await freePort();
  const child = spawn(
    'npx',
    ['vite', 'preview', '--port', String(port), '--strictPort', '--host', '127.0.0.1'],
    {
      detached: true,
      stdio: process.env.VERBOSE ? 'inherit' : 'ignore',
      env: {
        ...process.env,
        NODE_OPTIONS: `--import ${join(import.meta.dirname, 'server-shim.mjs')}`,
        QA_CONTROL: CONTROL,
        QA_RELAY: relay,
        RELAY_API_SECRET: 'made-up',
        KITCHEN_PAGES_ENABLED: on ? 'true' : 'false',
        KITCHEN_PAGES_ACCOUNTS: [big, small, bare, closed, wordy, prose]
          .map((c) => nip19.npubEncode(c.pk))
          .join()
      }
    }
  );
  servers.push(child);
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    const up = await fetch(`${base}/robots.txt`).then(
      (r) => r.ok,
      () => false
    );
    if (up) return base;
    if (i > 240) throw new Error(`the website didn't start on ${port}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}
process.on('exit', () => {
  for (const s of servers) {
    try {
      process.kill(-s.pid);
    } catch {
      // Already stopped.
    }
  }
});
const [ON, OFF] = await Promise.all([serve(true), serve(false)]);
const browser = await playwright[process.env.BROWSER || 'chromium'].launch({
  executablePath: process.env.CHROME_PATH || undefined
});
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAEBgIApD5fRAAAAABJRU5ErkJggg==',
  'base64'
);
const PHONE = { width: 375, height: 740 };

async function visit(name, { viewport = PHONE, js = true, before }, run) {
  const context = await browser.newContext({
    viewport,
    serviceWorkers: 'block',
    javaScriptEnabled: js
  });
  const asked = [];
  await net.route(context);
  await context.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) =>
    r.request().resourceType() === 'image'
      ? r.fulfill({ body: PNG, contentType: 'image/png' })
      : r.abort()
  );
  context.on('request', (r) => asked.push(new URL(r.url()).pathname));
  await before?.(context);
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  try {
    await run(page, { asked, context });
  } catch (e) {
    check(name, false, String(e.message).split('\n').slice(0, 3).join(' '));
    if (SHOTS)
      await page.screenshot({ path: join(SHOTS, `failed-${name.replace(/\W+/g, '-')}.png`) });
  } finally {
    await context.close();
  }
}
const shot = (page, name) => SHOTS && page.screenshot({ path: join(SHOTS, `${name}.png`) });
const top = (page) => page.evaluate(() => document.getElementById('app-scroll').scrollTop);
const cards = (page) => page.locator('section[aria-labelledby=recipes] li');
const status = (page) => page.locator('section[aria-labelledby=recipes] [role=status]');
const search = (page) => page.getByRole('searchbox', { name: 'Search these recipes' });

// ── The first response ───────────────────────────────────────────
{
  const timings = {};
  // Once each first, so starting up isn't part of the comparison.
  for (const n of ['oli', 'nobody']) await fetch(`${ON}/kitchen/${n}`);
  for (const n of ['sam', 'pat']) {
    const t = performance.now();
    const r = await fetch(`${ON}/kitchen/${n}`);
    await r.text();
    timings[n] = Math.round(performance.now() - t);
  }
  console.log(`     first answer: 20 recipes ${timings.sam} ms, 400 recipes ${timings.pat} ms`);
  check('400 recipes open about as quickly as 20', timings.pat < timings.sam + 400, timings);

  const html = await (await fetch(`${ON}/kitchen/pat`)).text();
  const has = (s) => html.split(s).length - 1;
  check(
    'the response has the name and recipes',
    has('Pat Testcook') > 1 && has('Made-up dish') > 20
  );
  check(
    'one title, image and address for link previews',
    has('property="og:title"') === 1 &&
      has('property="og:image"') === 1 &&
      has('rel="canonical"') === 1 &&
      has('property="og:title" content="Pat Testcook"') === 1 &&
      has('property="og:image" content="https://image.example/banner.png"') === 1 &&
      has('rel="canonical" href="https://zap.cooking/kitchen/pat"') === 1
  );
  check('search engines may list it', !/noindex/i.test(html));

  const answer = async (path, base = ON) => {
    const r = await fetch(base + path, { redirect: 'manual' });
    return [r.status, r.headers.get('location'), r.headers.get('cache-control')];
  };
  const profile = `/user/${nip19.npubEncode(closed.pk)}`;
  let got = await answer('/kitchen/cam');
  check('a closed page goes to the profile', got[0] === 302 && got[1] === profile, got);
  got = await answer('/kitchen/PAT');
  check('capital letters go to lowercase', got[0] === 302 && got[1] === '/kitchen/pat', got);
  for (const n of ['oli', 'nobody']) {
    got = await answer(`/kitchen/${n}`);
    check(`/kitchen/${n} is a real 404`, got[0] === 404, got);
  }
  for (const path of [
    '/kitchen/pat',
    '/kitchen/PAT',
    '/kitchen/cam',
    '/kitchen/nobody',
    '/kitchen'
  ]) {
    got = await answer(path, OFF);
    check(`switched off: ${path} is as before`, got[0] === (path === '/kitchen' ? 200 : 404), got);
  }
  got = await answer('/market/kitchen/' + nip19.npubEncode(big.pk));
  check('/market/kitchen/… still opens', got[0] === 200, got);
}

await visit('scripts off', { js: false }, async (page) => {
  await goTo(page, `${ON}/kitchen/pat`);
  const seen = await page.getByRole('heading', { level: 1 }).textContent();
  check(
    'scripts off: name and recipes show',
    seen === 'Pat Testcook' && (await cards(page).count()) === 24
  );
  const shown = await cards(page)
    .first()
    .locator('img')
    .evaluate((i) => getComputedStyle(i).opacity);
  check('scripts off: photos show', shown === '1', shown);
});

// ── Reading, searching, opening and coming back ──────────────────
await visit('phone, signed out', {}, async (page, { asked }) => {
  await goTo(page, `${ON}/kitchen/pat`);
  await shot(page, 'phone-top');
  check(
    'featured recipes are in the chosen order',
    JSON.stringify(
      await page.locator('section[aria-labelledby=featured] .title').allTextContents()
    ) === JSON.stringify(['Made-up dish 399', 'Made-up dish 005'])
  );
  check(
    'the pack links to its page',
    (await page.getByRole('link', { name: /Sweet things/ }).getAttribute('href')).startsWith(
      '/pack/naddr1'
    )
  );
  await status(page).getByText('398 recipes').or(status(page).getByText('400 recipes')).waitFor();
  check(
    'newest published first',
    (await cards(page).first().locator('.title').textContent()) === 'Made-up dish 000'
  );
  const wide = await page.evaluate(() => document.documentElement.scrollWidth);
  check('nothing is wider than a 375 px phone', wide <= 375, wide);

  // Scroll down far enough to load more, open a recipe there and come back.
  for (let i = 0; i < 12 && (await cards(page).count()) < 96; i++) {
    await cards(page).last().scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);
  }
  const count = await cards(page).count();
  check('scrolling shows more', count >= 72, count);
  const card = cards(page).nth(60);
  await card.scrollIntoViewIfNeeded();
  const wanted = await card.locator('.title').textContent();
  const was = await top(page);
  await card.locator('a').click();
  await page.waitForURL('**/recipe/naddr1**');
  await page.getByRole('heading', { level: 1, name: wanted }).waitFor();
  const by = page.locator('a[href="/kitchen/pat"]').first();
  await by.waitFor();
  check('a recipe’s cook links to their page', true);
  const lists = asked.filter((p) => p.endsWith('/recipes')).length;
  await page.goBack();
  await cards(page).nth(60).waitFor();
  await page.waitForFunction(
    (y) => Math.abs(document.getElementById('app-scroll').scrollTop - y) < 3,
    was
  );
  check('Back returns to the same place', true);
  check(
    'Back doesn’t load the list again',
    asked.filter((p) => p.endsWith('/recipes')).length === lists
  );

  await page.reload();
  await page.waitForFunction(
    (y) => Math.abs(document.getElementById('app-scroll').scrollTop - y) < 3,
    was
  );
  check('so does reloading the page', true);

  // Search.
  await search(page).fill('creme test');
  await status(page).getByText('1 recipe', { exact: true }).waitFor();
  check(
    'search finds an ingredient in a recipe far down the list',
    (await cards(page).first().locator('.title').textContent()) === 'Made-up dish 390'
  );
  await shot(page, 'phone-search');
  await cards(page).first().locator('a').click();
  await page.waitForURL('**/recipe/naddr1**');
  await page.getByRole('heading', { level: 1, name: 'Made-up dish 390' }).waitFor();
  await page.goBack();
  await status(page).getByText('1 recipe', { exact: true }).waitFor();
  check('Back keeps the search', (await search(page).inputValue()) === 'creme test');
  await search(page).fill('zzz');
  await status(page).getByText('No recipes match “zzz”.').waitFor();
  check('an empty search says so', true);
});

await visit('profile', {}, async (page) => {
  await goTo(page, `${ON}/user/${nip19.npubEncode(big.pk)}`);
  await page.getByRole('link', { name: 'Visit their kitchen page' }).click();
  await page.waitForURL('**/kitchen/pat');
  check('the profile links to the page', true);
  await page.getByRole('link', { name: 'Pat Testcook’s profile' }).click();
  await page.waitForURL('**/user/npub1**');
  check('the page links to the profile', true);
});

await visit('no photo', { viewport: { width: 1280, height: 900 } }, async (page) => {
  await goTo(page, `${ON}/kitchen/sam`);
  await status(page).getByText('19 recipes').waitFor();
  await page.getByText('1 recipe without a photo is hidden.').waitFor();
  const colour = await page.locator('.banner').evaluate((b) => getComputedStyle(b).backgroundImage);
  check('a cook without a banner gets a coloured one', /gradient/.test(colour), colour);
  check('recipes without photos follow the reader’s setting, and the page says so', true);
  await search(page).fill('flour');
  await status(page).getByText('19 recipes').waitFor();
  check('a cook with few recipes: search finds an ingredient', (await cards(page).count()) === 19);
  await goTo(page, `${ON}/kitchen/pat`);
  await status(page).getByText('400 recipes').waitFor();
  await shot(page, 'desktop-top');
  check('the desktop page opens', true);
});

await visit('keyboard', { viewport: { width: 1280, height: 900 } }, async (page) => {
  await goTo(page, `${ON}/kitchen/pat`);
  await status(page).getByText('400 recipes').waitFor();
  await search(page).focus();
  // Safari's engine reaches links with Option+Tab.
  const key = process.env.BROWSER === 'webkit' ? 'Alt+Tab' : 'Tab';
  await page.keyboard.press(key);
  const first = await page.evaluate(() => document.activeElement?.textContent?.trim());
  check('Tab goes from search to the first recipe', first === 'Made-up dish 399', first);
  await page.keyboard.press('Enter');
  await page.waitForURL('**/recipe/naddr1**');
  check('Enter opens it', true);
});

// ── Long bios ────────────────────────────────────────────────────
const DESKTOP = { width: 1280, height: 900 };
const readMore = (page) => page.getByRole('button', { name: 'Read more' });
const showLess = (page) => page.getByRole('button', { name: 'Show less' });
const ready = (page) =>
  status(page)
    .getByText(/^\d+ recipes$/)
    .waitFor();
/** Where the search box is, and whether the bio's last words and the button can be seen. */
const layout = (page) =>
  page.evaluate(() => {
    const search = document.getElementById('kitchen-search').getBoundingClientRect();
    const bio = document.getElementById('kitchen-bio');
    const button = bio.parentElement.querySelector('[aria-controls=kitchen-bio]');
    const seen = (el) => {
      const box = el?.getBoundingClientRect();
      return (
        !!box && !!box.height && box.bottom <= bio.parentElement.getBoundingClientRect().bottom + 1
      );
    };
    return { search: Math.round(search.top), all: seen(bio), button: seen(button) };
  });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

for (const [size, viewport] of [
  ['phone', PHONE],
  ['computer', DESKTOP]
]) {
  const before = {};
  // A page each: WebKit won't leave one whose code is still on its way.
  for (const n of ['wes', 'pru', 'pat'])
    await visit(
      `${size}: before the page's code loads`,
      { viewport, before: (c) => c.route('**/_app/**/*.js', () => {}) },
      async (page) => {
        // Never finished, rather than failed: the site reloads itself when its code fails.
        await page.goto(`${ON}/kitchen/${n}`, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => document.fonts.status === 'loaded');
        before[n] = await layout(page);
      }
    );
  await visit(`${size}: long bio`, { viewport }, async (page) => {
    const after = {};
    for (const n of ['wes', 'pru', 'pat']) {
      await goTo(page, `${ON}/kitchen/${n}`);
      await ready(page);
      await page.waitForTimeout(300);
      after[n] = await layout(page);
    }
    check(`${size}: nothing moves when the page's code loads`, same(before, after), {
      before,
      after
    });
    check(`${size}: a long bio is cut, with a button`, !after.wes.all && after.wes.button, after);
    check(`${size}: a short bio has no button`, after.pat.all && !after.pat.button, after);
    check(
      `${size}: lines on screen decide, not characters`,
      after.pru.button === (size === 'phone'),
      after
    );
  });
}

await visit('a window that changes size', { viewport: DESKTOP }, async (page) => {
  await goTo(page, `${ON}/kitchen/pru`);
  await ready(page);
  await readMore(page).waitFor({ state: 'detached' });
  await page.setViewportSize(PHONE);
  await readMore(page).waitFor();
  check('a narrower window adds the button', true);
});

await visit('scripts off, long bio', { js: false }, async (page) => {
  await goTo(page, `${ON}/kitchen/wes`);
  const got = await layout(page);
  check('scripts off: the whole bio shows, without a button', got.all && !got.button, got);
});

await visit('opening a long bio', {}, async (page) => {
  await goTo(page, `${ON}/kitchen/wes`);
  await ready(page);
  await shot(page, 'phone-bio-closed');
  const closedAt = await layout(page);
  const lines = await page.evaluate(() => {
    const bio = document.getElementById('kitchen-bio');
    const button = bio.parentElement.querySelector('button').getBoundingClientRect();
    return (
      (button.top - bio.getBoundingClientRect().top) / parseFloat(getComputedStyle(bio).lineHeight)
    );
  });
  check('four lines show, counting the blank one', lines === 4, lines);

  // By keyboard: the link in the first line, then the button. Never the hidden link.
  const key = process.env.BROWSER === 'webkit' ? 'Alt+Tab' : 'Tab';
  const focused = () => page.evaluate(() => document.activeElement?.textContent?.trim());
  const back = (k) => k.replace('Tab', 'Shift+Tab');
  await page.getByRole('link', { name: 'top.example' }).focus();
  await page.keyboard.press(key);
  check('Tab skips the hidden links', (await focused()) === 'Read more', await focused());
  check(
    'closed for screen readers',
    (await readMore(page).getAttribute('aria-expanded')) === 'false'
  );
  await page.keyboard.press('Enter');
  await showLess(page).waitFor();
  check('Enter opens it and keeps the focus', (await focused()) === 'Show less', await focused());
  check('open for screen readers', (await showLess(page).getAttribute('aria-expanded')) === 'true');
  check('all of it shows', (await layout(page)).all);
  await shot(page, 'phone-bio-open');
  await page.keyboard.press(back(key));
  check(
    'the hidden link can be reached now',
    (await focused()) === 'hidden.example',
    await focused()
  );
  await page.keyboard.press(key);
  await page.keyboard.press('Space');
  await readMore(page).waitFor();
  check('Space closes it and keeps the focus', (await focused()) === 'Read more', await focused());
  const at = await readMore(page).boundingBox();
  check('the button is still on screen', at.y >= 0 && at.y < PHONE.height, at);
  await page.evaluate(() => (document.getElementById('app-scroll').scrollTop = 0));
  check('closed as it was', same(await layout(page), closedAt), await layout(page));

  // Open a recipe and come back, with the bio open and then closed.
  for (const [was, button, other] of [
    ['open', showLess, readMore],
    ['closed', readMore, showLess]
  ]) {
    if (!(await button(page).count())) await other(page).click();
    await button(page).waitFor();
    await cards(page).nth(9).scrollIntoViewIfNeeded();
    const y = await top(page);
    await cards(page).nth(9).locator('a').click();
    await page.waitForURL('**/recipe/naddr1**');
    await page.goBack();
    await button(page).waitFor();
    const there = (want) => Math.abs(document.getElementById('app-scroll').scrollTop - want) < 3;
    await page.waitForFunction(there, y);
    await page.waitForTimeout(400);
    check(`Back: still ${was}, at the same place`, await page.evaluate(there, y), [
      y,
      await top(page)
    ]);
  }

  // From one cook's page straight to another's.
  await readMore(page).click();
  await page.evaluate(() => {
    const a = Object.assign(document.createElement('a'), { href: '/kitchen/pru', id: 'next' });
    a.textContent = 'next';
    document.querySelector('header h1').append(a);
    a.click();
  });
  await page.getByRole('heading', { level: 1, name: 'Pru Prose' }).waitFor();
  await ready(page);
  check('another cook’s page starts closed', (await readMore(page).count()) === 1);
});

// ── When something goes wrong ────────────────────────────────────
await visit(
  'list fails',
  {
    before: (c) => {
      let n = 0;
      return c.route('**/api/kitchen-page/*/recipes', (r) =>
        n++ ? r.fallback() : r.fulfill({ status: 500, body: '' })
      );
    }
  },
  async (page) => {
    await goTo(page, `${ON}/kitchen/pat`);
    await page.getByText('Some recipes may be missing.').waitFor();
    check('when the list fails, the first recipes stay', (await cards(page).count()) === 24);
    await page.getByRole('button', { name: 'Try again' }).click();
    await status(page).getByText('400 recipes').waitFor();
    check('Try again loads the rest', true);
  }
);

await visit(
  'slow list',
  {
    before: (c) =>
      c.route('**/api/kitchen-page/*/recipes', async (r) => {
        await new Promise((done) => setTimeout(done, 2500));
        await r.fallback();
      })
  },
  async (page) => {
    await goTo(page, `${ON}/kitchen/pat`);
    await search(page).fill('dish 39');
    await status(page)
      .getByText(/so far. Still loading the rest…/)
      .waitFor();
    check('search says when it’s still loading', true);
    await status(page).getByText('14 recipes', { exact: true }).waitFor();
    check('then covers every recipe', true);
  }
);

await visit('no recipes', {}, async (page) => {
  await goTo(page, `${ON}/kitchen/bo`);
  await page.getByText('No recipes yet.').waitFor();
  check('a cook with none has “No recipes yet”', true);
});

const signedInWithMutes = async (tags) => {
  const sk = generateSecretKey();
  await net.seedEverywhere(
    finalizeEvent({ kind: 10000, created_at: now - 100, content: '', tags }, sk)
  );
  return (c) =>
    c.addInitScript(
      ([pk, key]) => {
        localStorage.setItem('nostrcooking_loggedInPublicKey', pk);
        localStorage.setItem('nostrcooking_privateKey', key);
      },
      [getPublicKey(sk), Buffer.from(sk).toString('hex')]
    );
};
await visit('muted', { before: await signedInWithMutes([['p', big.pk]]) }, async (page) => {
  await goTo(page, `${ON}/kitchen/pat`);
  await page.getByText('You’ve muted this cook').waitFor();
  check('a muted cook’s recipes are hidden', (await cards(page).count()) === 0);
});
await visit(
  'muted word',
  { before: await signedInWithMutes([['word', 'saffron']]) },
  async (page) => {
    await goTo(page, `${ON}/kitchen/pat`);
    await status(page).getByText('399 recipes').waitFor();
    const titles = await page.locator('section[aria-labelledby=featured] .title').allTextContents();
    check(
      'a muted word in a recipe’s text hides it from Featured too',
      JSON.stringify(titles) === JSON.stringify(['Made-up dish 399']),
      titles
    );
  }
);

await visit('follow', {}, async (page) => {
  const sk = generateSecretKey();
  // This account already follows someone, so the new list must keep them.
  const list = finalizeEvent(
    { kind: 3, created_at: now - 100, content: '', tags: [['p', other.pk]] },
    sk
  );
  await net.seedEverywhere(list);
  const sent = [];
  net.onFrame((f) => {
    if (f.dir === 'sent' && f.msg?.[0] === 'EVENT' && f.msg[1].kind === 3) sent.push(f.msg[1]);
  });
  await goTo(page, `${ON}/kitchen/pat`);
  // The server can't say this: it only sends the first recipes. So the page's code is running,
  // and a tap on Follow works.
  await status(page).getByText('400 recipes').waitFor();
  await page.getByRole('button', { name: 'Follow', exact: true }).click();
  const more = page.getByRole('button', { name: 'More options' });
  await more.waitFor();
  if ((await more.getAttribute('aria-expanded')) !== 'true') await more.click();
  await page.getByRole('button', { name: 'Sign in by importing a private key' }).click();
  await page.locator('[data-nsec-field]').fill(nip19.nsecEncode(sk));
  await page.getByRole('button', { name: 'Login', exact: true }).click();
  await page.getByRole('button', { name: 'Following', exact: true }).waitFor({ timeout: 40000 });
  const follows = sent
    .at(-1)
    ?.tags.map((t) => t[1])
    .sort();
  check(
    'Follow finishes after signing in, and keeps the rest of the list',
    JSON.stringify(follows) === JSON.stringify([other.pk, big.pk].sort()),
    follows
  );
  check('still on the page', page.url().endsWith('/kitchen/pat'), page.url());
});

await visit('switched off', {}, async (page, { asked }) => {
  const naddr = nip19.naddrEncode({ kind: 30023, pubkey: big.pk, identifier: 'dish-1' });
  await goTo(page, `${OFF}/recipe/${naddr}`);
  await page.getByRole('heading', { level: 1, name: 'Made-up dish 001' }).waitFor();
  await page.waitForTimeout(1500);
  check(
    'switched off: the cook links to the profile, and nothing is asked',
    (await page.locator(`a[href="/user/${nip19.npubEncode(big.pk)}"]`).count()) > 0 &&
      !asked.some((p) => p.startsWith('/api/kitchen-page'))
  );
});

// Last: a new page read while every relay is down.
control('down');
{
  // Answers are kept for a minute, so use a server that hasn't read anything yet.
  const fresh = await serve(true);
  const r = await fetch(`${fresh}/kitchen/sam`);
  check(
    'relays down: a temporary error, not kept',
    r.status === 503 && r.headers.get('cache-control') === 'no-store',
    [r.status, r.headers.get('cache-control')]
  );
}

net.verify(check);
await browser.close();
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
