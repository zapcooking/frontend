// Browser check: a cook's public page at /kitchen/<name>, with made-up cooks and recipes.
// It starts the built website itself, once with pages on and once with them off. Every relay
// is a local one, in the browser and on the server, so nothing is read or published outside.
//
//   pnpm build
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/kitchen-page/demo.mjs
//   # Safari's engine: BROWSER=webkit   Screenshots: SHOTS=/some/folder
//
// Needs `nak` on PATH (scripts/qa/lib/localRelays.mjs).
import { spawn, spawnSync } from 'node:child_process';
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
    sk,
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
/** Has recipes and packs, and no page yet. */
const maker = person();
/** The same, for what can go wrong. */
const unlucky = person();
/** Has links in the bio. */
const linker = person();
/** Has a connected blog and a private list of its recipes. */
const blogger = person();
const BLOG = `ben-${blogger.pk.slice(0, 12)}.blog`;
const onBlog = (path) => `https://${BLOG}/${path}`;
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
/** Five lines on a phone with the links written in full, and four once they're shortened. */
const LINK_BIO = [
  'One.',
  'Two.',
  'Three.',
  'https://short.example/a-page/about-recipes-12345'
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
  ...[maker, unlucky].flatMap((c) => [
    c.profile({ name: c === maker ? 'Mia Maker' : 'Una Unlucky', about: 'Made up.' }),
    ...Array.from({ length: 12 }, (_, i) => c.recipe(i, undefined, [photo(i)])),
    c.pack('first', 'First pack', [c.a(30023, 'dish-1')]),
    c.pack('second', 'Second pack', [c.a(30023, 'dish-2')])
  ]),
  linker.profile({ name: 'Liv Linker', about: LINK_BIO }),
  linker.settings({}),
  linker.recipe(0, undefined, [photo(0)]),
  blogger.profile({
    name: 'Ben Blogger',
    about: `My blog: ${onBlog('')} and https://else.example`
  }),
  blogger.recipe(1, 'Already here', [photo(1), ['r', onBlog('recipe-1/')]]),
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
  mia: maker.pk,
  una: unlucky.pk,
  liv: linker.pk,
  ben: blogger.pk,
  oli: other.pk
};
/** Made-up blogs, by address. */
const blogs = {};
/** Accounts whose membership 'ended', or can't be checked ('down'). Everyone else is a member. */
const members = {};
const control = (relays = 'ok') =>
  writeFileSync(CONTROL, JSON.stringify({ names, relays, blogs, members }));
control();

// The website's local database, with the tables for blogs. Another check may be adding them too.
const sql = (...args) =>
  spawnSync('npx', ['wrangler', 'd1', 'execute', 'zapcooking-scheduler', '--local', ...args], {
    encoding: 'utf8'
  });
const tablesReady = () =>
  sql('--command', 'SELECT 1 FROM kitchen_blogs, rate_counts, blog_list_recipes LIMIT 1').status ===
  0;
if (!tablesReady()) {
  for (const file of [
    '0014_create_rate_counts',
    '0016_create_kitchen_blogs',
    '0018_create_blog_lists'
  ])
    sql('--file', `migrations/scheduler/${file}.sql`);
  // If another check was adding them at the same moment, it may need a little longer.
  let ready = tablesReady();
  for (let tries = 0; !ready && tries < 5; tries++) {
    await new Promise((done) => setTimeout(done, 1000));
    ready = tablesReady();
  }
  if (!ready) throw new Error('could not prepare the local database');
}
{
  // 60 made-up recipes, as staff would have loaded them.
  const rows = Array.from({ length: 60 }, (_, i) => {
    const title =
      i === 0 ? '' : i === 2 ? 'A dish with a very long name '.repeat(5) : `Blog dish ${i}`;
    const url = onBlog(`recipe-${i}/`);
    return `('${blogger.pk}', ${i}, '${url}', '${title}', 'https://image.example/b${i}.png', ${now - i}, '[]')`;
  });
  const { status, stderr } = sql(
    '--command',
    `INSERT INTO kitchen_blogs VALUES ('${blogger.pk}', '${BLOG}', '${onBlog('')}', 'link', 1, ${now});
     INSERT INTO blog_lists VALUES ('${blogger.pk}', '${BLOG}', ${now}, ${now});
     INSERT INTO blog_list_recipes VALUES ${rows.join()};`
  );
  if (status !== 0) throw new Error(`could not add the made-up list: ${stderr}`);
}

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
        KITCHEN_PAGES_ACCOUNTS: [
          big,
          small,
          bare,
          closed,
          wordy,
          prose,
          maker,
          unlucky,
          linker,
          blogger
        ]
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
  for (const path of ['/kitchen/pat', '/kitchen/PAT', '/kitchen/cam', '/kitchen/nobody']) {
    got = await answer(path, OFF);
    check(`switched off: ${path} is as before`, got[0] === 404, got);
  }
  got = await answer('/kitchen', OFF);
  check('/kitchen goes to the feed', got[0] === 302 && got[1] === '/feed', got);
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
    .getByText(/^\d+ recipes?$/)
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
  for (const n of ['wes', 'pru', 'pat', 'liv'])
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
    for (const n of ['wes', 'pru', 'pat', 'liv']) {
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

// ── My Kitchen → My page ─────────────────────────────────────────
const signedInAs = (cook) => (c) =>
  c.addInitScript(
    ([pk, key]) => {
      localStorage.setItem('nostrcooking_loggedInPublicKey', pk);
      localStorage.setItem('nostrcooking_privateKey', key);
    },
    [cook.pk, Buffer.from(cook.sk).toString('hex')]
  );
/** Every page settings record a browser sends, with the relay it goes to. */
const records = [];
net.onFrame((f) => {
  if (f.dir === 'sent' && f.msg?.[0] === 'EVENT' && f.msg[1].kind === 30078)
    records.push({ url: new URL(f.url).hostname, event: f.msg[1] });
});
const recordsBy = (cook) => records.filter((r) => r.event.pubkey === cook.pk);
const group = (page, name) => page.getByRole('region', { name });
/** Below the header, which stays at the top. */
const toTop = (part) =>
  part.evaluate((e) => {
    e.style.scrollMarginTop = '5rem';
    e.scrollIntoView({ block: 'start' });
  });
const chosenIn = (page, name) => group(page, name).locator('ol .name').allTextContents();
const focusedLabel = (page) =>
  page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? '');
const myPageTab = (page) =>
  page.getByRole('navigation', { name: 'My Kitchen sections' }).getByText('My page');
const saveButton = (page) => page.getByRole('button', { name: 'Save', exact: true });

await visit('My page', { before: signedInAs(maker) }, async (page, { context }) => {
  await goTo(page, `${ON}/my-kitchen`);
  await myPageTab(page).click();
  await page.waitForURL('**/my-kitchen/page');
  const onSwitch = page.getByRole('switch', { name: 'Page on' });
  await onSwitch.waitFor();
  check('a new page starts off', (await onSwitch.getAttribute('aria-checked')) === 'false');
  check(
    'there’s no link to view or copy yet',
    (await page.getByText('View your page').count()) === 0
  );

  // All of it by keyboard.
  await onSwitch.focus();
  await page.keyboard.press('Space');
  const featured = group(page, 'Featured recipes');
  await featured.getByRole('button', { name: 'Choose recipes' }).focus();
  await page.keyboard.press('Enter');
  for (const n of ['003', '001', '007', '002', '009', '010']) {
    await featured.getByRole('checkbox', { name: `Made-up dish ${n}` }).focus();
    await page.keyboard.press('Space');
  }
  check(
    'six at most',
    (await featured.getByRole('checkbox', { name: 'Made-up dish 011' }).isDisabled()) &&
      (await featured.getByText('You’ve chosen 6').count()) === 1
  );
  await shot(page, 'my-page-choosing');
  await featured.getByRole('searchbox').fill('dish 011');
  check('search narrows the list', (await featured.getByRole('checkbox').count()) === 1);
  await featured.getByRole('button', { name: 'Done' }).click();

  await featured.getByRole('button', { name: 'Move Made-up dish 001 up' }).focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() =>
    /dish 001 down$/.test(document.activeElement?.getAttribute('aria-label') ?? '')
  );
  check('moved to the top, the focus stays with it', true);
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(100);
  check(
    'and moves on down with it',
    (await focusedLabel(page)) === 'Move Made-up dish 001 down' &&
      (await chosenIn(page, 'Featured recipes'))
        .slice(0, 3)
        .join()
        .replace(/Made-up dish /g, '') === '003,007,001',
    [await focusedLabel(page), await chosenIn(page, 'Featured recipes')]
  );
  check(
    'a screen reader hears where it is',
    (await featured.getByText('Made-up dish 001 is now 3 of 6.').count()) === 1
  );
  for (const n of ['002', '009', '010'])
    await featured.getByRole('button', { name: `Remove Made-up dish ${n}` }).click();

  const packs = group(page, 'Collections');
  await packs.getByRole('button', { name: 'Choose Recipe Packs' }).click();
  await packs.getByRole('checkbox', { name: /Second pack/ }).check();
  await packs.getByRole('checkbox', { name: /First pack/ }).check();
  await packs.getByRole('button', { name: 'Done' }).click();
  const wide = await page.evaluate(() => document.documentElement.scrollWidth);
  check('My page: nothing is wider than a 375 px phone', wide <= 375, wide);

  await saveButton(page).click();
  await page.getByText('Saved. Your page is on.').waitFor();
  await shot(page, 'my-page-saved');
  const sent = recordsBy(maker);
  check(
    'one signed record, to the three relays and not Pantry or nostr.wine',
    new Set(sent.map((r) => r.event.id)).size === 1 &&
      ['nos.lol', 'relay.nostr.net', 'relay.primal.net'].every((h) =>
        sent.some((r) => r.url === h)
      ) &&
      !sent.some((r) => ['pantry.zap.cooking', 'nostr.wine'].includes(r.url)),
    sent.map((r) => r.url)
  );

  // As a reader sees it.
  await page.getByRole('link', { name: 'View your page' }).click();
  await page.getByRole('heading', { level: 1, name: 'Mia Maker' }).waitFor();
  const titles = (name) =>
    page.locator(`section[aria-labelledby=${name}] .title`).allTextContents();
  check(
    'the page has the choices, in order',
    (await titles('featured')).join() === 'Made-up dish 003,Made-up dish 007,Made-up dish 001' &&
      (await titles('collections')).join() === 'Second pack,First pack',
    [await titles('featured'), await titles('collections')]
  );

  // Coming back later, the saved choices are there. Then turn it off.
  await goTo(page, `${ON}/my-kitchen/page`);
  await page.getByRole('link', { name: 'View your page' }).waitFor();
  await group(page, 'Collections').getByText('First pack').waitFor();
  check(
    'coming back shows what was saved',
    (await chosenIn(page, 'Featured recipes')).length === 3
  );
  await onSwitch.click();
  await saveButton(page).click();
  await page
    .getByText('Saved. Your page is off. Some people may still see it for about a minute.')
    .waitFor();
  const last = JSON.parse(recordsBy(maker).at(-1).event.content);
  check(
    'turned off, the choices are kept',
    last.page === 'off' && last.featured.length === 3,
    last
  );
  // A fresh copy can be two seconds old, so ask until it isn't.
  let closedPage = 0;
  for (let i = 0; i < 30 && closedPage !== 302; i++) {
    closedPage = (await fetch(`${ON}/kitchen/mia?fresh`, { redirect: 'manual' })).status;
    if (closedPage !== 302) await page.waitForTimeout(200);
  }
  check('and the page goes to the profile', closedPage === 302, closedPage);
  await page.reload();
  await onSwitch.waitFor();
  check(
    'a page that’s off has no link to copy',
    (await page.getByRole('button', { name: 'Copy link' }).count()) === 0
  );

  // Another device saves while this one is open.
  await onSwitch.click();
  await group(page, 'Featured recipes')
    .getByRole('button', { name: 'Remove Made-up dish 007' })
    .click();
  const count = recordsBy(maker).length;
  const elsewhere = maker.settings({ featured: [maker.a(30023, 'dish-5')] });
  await net.seed(
    finalizeEvent(
      { kind: 30078, tags: elsewhere.tags, content: elsewhere.content, created_at: now + 600 },
      maker.sk
    ),
    ['wss://nos.lol', 'wss://relay.primal.net']
  );
  await saveButton(page).click();
  await page.getByText('Your page was changed on another device').waitFor();
  await shot(page, 'my-page-other-device');
  check(
    'a change from another device isn’t saved over, and mine stay on screen',
    recordsBy(maker).length === count && (await chosenIn(page, 'Featured recipes')).length === 2
  );
  await page.getByRole('button', { name: 'Use the other device’s choices' }).click();
  check(
    'the other device’s choices can be shown',
    (await chosenIn(page, 'Featured recipes')).join().trim() === 'Made-up dish 005',
    await chosenIn(page, 'Featured recipes')
  );
  void context;
});

await visit('My page, refused', { before: signedInAs(unlucky) }, async (page) => {
  const refuse = { accepts: [0, 1, 3, 10002] };
  await goTo(page, `${ON}/my-kitchen/page`);
  await page.getByRole('switch', { name: 'Page on' }).click();
  net.set('wss://nos.lol', refuse);
  net.set('wss://relay.primal.net', refuse);
  await saveButton(page).click();
  await page.getByText('We couldn’t confirm that your changes were saved.').waitFor();
  check(
    'a refused save says so and keeps the choices',
    (await page.getByRole('switch', { name: 'Page on' }).getAttribute('aria-checked')) === 'true'
  );
  net.set('wss://nos.lol', {});
  net.set('wss://relay.primal.net', {});
  await saveButton(page).click();
  await page.getByText('Saved. Your page is on.').waitFor();
  check(
    'trying again sends the same signed record',
    new Set(recordsBy(unlucky).map((r) => r.event.id)).size === 1
  );
  for (const u of ['wss://nos.lol', 'wss://relay.primal.net']) net.set(u, { dead: true });
  await page.reload();
  await page.getByText('We couldn’t load your page settings').waitFor({ timeout: 30000 });
  check(
    'settings that can’t be loaded can’t be saved over',
    (await saveButton(page).count()) === 0
  );
  for (const u of ['wss://nos.lol', 'wss://relay.primal.net']) net.set(u, {});
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByRole('switch', { name: 'Page on' }).waitFor();
  check('Try again loads them', true);

  // Saved choices stay when the list to choose from can't be loaded.
  await group(page, 'Featured recipes').getByRole('button', { name: 'Choose recipes' }).click();
  await group(page, 'Featured recipes').getByRole('checkbox', { name: 'Made-up dish 004' }).check();
  await saveButton(page).click();
  await page.getByText('Saved. Your page is on.').waitFor();
  await page.route('**/choices', (r) => r.fulfill({ status: 500, body: '' }));
  await page.reload();
  await page.getByText('Some of your recipes or Recipe Packs couldn’t be loaded.').waitFor();
  check(
    'a choice that couldn’t be loaded stays, and says so',
    (await chosenIn(page, 'Featured recipes')).join() === 'Couldn’t be loaded',
    await chosenIn(page, 'Featured recipes')
  );
  await page.unroute('**/choices');
  await page.getByRole('button', { name: 'Try again' }).click();
  await group(page, 'Featured recipes').locator('ol').getByText('Made-up dish 004').waitFor();
  check('Try again names it', true);
});

// ── Your blog ────────────────────────────────────────────────────
const blogPart = (page) => page.getByRole('region', { name: 'Your blog', exact: true });
await visit('Your blog', { before: signedInAs(maker) }, async (page) => {
  // Different each time, because a blog stays with the account that proved it.
  const host = `mia-${maker.pk.slice(0, 12)}.blog`;
  const home = `https://${host}/`;
  const put = (page) => {
    blogs[home] = page;
    control();
  };
  await goTo(page, `${ON}/my-kitchen/page`);
  const part = blogPart(page);
  const address = part.getByLabel('Blog address');
  const says = (text) => part.getByRole('status').getByText(text).waitFor();
  const check_ = part.getByRole('button', { name: 'Check' });

  const oldList = group(page, 'Recipes on your blog');
  await oldList.getByRole('button', { name: 'Delete my list' }).waitFor();
  const topOf = (e) => e.evaluate((el) => el.getBoundingClientRect().top);
  check(
    'without a blog, deleting an old list comes after connecting one, and only once',
    (await oldList.count()) === 1 && (await topOf(oldList)) > (await topOf(check_))
  );
  await toTop(part);
  await shot(page, 'links-no-blog');
  await address.fill('site.com/@mia');
  await check_.click();
  await says(/Blogs inside another website/);
  check('a blog inside another website isn’t checked', true);

  await address.fill(host);
  check('the message goes once the address changes', !(await part.getByRole('status').innerText()));
  const lines = part.locator('code.line');
  await lines.nth(1).waitFor();
  const [link, code] = await lines.allTextContents();
  check(
    'shows the link and the code to add',
    link === '<a href="https://zap.cooking/kitchen/mia" rel="me">My recipes on Zap Cooking</a>' &&
      /^<meta name="zapcooking-blog" content="[0-9a-f]{32}">$/.test(code),
    [link, code]
  );
  const wide = await page.evaluate(() => document.documentElement.scrollWidth);
  check('nothing is wider than a phone', wide <= 375, wide);
  await part.scrollIntoViewIfNeeded();
  await shot(page, 'your-blog');

  await check_.click();
  await says(`We couldn’t load ${host}.`);
  put({ html: '<p>No proof</p>' });
  await address.press('Enter');
  await says(/didn’t find your link or code/);
  put({ status: 403 });
  await check_.click();
  await says(/doesn’t let our check in/);
  check('not loaded, not found and blocked each say so', true);
  put({ html: `<!-- ${link} -->` });
  await check_.click();
  await says(/didn’t find your link or code/);
  check('a link in a comment doesn’t count', true);

  put({ html: `<footer>${link}</footer>` });
  await check_.click();
  await says(`Found it. ${host} is connected to your account.`);
  const bottom = await part.getByRole('status').evaluate((e) => e.getBoundingClientRect().bottom);
  check('the answer is above the bottom bar', bottom < 684, bottom);
  await shot(page, 'your-blog-found');
  await page.reload();
  await part.getByText(`${host} is connected to your account.`).waitFor();
  await shot(page, 'your-blog-connected');
  check('the link is found, and it’s still there after a reload', true);

  await address.fill(host);
  put({ html: '<p>No proof</p>' });
  await check_.click();
  await says(/didn’t find your link or code, so it’s no longer connected to your account/);
  check(
    'it stops counting once the link is gone, and says so',
    !(await part.getByText(`${host} is connected to your account.`).count())
  );
  await shot(page, 'your-blog-disconnected');
  await check_.click();
  await says(/didn’t find your link or code\. Check that/);
  check('it isn’t called connected twice', true);

  put({ to: `${home}en/` });
  await check_.click();
  await says(`${host} sends visitors to ${home}en/. We can’t check a homepage that does that yet.`);
  put({ to: 'https://another.blog/' });
  await check_.click();
  await says(
    `${host} sends visitors to https://another.blog/, so we couldn’t check it. If that’s your blog, enter its homepage address instead.`
  );
  check('says where a homepage sends visitors, and what to do', true);

  put({ html: link.replace('/mia', '/una') });
  await visit('a second account', { before: signedInAs(unlucky) }, async (second) => {
    await goTo(second, `${ON}/my-kitchen/page`);
    const theirs = blogPart(second);
    await theirs.getByLabel('Blog address').fill(host);
    await theirs.getByRole('button', { name: 'Check' }).click();
    await theirs.getByText(/is already connected to another Zap Cooking account/).waitFor();
    check('a second account is stopped', true);
  });
});

// ── Links to recipes on the blog ─────────────────────────────────
await visit('Links to a blog', { before: signedInAs(blogger) }, async (page) => {
  await goTo(page, `${ON}/my-kitchen/page`);
  const part = group(page, 'Recipes on your blog');
  await page.getByRole('button', { name: 'Open my list' }).click();
  await page.getByText('We’ve chosen your newest 50 to start with.').waitFor();
  const chosen = await chosenIn(page, 'Recipes on your blog');
  check(
    'starts with the newest 50, without the one that’s already here',
    chosen.length === 50 && !chosen.includes('Blog dish 1') && chosen.includes('Blog dish 3'),
    chosen.length
  );
  check(
    'says what’s already here, and what couldn’t be read',
    (await part.getByText('Already on Zap Cooking').count()) === 1 &&
      (await page.getByText('We couldn’t read 1 page of your blog.').count()) === 1
  );
  const wide = await page.evaluate(() => document.documentElement.scrollWidth);
  check('My page with links is no wider than a phone', wide <= 375, wide);
  const tooTall = await part.locator('.name > span:first-child').evaluateAll(
    (names) =>
      names.filter((e) => {
        const line = parseFloat(getComputedStyle(e).lineHeight);
        return e.getBoundingClientRect().height > line * 2 + 1;
      }).length
  );
  // The long one is chosen, so it's in both lists. Without the limit it needs more lines.
  const cut = await part
    .locator('.name > span:first-child', { hasText: 'A dish with a very long name' })
    .evaluateAll((names) => names.map((e) => e.scrollHeight > e.clientHeight));
  check(
    'a long name stops at two lines, in both lists',
    tooTall === 0 && cut.length === 2 && cut.every(Boolean),
    [tooTall, cut]
  );
  const promise = page.getByText('Nothing is public until you save.');
  await toTop(part);
  check('“Nothing is public” is on the first screen', (await promise.boundingBox()).y < 600);
  await shot(page, 'links-choose');

  await page.getByRole('switch', { name: 'Page on' }).click();
  const more = group(page, 'More links');
  await more.getByRole('button', { name: 'Add a link' }).click();
  await more.getByLabel('Title').fill('My newsletter');
  await saveButton(page).click();
  await page.getByText('Each of your links needs a title').waitFor();
  check('an unfinished link isn’t saved', recordsBy(blogger).length === 0);
  await more.getByLabel('Address').fill('news.example/join');
  await shot(page, 'links-more');
  await saveButton(page).click();
  await page.getByText('Saved. Your page is on.').waitFor();
  check('“Nothing is public” is gone once it’s saved', (await promise.count()) === 0);
  await shot(page, 'links-saved');
  const saved = recordsBy(blogger);
  const body = JSON.parse(saved[0].event.content);
  check(
    'one signature saves all 50 links and the newsletter',
    new Set(saved.map((r) => r.event.id)).size === 1 &&
      body.links.length === 50 &&
      body.more[0].url === 'https://news.example/join',
    body.more
  );
  check(
    'a link has a title, a photo and an address, and nothing else',
    body.links.every((l) => Object.keys(l).join() === 'title,image,url')
  );

  await page.getByRole('button', { name: 'Delete my list' }).waitFor();
  page.on('dialog', (d) => d.accept());
  await page.getByRole('button', { name: 'Delete my list' }).click();
  await page.getByText('Your list is deleted.').waitFor();
  await page.reload();
  await part.locator('ol .name').first().waitFor();
  check(
    'saved links stay after the list is deleted',
    (await chosenIn(page, 'Recipes on your blog')).length === 50
  );
  await page.getByRole('button', { name: 'Open my list' }).click();
  await page.getByText('There’s no list of your recipes right now.').waitFor();
  check('and the list is gone', true);
});
const linkCards = (page) => page.locator('section[aria-labelledby=links] li');
for (const [size, viewport] of [
  ['computer', { width: 1280, height: 900 }],
  // Last, because it ends by disconnecting the blog.
  ['phone', PHONE]
])
  await visit(`A page with links, ${size}`, { viewport }, async (page, { context }) => {
    await goTo(page, `${ON}/kitchen/ben?fresh`);
    await linkCards(page).first().waitFor();
    await shot(page, `links-page-${size}`);
    const wide = await page.evaluate(() => document.documentElement.scrollWidth);
    check(`${size}: nothing is too wide`, wide <= viewport.width, wide);
    check(`${size}: 12 links first`, (await linkCards(page).count()) === 12);
    await page.getByRole('button', { name: 'Show all 50' }).click();
    check(`${size}: then all of them`, (await linkCards(page).count()) === 50);
    check(
      `${size}: each says where it goes`,
      (await linkCards(page).getByText(`On ${BLOG}`).count()) === 50
    );
    if (size === 'computer') return;

    await search(page).fill('blog dish 17');
    check('search finds a link by its title', (await linkCards(page).count()) === 1);
    /** What the other website is told about where the visit came from. */
    const cameFrom = async (link) => {
      const asked = context.waitForEvent('request', (r) => r.isNavigationRequest());
      await link.click();
      return (await asked).allHeaders().then((h) => h.referer ?? '');
    };
    const site = `${new URL(ON).origin}/`;
    let from = await cameFrom(linkCards(page).getByRole('link'));
    check('the blog sees the website, and not which page', from === site, from);
    from = await cameFrom(page.getByRole('link', { name: `Visit ${BLOG}` }));
    check('so does the Visit button', from === site, from);
    from = await cameFrom(page.getByRole('link', { name: BLOG, exact: true }));
    check('and a link to it in the bio', from === site, from);
    from = await cameFrom(page.getByRole('link', { name: 'else.example' }));
    check('another website in the bio sees nothing', from === '', from);
    from = await cameFrom(page.getByRole('link', { name: 'My newsletter' }));
    check('nor does the newsletter', from === '', from);

    sql('--command', `UPDATE kitchen_blogs SET current = 0 WHERE pubkey = '${blogger.pk}'`);
    await goTo(page, `${ON}/kitchen/ben?fresh`);
    await page.getByRole('link', { name: 'My newsletter' }).waitFor();
    check(
      'once the blog isn’t connected, its links and the Visit button are gone',
      (await linkCards(page).count()) === 0 &&
        (await page.getByRole('link', { name: /^Visit/ }).count()) === 0
    );
    if (await search(page).inputValue()) await search(page).fill('');
    await shot(page, 'links-disconnected');
  });
await visit('My page, blog not connected', { before: signedInAs(blogger) }, async (page) => {
  await goTo(page, `${ON}/my-kitchen/page`);
  await page.getByText('because your blog isn’t connected. Connect it below.').waitFor();
  page.on('dialog', (d) => d.accept());
  await toTop(group(page, 'Recipes on your blog'));
  await shot(page, 'links-my-page-disconnected');
  await page.getByRole('button', { name: 'Delete my list' }).click();
  await page.getByText('We don’t have a list of your recipes now.').waitFor();
  check('a list can be deleted without a connected blog', true);
});

/** Signed in with a browser extension that says no to everything. */
const refusing = (c) =>
  c.addInitScript((pk) => {
    localStorage.setItem('nostrcooking_loggedInPublicKey', pk);
    window.nostr = {
      getPublicKey: async () => pk,
      signEvent: () => Promise.reject(new Error('refused'))
    };
  }, maker.pk);
await visit('Your blog, not signed', { before: refusing }, async (page) => {
  await goTo(page, `${ON}/my-kitchen/page`);
  const part = blogPart(page);
  await part.getByLabel('Blog address').fill('not-signed.blog');
  await part.getByRole('button', { name: 'Check' }).click();
  await part.getByText('We didn’t check, because the request wasn’t signed.').waitFor();
  check('says when the request wasn’t signed', true);
});

const SAID_OFF = 'Saved. Your page is off.';
const OFF_NOT_YET = `${SAID_OFF} Some people may still see it for about a minute.`;
const noName = (nameKnown) => (r) =>
  r.fulfill({ json: { allowed: true, editing: 'yes', name: null, nameKnown } });
// It may have a name, so people may have been able to open it, and it isn't called on.
for (const [what, off, saved] of [['name not looked up', OFF_NOT_YET, 'Saved.']])
  await visit(`My page, ${what}`, { before: signedInAs(unlucky) }, async (page) => {
    await page.route('**/editor', noName(false));
    await goTo(page, `${ON}/my-kitchen/page`);
    const onSwitch = page.getByRole('switch', { name: 'Page on' });
    const says = (text) => page.getByRole('status').getByText(text, { exact: true }).waitFor();
    await onSwitch.waitFor();
    // The switch is on from the steps above.
    await onSwitch.click();
    await saveButton(page).click();
    await says(off);
    await onSwitch.click();
    await saveButton(page).click();
    await says(saved);
    await shot(page, `my-page-${what.replace(/ /g, '-')}`);
    const part = blogPart(page);
    await part.getByLabel('Blog address').fill('no-name.blog');
    await part.getByText('A code, in the homepage’s <head> section').waitFor();
    check(`${what}: saving doesn’t say the page is on`, true);
  });

const turnOffButton = (page) => page.getByRole('button', { name: 'Turn off my page' });
await visit('My page, no name', { before: signedInAs(unlucky) }, async (page) => {
  await page.route('**/editor', noName(true));
  const names = {
    una_cooks: { json: { available: true } },
    una_taken: { json: { available: false } },
    una_later: { status: 500, json: { available: false } }
  };
  await page.route('**/api/nip05/check-availability*', (r) =>
    r.fulfill(names[new URL(r.request().url()).searchParams.get('username')] ?? names.una_taken)
  );
  await page.route('**/api/nip05/claim', (r) =>
    r.fulfill({ json: { success: true, nip05: 'una_cooks@zap.cooking' } })
  );
  await goTo(page, `${ON}/my-kitchen/page`);
  await page.getByText('Your page needs a zap.cooking name').waitFor();
  check('no name: asked to choose one first', (await saveButton(page).count()) === 0);
  await turnOffButton(page).waitFor();
  check(
    'no name: a page that’s on can still be turned off, and isn’t called open',
    (await page.getByText('Nobody can open your page right now').count()) === 1 &&
      (await page.getByText('Your page is on.').count()) === 0
  );
  await shot(page, 'my-page-no-name');
  await page.getByRole('button', { name: 'Choose your name' }).click();
  await page.getByLabel('Your name').fill('una_taken');
  await page.getByText('That name is taken. Try another.').waitFor();
  await page.getByLabel('Your name').fill('una_later');
  await page.getByText('We couldn’t check that name. Try again.').waitFor();
  check('a name that couldn’t be checked isn’t called taken', true);
  await shot(page, 'name-window');
  await page.getByLabel('Your name').fill('una_cooks');
  await page.getByText('Available!').waitFor();
  await page.getByRole('button', { name: 'Choose this name' }).click();
  await page.getByText('zap.cooking/kitchen/una_cooks').waitFor();
  check('with a name, the page can be changed', (await saveButton(page).count()) === 1);
});

// ── Memberships ──────────────────────────────────────────────────
for (const [state, says] of [
  ['ended', 'You need Cook+ to make or change a Kitchen page.'],
  ['down', 'We couldn’t check your membership']
])
  await visit(`My page, membership ${state}`, { before: signedInAs(unlucky) }, async (page) => {
    // It's on, with choices, and the membership is fine when My page opens.
    delete members[unlucky.pk];
    control();
    const onSwitch = page.getByRole('switch', { name: 'Page on' });
    await goTo(page, `${ON}/my-kitchen/page`);
    await onSwitch.waitFor();
    if ((await onSwitch.getAttribute('aria-checked')) === 'false') {
      await onSwitch.click();
      await saveButton(page).click();
      await page.getByText('Saved. Your page is on.').waitFor();
    }
    // Then it isn't, before a save.
    members[unlucky.pk] = state;
    control();
    const count = recordsBy(unlucky).length;
    const featured = group(page, 'Featured recipes');
    await featured.getByRole('button', { name: 'Choose recipes' }).click();
    await featured.getByRole('checkbox', { name: 'Made-up dish 006' }).click();
    await saveButton(page).click();
    await page
      .getByRole('status')
      .getByText(/^Not saved\./)
      .waitFor();
    check(`${state}: a change isn’t signed or sent`, recordsBy(unlucky).length === count);

    await page.reload();
    await page.getByText(says).waitFor();
    check(`${state}: nothing to change or save`, (await saveButton(page).count()) === 0);
    check(
      `${state}: only someone who isn’t a member is sent to Cook+`,
      (await page.getByRole('link', { name: 'Unlock Cook+' }).count()) ===
        (state === 'ended' ? 1 : 0)
    );
    const open = () => fetch(`${ON}/kitchen/una?fresh`, { redirect: 'manual' });
    await page.getByText('Your page is on. You can still turn it off here.').waitFor();
    check(`${state}: the page is still up`, (await open()).status === 200);
    await shot(page, `my-page-membership-${state}`);
    const wide = await page.evaluate(() => document.documentElement.scrollWidth);
    check(`${state}: nothing is wider than a phone`, wide <= 375, wide);

    const before = JSON.parse(recordsBy(unlucky).at(-1).event.content);
    await turnOffButton(page).click();
    await page.getByText(OFF_NOT_YET).waitFor();
    const after = JSON.parse(recordsBy(unlucky).at(-1).event.content);
    check(
      `${state}: it can be turned off, and the choices are kept`,
      after.page === 'off' && JSON.stringify(after.featured) === JSON.stringify(before.featured),
      after
    );
    delete members[unlucky.pk];
    control();
    await page.reload();
    await onSwitch.waitFor();
    check(
      `${state}: once it’s sorted out, the choices are there to change`,
      (await chosenIn(page, 'Featured recipes')).length === before.featured.length
    );
  });

// Our server never answers: a page that's on can still be turned off.
await visit('My page, no answer', { before: signedInAs(maker) }, async (page) => {
  const { tags, content } = maker.settings({ page: 'on' });
  await net.seedEverywhere(
    finalizeEvent({ kind: 30078, tags, content, created_at: now + 900 }, maker.sk)
  );
  await page.route('**/editor', () => {});
  await goTo(page, `${ON}/my-kitchen/page`);
  await page.getByText('We couldn’t check your membership').waitFor({ timeout: 20000 });
  await turnOffButton(page).click();
  await page.getByText(OFF_NOT_YET).waitFor();
  check('no answer from our server: the page can be turned off', true);
});

// Turned off: "may still see it" only if people could open the page before that save.
await visit('My page, turned off', { before: signedInAs(maker) }, async (page) => {
  let date = now + 1000;
  const elsewhere = (settings) => {
    const { tags, content } = maker.settings(settings);
    date += 100;
    return net.seedEverywhere(
      finalizeEvent({ kind: 30078, tags, content, created_at: date }, maker.sk)
    );
  };
  const onSwitch = page.getByRole('switch', { name: 'Page on' });
  const open = async () => {
    await goTo(page, `${ON}/my-kitchen/page`);
    await onSwitch.waitFor();
  };
  const says = (text) => page.getByRole('status').getByText(text, { exact: true }).waitFor();
  const saveMine = async () => {
    await saveButton(page).click();
    await page.getByRole('button', { name: 'Save mine instead' }).click();
  };

  await elsewhere({ page: 'off' });
  await open();
  await group(page, 'Featured recipes').getByRole('button', { name: 'Choose recipes' }).click();
  await group(page, 'Featured recipes').getByRole('checkbox', { name: 'Made-up dish 004' }).check();
  await elsewhere({ page: 'on' });
  await saveMine();
  await says(OFF_NOT_YET);
  check('off here, on from another device, “Save mine instead”: people may still see it', true);

  await elsewhere({ page: 'on' });
  await open();
  await elsewhere({ page: 'off', featured: [maker.a(30023, 'dish-5')] });
  await onSwitch.click();
  await saveMine();
  await says(SAID_OFF);
  check('already off from another device, “Save mine instead”: it’s just off', true);

  await open();
  const two = ['wss://nos.lol', 'wss://relay.primal.net'];
  for (const u of two) net.set(u, { accepts: [0, 1, 3, 10002] });
  await onSwitch.click();
  await saveButton(page).click();
  await page.getByText('We couldn’t confirm that your changes were saved.').waitFor();
  for (const u of two) net.set(u, {});
  await onSwitch.click();
  await saveButton(page).click();
  await says(OFF_NOT_YET);
  check('turning it on wasn’t confirmed, then off: people may still see it', true);
});

await visit('My page, a newer version', { before: signedInAs(linker) }, async (page) => {
  const later = linker.settings({ schemaVersion: 99 });
  await net.seedEverywhere(
    finalizeEvent(
      { kind: 30078, tags: later.tags, content: later.content, created_at: now + 700 },
      linker.sk
    )
  );
  await goTo(page, `${ON}/my-kitchen/page`);
  await page.getByText('They may have been saved by a newer version').waitFor();
  check('settings from a newer version can’t be changed', (await saveButton(page).count()) === 0);
});

await visit('My page, not for this account', { before: signedInAs(other) }, async (page) => {
  await goTo(page, `${ON}/my-kitchen`);
  await page.waitForResponse(/\/editor$/).catch(() => {});
  check('other accounts don’t get the tab', (await myPageTab(page).count()) === 0);
  await goTo(page, `${ON}/my-kitchen/page`);
  await page.getByText('This isn’t available for your account yet.').waitFor();
  check('and the page says so', (await saveButton(page).count()) === 0);
});
await visit('My page, switched off', { before: signedInAs(maker) }, async (page, { asked }) => {
  await goTo(page, `${OFF}/my-kitchen/page`);
  await page.getByText('This isn’t available for your account yet.').waitFor();
  await page.waitForTimeout(1500);
  check(
    'switched off: no tab, and nothing is asked',
    (await myPageTab(page).count()) === 0 && !asked.some((p) => p.startsWith('/api/kitchen-page'))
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
