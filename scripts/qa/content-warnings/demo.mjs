// Browser check: posts marked as sensitive are covered until you tap Show.
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/content-warnings/demo.mjs
//   # another host: QA_URL=https://…   Safari's engine: BROWSER=webkit
//   # one step: ONLY=feed   screenshots: SHOTS=/some/folder
//
// Phone size. Accounts made for the run. Every relay, API and other website is faked, so nothing
// is published. Not covered here: group chat, exported pictures and shared links (unit tests).
import { readFileSync } from 'node:fs';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { goTo } from '../lib/goTo.mjs';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const now = Math.floor(Date.now() / 1000);
const account = () => {
  const secret = generateSecretKey();
  return { secret, pubkey: getPublicKey(secret) };
};
const alice = account();
const bob = account();
let age = 0;
const make = (who, kind, content, tags = []) =>
  finalizeEvent({ kind, created_at: now - 600 - ++age, content, tags }, who.secret);
const food = ['t', 'foodstr'];
const warned = (reason) => ['content-warning', reason];

const hunt = make(
  bob,
  1,
  'Butchering day at the farm, start to finish. #foodstr\nhttps://image.example/hunt.png',
  [food, warned('Butchering a deer')]
);
const noReason = make(
  bob,
  1,
  'Cleaning fish on the dock this morning. #foodstr\nhttps://image.example/fish.png',
  [food, warned('')]
);
const loaf = make(alice, 1, 'My sourdough came out of the oven today #foodstr', [food]);
const quote = make(
  alice,
  1,
  `This is how my grandfather taught me. #foodstr nostr:${nip19.neventEncode({ id: hunt.id })}`,
  [food, ['q', hunt.id]]
);
const reply = make(bob, 1, 'Here is how the knife slipped https://image.example/cut.png', [
  ['e', loaf.id, '', 'root'],
  ['p', alice.pubkey],
  warned('Blood')
]);
const answer = make(alice, 1, 'You did that very neatly #foodstr', [
  food,
  ['e', hunt.id, '', 'root'],
  ['p', bob.pubkey]
]);
const article = make(bob, 30023, 'We start at dawn, with sharp knives. '.repeat(40), [
  ['d', 'field-dressing'],
  ['title', 'Field dressing, step by step'],
  ['summary', 'We start at dawn'],
  ['image', 'https://image.example/field.png'],
  food,
  warned('Graphic photos')
]);
const words = {
  hunt: 'Butchering day',
  fish: 'Cleaning fish',
  cut: 'knife slipped',
  field: 'Field dressing'
};
const PHOTO = readFileSync(new URL('../../../static/tags/beef.webp', import.meta.url));

const browser = await playwright[process.env.BROWSER || 'chromium'].launch({
  executablePath: process.env.CHROME_PATH || undefined
});
let failed = 0;
const check = (what, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${what}${ok || !detail ? '' : `: ${detail}`}`);
};
const matches = (f, e) =>
  (!f.ids || f.ids.includes(e.id)) &&
  (!f.kinds || f.kinds.includes(e.kind)) &&
  (!f.authors || f.authors.includes(e.pubkey)) &&
  (!f.since || e.created_at >= f.since) &&
  (!f.until || e.created_at <= f.until) &&
  Object.entries(f).every(
    ([k, v]) => k[0] !== '#' || e.tags.some((t) => t[0] === k[1] && v.includes(t[1]))
  );

async function device() {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2
  });
  context.setDefaultTimeout(15000);
  context.setDefaultNavigationTimeout(45000);
  const events = [
    hunt,
    noReason,
    loaf,
    quote,
    reply,
    answer,
    article,
    make(alice, 0, JSON.stringify({ name: 'Alice Bakes' })),
    make(bob, 0, JSON.stringify({ name: 'Bob Farms' }))
  ];
  const d = { context, /** Every photo asked for. */ photos: [] };
  await context.addInitScript(() => {
    const me = localStorage.getItem('qa_account');
    // Shows who is signed in; signs nothing.
    if (me) window.nostr = { getPublicKey: async () => me, signEvent: () => Promise.reject() };
  });
  await context.route(
    (url) => url.origin !== new URL(BASE).origin,
    (route) => {
      const url = decodeURIComponent(route.request().url());
      // Photos are asked for through a resizing service, so by what the address contains.
      if (!url.includes('image.example/')) return route.abort();
      d.photos.push(url);
      return route.fulfill({ contentType: 'image/webp', body: PHOTO });
    }
  );
  await context.route('**/api/**', (route) => route.fulfill({ status: 503, json: {} }));
  await context.route('**/qa-blank', (route) =>
    route.fulfill({ contentType: 'text/html', body: 'blank' })
  );
  await context.routeWebSocket(/.*/, (ws) =>
    ws.onMessage((raw) => {
      const [type, body, ...filters] = JSON.parse(String(raw));
      if (type === 'EVENT') ws.send(JSON.stringify(['OK', body.id, false, 'blocked: not here']));
      if (type !== 'REQ') return;
      for (const e of events)
        if (filters.some((f) => matches(f, e))) ws.send(JSON.stringify(['EVENT', body, e]));
      ws.send(JSON.stringify(['EOSE', body]));
    })
  );
  d.page = await context.newPage();
  await goTo(d.page, `${BASE}/qa-blank`);
  await d.page.evaluate((pubkey) => {
    localStorage.setItem('qa_account', pubkey);
    localStorage.setItem('nostrcooking_loggedInPublicKey', pubkey);
    localStorage.setItem('nostrcooking_authMethod', 'nip07');
  }, alice.pubkey);
  return d;
}

const visible = (where, text) =>
  where
    .getByText(text)
    .first()
    .waitFor()
    .then(
      () => true,
      () => false
    );
const cover = (where) => where.getByTestId('sensitive-cover');
/** Nothing of a post on the page, also not in what a screen reader or a search would find. */
const hidden = async (d, text, photo) =>
  !(await d.page.locator('body').innerHTML()).includes(text) &&
  !d.photos.some((url) => url.includes(photo));
const show = (where) => where.getByRole('button', { name: 'Show sensitive content' });
const shot = async (d, name, at) => {
  if (!process.env.SHOTS) return;
  if (at) await at.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await d.page.waitForTimeout(500);
  await d.page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
};
/** Before the app runs, a press does nothing. */
async function pressShow(where) {
  const covers = await cover(where).count();
  for (let i = 0; i < 20 && (await cover(where).count()) === covers; i++) {
    await show(where).first().click();
    await where.page().waitForTimeout(300);
  }
}
const note = (e) => `${BASE}/${nip19.noteEncode(e.id)}`;
const card = (d, reason) => d.page.locator('article').filter({ hasText: reason }).first();

const steps = {
  async feed() {
    const d = await device();
    const { page } = d;
    await goTo(page, `${BASE}/feed?tab=fresh`);
    const post = card(d, 'Butchering a deer');
    check('a marked post says Sensitive content', await visible(post, 'Sensitive content'));
    check("…with the author's reason", await visible(post, 'Butchering a deer'));
    check('…and not its words or photo', await hidden(d, words.hunt, 'hunt.png'));
    check('…nor those of one without a reason', await hidden(d, words.fish, 'fish.png'));
    const quoting = card(d, 'my grandfather taught me');
    check('a post quoting it only says so', await visible(quoting, 'Sensitive content'));
    check('a marked article is covered too', await visible(page, 'Graphic photos'));
    check('…title and picture', await hidden(d, words.field, 'field.png'));
    await shot(d, 'feed-article', page.getByText('Graphic photos').first());
    await shot(d, 'feed-1-before', cover(post).first());

    const at = page.url();
    // Marked by its place: once shown, the reason is no longer in it.
    await post.evaluate((el) => el.setAttribute('data-qa', 'hunt'));
    const same = page.locator('[data-qa=hunt]');
    await pressShow(same);
    check('Show brings the words', await visible(same, words.hunt));
    check('…without opening the post', page.url() === at, page.url());
    check(
      '…and the photo',
      await same
        .locator('img[src*="hunt.png"]')
        .first()
        .waitFor()
        .then(
          () => true,
          () => false
        )
    );
    check('the other one stays covered', await hidden(d, words.fish, 'fish.png'));
    check('an ordinary post was never covered', await visible(page, 'My sourdough'));
    await shot(d, 'feed-2-after', same);

    d.photos.length = 0;
    await page.reload();
    check(
      'after a reload it is covered again',
      await visible(card(d, 'Butchering a deer'), 'Sensitive content')
    );
    check('…words and photo too', await hidden(d, words.hunt, 'hunt.png'));
    await d.context.close();
  },

  async profile() {
    const d = await device();
    const { page } = d;
    const them = `${BASE}/user/${nip19.npubEncode(bob.pubkey)}`;
    await goTo(page, `${them}/posts`);
    check('a profile covers both posts', await visible(page, 'Butchering a deer'));
    check('…words and photos', await hidden(d, words.hunt, 'hunt.png'));
    check('…with and without a reason', await hidden(d, words.fish, 'fish.png'));
    await shot(d, 'profile', cover(page).first());
    await goTo(page, `${them}/media`);
    const tiles = page.locator('.media-tile-covered');
    await tiles.first().waitFor();
    check('the Media tab covers their photos', (await tiles.count()) >= 2);
    check('…and loads none of them', d.photos.length === 0, d.photos.join(' '));
    await shot(d, 'media-tab', tiles.first());
    await d.context.close();
  },

  /** The other feed, which has its own small previews of the post above or quoted. */
  async previews() {
    const d = await device();
    const { page } = d;
    const mine = `${BASE}/user/${nip19.npubEncode(alice.pubkey)}`;
    for (const [tab, text, what] of [
      ['replies', 'very neatly', 'a reply'],
      ['posts', 'my grandfather taught me', 'a quoting post']
    ]) {
      await goTo(page, `${mine}/${tab}`);
      check(`${what} is readable`, await visible(page, text));
      check(
        '…the post it is about only says Sensitive content',
        await visible(page, 'Sensitive content')
      );
      check('…and not its words or photo', await hidden(d, words.hunt, 'hunt.png'));
      await shot(d, `preview-${tab}`, page.getByText('Sensitive content').first());
    }
    await d.context.close();
  },

  async quote() {
    const d = await device();
    const { page } = d;
    await goTo(page, note(quote));
    const focused = page.locator('.focused-note');
    check('the quoting post is readable', await visible(focused, 'my grandfather taught me'));
    check('the post it quotes is covered', await visible(focused, 'Butchering a deer'));
    check('…words and photo', await hidden(d, words.hunt, 'hunt.png'));
    await shot(d, 'quote', cover(focused).first());
    await pressShow(focused);
    check('Show opens it there', await visible(focused, words.hunt));
    check('…with one press', (await cover(focused).count()) === 0);
    await d.context.close();
  },

  async thread() {
    const d = await device();
    const { page } = d;
    await goTo(page, note(loaf));
    check('a marked reply is covered in its thread', await visible(page, 'Blood'));
    check('…words and photo', await hidden(d, words.cut, 'cut.png'));
    await shot(d, 'thread', cover(page).first());
    await goTo(page, note(hunt));
    const focused = page.locator('.focused-note');
    check("so is a marked post's own page", await visible(focused, 'Sensitive content'));
    check('…words and photo', await hidden(d, words.hunt, 'hunt.png'));
    check('…and its name in the browser tab', !(await page.title()).includes('Butchering day'));
    await shot(d, 'post-page', cover(focused).first());
    await d.context.close();
  },

  async articles() {
    const d = await device();
    const { page } = d;
    const naddr = nip19.naddrEncode({
      kind: 30023,
      pubkey: bob.pubkey,
      identifier: 'field-dressing'
    });
    const clean = () => hidden(d, words.field, 'field.png');
    await goTo(page, `${BASE}/user/${nip19.npubEncode(bob.pubkey)}/reads`);
    check("a profile's article list covers it", await visible(page, 'Sensitive content'));
    check(
      '…title, summary and picture',
      (await clean()) && (await hidden(d, 'start at dawn', 'field.png'))
    );
    await shot(d, 'articles-1-profile', page.locator('.article-card').first());

    await goTo(page, `${BASE}/reads`);
    const listed = await visible(page, 'Sensitive content');
    check('so does the Reads page', listed);
    check('…title and picture', await clean());
    if (listed) await shot(d, 'articles-2-reads', page.getByText('Sensitive content').first());

    // The way most readers get there: its address is /r/, while a profile links to /reads/.
    await page.locator('.article-card', { hasText: 'Sensitive content' }).first().click();
    await page.waitForURL('**/r/naddr1*');
    check('a tap there opens it covered', await visible(page, 'Graphic photos'));
    check('…without title, text or picture', await clean());
    check('…also not in the browser tab', (await page.title()).startsWith('Sensitive content'));

    await goTo(page, `${BASE}/reads/${naddr}`);
    check('the article page says why', await visible(page, 'Graphic photos'));
    check('…without title, text or picture', await clean());
    check('…with one Show', (await cover(page).count()) === 1);
    await shot(d, 'articles-3-page');
    await pressShow(page.locator('body'));
    check('Show brings the title', await visible(page.locator('h1'), words.field));
    check('…and the text', await visible(page.locator('article'), 'We start at dawn'));
    check('…with one press', (await cover(page).count()) === 0);
    check('the browser tab keeps the title out', !(await page.title()).includes(words.field));
    await shot(d, 'articles-4-shown');
    await page.reload();
    check('after a reload it is covered again', await visible(page, 'Graphic photos'));
    await d.context.close();
  },

  async notification() {
    const d = await device();
    const { page } = d;
    await goTo(page, `${BASE}/notifications`);
    check('a notification only says Sensitive content', await visible(page, 'Sensitive content'));
    check('…not the words of the reply', await hidden(d, words.cut, 'cut.png'));
    await shot(d, 'notification', page.getByText('Sensitive content').first());
    await d.context.close();
  }
};

const names = Object.keys(steps).filter((n) => !process.env.ONLY || process.env.ONLY === n);
for (const name of names) {
  console.log(`\n${name}`);
  await steps[name]().catch((error) => check(name, false, error.message));
}
await browser.close();
console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
