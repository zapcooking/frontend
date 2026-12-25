// Browser check: hiding a post or an account from everyone, and undoing it (frontend #1298).
//
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs QA_URL=https://<preview>.pages.dev \
//     node scripts/qa/hide-everywhere/demo.mjs
//   # Safari's engine: BROWSER=webkit   one step: ONLY=feed   screenshots: SHOTS=/some/folder
//   # Bites needs a browser that plays H.264: CHROME_PATH=…/Google Chrome
//
// Phone size, about two minutes; the steps run side by side. Accounts made for the run. Every relay,
// API and other website is faked, the review page's too, so nothing is published or saved: previews
// share the live site's storage. The server's own part is covered by unit tests.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { goTo } from '../lib/goTo.mjs';
import { recipeEvent } from '../lib/localRelays.mjs';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { SHOTS, BROWSER = 'chromium', ONLY } = process.env;
const BASE = (process.env.QA_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
const now = Math.floor(Date.now() / 1000);
const account = () => {
  const secret = generateSecretKey();
  return { secret, pubkey: getPublicKey(secret) };
};
const [cook, spammer, friend] = [account(), account(), account()];
const food = [['t', 'foodstr']];
let age = 600;
const make = (who, kind, content, tags = food) =>
  finalizeEvent({ kind, created_at: now - age++, content, tags }, who.secret);
const clip = (who, name) =>
  make(who, 34236, name, [
    ['d', name],
    ['title', name],
    ['imeta', `url https://media.example/${age}.mp4`, 'm video/mp4', 'dim 540x960'],
    ...food
  ]);

const kept = ['Tomato soup', 'Onion tart', 'Rice pudding', 'Roast chicken', 'Plum jam'].map((d) =>
  make(cook, 1, `${d} for lunch #foodstr`)
);
const bad = make(cook, 1, 'Awful stew nobody should see #foodstr');
const spam = make(spammer, 1, 'Miracle knives for sale #foodstr');
const shared = finalizeEvent(
  {
    kind: 6,
    created_at: now - 60,
    content: JSON.stringify(spam),
    tags: [['e', spam.id], ['p', spam.pubkey], ...food]
  },
  friend.secret
);
const nevent = nip19.neventEncode({ id: bad.id });
const quote = make(friend, 1, `Look at this one nostr:${nevent} #foodstr`, [
  ['q', bad.id],
  ...food
]);
const reply = make(spammer, 1, 'Buy knives in my shop', [
  ['e', kept[0].id, '', 'root'],
  ['p', cook.pubkey]
]);
const nice = make(friend, 1, 'That soup looks lovely', [
  ['e', kept[0].id, '', 'root'],
  ['p', cook.pubkey]
]);
const clips = [clip(cook, 'Folding dumplings'), clip(spammer, 'Knife trick')];
// With a picture that loads: the grid leaves out recipes without one by default.
const withPicture = (event, secret) =>
  finalizeEvent(
    { ...event, tags: [...event.tags, ['image', 'https://media.example/dish.svg']] },
    secret
  );
const recipe = recipeEvent(withPicture, cook.secret, { d: 'qa-cake', title: 'Plum Cake' });
const bread = recipeEvent(withPicture, cook.secret, { d: 'qa-bread', title: 'Corn Bread' });
const pack = (who, title) =>
  make(who, 30004, '', [
    ['d', title],
    ['title', title],
    ['t', 'zap-cooking'],
    ['t', 'recipe-pack'],
    ['a', `30023:${cook.pubkey}:qa-cake`],
    ['a', `30023:${cook.pubkey}:qa-bread`]
  ]);
const packs = [pack(cook, 'Sunday baking'), pack(spammer, 'Knife club')];
const events = [
  ...kept,
  bad,
  spam,
  shared,
  quote,
  reply,
  nice,
  ...clips,
  recipe,
  bread,
  ...packs,
  make(cook, 0, JSON.stringify({ name: 'Cook Ana' }), []),
  make(spammer, 0, JSON.stringify({ name: 'Knife Deals' }), []),
  make(friend, 0, JSON.stringify({ name: 'Friend Ben' }), [])
];
const link = {
  account: nip19.npubEncode(spammer.pubkey),
  post: nip19.noteEncode(bad.id),
  recipe: nip19.naddrEncode({ kind: 30023, pubkey: cook.pubkey, identifier: 'qa-cake' }),
  pack: nip19.naddrEncode({ kind: 30004, pubkey: cook.pubkey, identifier: 'Sunday baking' })
};
// The site's own admin key: signing in as it only shows the page, and every answer is made up.
const ADMIN = 'a723805cda67251191c8786f4da58f797e6977582301354ba8e91bcb0342dc9c';
const CLIP = readFileSync(new URL('../../../src/lib/video/fixtures/plain.mp4', import.meta.url));
const PICTURE =
  '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="#d9a441"/></svg>';
const hash = (text) => createHash('sha256').update(text).digest('hex');
const EVERYTHING = [
  { type: 'account', value: spammer.pubkey },
  { type: 'post', value: bad.id },
  { type: 'address', value: `30023:${cook.pubkey}:qa-cake` }
];

const browser = await playwright[BROWSER].launch({
  executablePath: process.env.CHROME_PATH || undefined
});
let failed = 0;
const matches = (f, e) =>
  (!f.ids || f.ids.includes(e.id)) &&
  (!f.kinds || f.kinds.includes(e.kind)) &&
  (!f.authors || f.authors.includes(e.pubkey)) &&
  (!f.since || e.created_at >= f.since) &&
  (!f.until || e.created_at <= f.until) &&
  Object.entries(f).every(
    ([k, v]) => k[0] !== '#' || e.tags.some((t) => t[0] === k[1] && v.includes(t[1]))
  );

/** A phone, with its own copy of the list. `answer`: 'ok', 'down', or how long to take in ms. */
async function device(step, { items = [], answer = 'ok', as } = {}) {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2
  });
  context.setDefaultTimeout(20000);
  context.setDefaultNavigationTimeout(45000);
  const d = { context, items: [...items], answer, asked: 0, log: [] };
  d.check = (what, ok, detail = '') => {
    if (!ok) failed++;
    d.log.push(`${ok ? 'ok  ' : 'FAIL'}  ${what}${ok || !detail ? '' : `: ${detail}`}`);
  };
  if (as)
    await context.addInitScript((pubkey) => {
      localStorage.setItem('nostrcooking_loggedInPublicKey', pubkey);
      localStorage.setItem('nostrcooking_authMethod', 'nip07');
      window.nostr = {
        getPublicKey: async () => pubkey,
        signEvent: async (event) => ({ ...event, pubkey, id: '0'.repeat(64), sig: '0'.repeat(128) })
      };
    }, as);
  await context.route(
    (url) => url.origin !== new URL(BASE).origin,
    (route) => {
      const url = route.request().url();
      if (!url.startsWith('https://media.example/')) return route.abort();
      return url.endsWith('.svg')
        ? route.fulfill({ contentType: 'image/svg+xml', body: PICTURE })
        : route.fulfill({ contentType: 'video/mp4', body: CLIP });
    }
  );
  await context.route('**/api/**', (route) => route.fulfill({ status: 503, json: {} }));
  await context.route('**/api/hidden', async (route) => {
    d.asked++;
    if (d.answer === 'down') return route.fulfill({ status: 503, json: { error: 'unavailable' } });
    if (typeof d.answer === 'number') await new Promise((go) => setTimeout(go, d.answer));
    const of = (type) =>
      d.items.filter((i) => i.type === type && !i.undone).map((i) => hash(i.value));
    const list = { accounts: of('account'), posts: of('post'), addresses: of('address') };
    return route.fulfill({ json: { version: 1, ...list } }).catch(() => {});
  });
  await context.route('**/api/admin/reads-moderation', (route) =>
    route.fulfill({
      json: {
        lists: { blockedPubkeys: [], blockedEventIds: [], blockedNaddrs: [], denylist: [] },
        queue: { open: [], handled: [], openTotal: 0, handledTotal: 0, hits: [], incomplete: false }
      }
    })
  );
  await context.route('**/api/admin/hidden', (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { items: d.items } });
    const { action, type, value } = route.request().postDataJSON();
    const at = new Date().toISOString();
    const before = d.items.find((i) => i.type === type && i.value === value);
    const item =
      action === 'hide' ? { type, value, by: ADMIN, at } : { ...before, undone: { by: ADMIN, at } };
    d.items = [item, ...d.items.filter((i) => i !== before)];
    return route.fulfill({ json: { item } });
  });
  await context.routeWebSocket(/.*/, (ws) =>
    ws.onMessage((raw) => {
      const [type, id, ...filters] = JSON.parse(String(raw));
      if (type === 'EVENT') return ws.send(JSON.stringify(['OK', id.id, true, '']));
      if (type !== 'REQ') return;
      for (const e of events)
        if (filters.some((f) => matches(f, e))) ws.send(JSON.stringify(['EVENT', id, e]));
      ws.send(JSON.stringify(['EOSE', id]));
    })
  );
  // The feed skips drawing posts far below the screen, and WebKit leaves those out of innerText.
  // Without this a post could look gone when it's only further down.
  await context.addInitScript(() =>
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style');
      style.textContent = '* { content-visibility: visible !important }';
      document.head.append(style);
    })
  );
  const page = (d.page = await context.newPage());
  d.open = (path) => goTo(page, `${BASE}${path}`);
  d.text = () => page.locator('body').innerText();
  /** Waits for the words, then says whether they came. */
  d.shows = async (words, wait = 15000) => {
    const until = Date.now() + wait;
    while (Date.now() < until) {
      if ((await d.text().catch(() => '')).includes(words)) return true;
      await page.waitForTimeout(100);
    }
    return false;
  };
  d.gone = async (words, wait = 8000) => {
    const until = Date.now() + wait;
    while (Date.now() < until) {
      if (!(await d.text().catch(() => words)).includes(words)) return true;
      await page.waitForTimeout(100);
    }
    return false;
  };
  d.shot = async (name) => {
    if (!SHOTS) return;
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${SHOTS}/${BROWSER}-${step}-${name}.png` });
  };
  return d;
}

/** The page asks for the list again when it's looked at after five minutes. */
const lookAgainLater = (page) =>
  page.evaluate(() => {
    const now = Date.now;
    Date.now = () => now() + 6 * 60 * 1000;
    document.dispatchEvent(new Event('visibilitychange'));
    Date.now = now;
  });

const steps = {
  /** The review page: add and undo an account and a post. */
  async review(d) {
    const { page, check } = d;
    const press = (name) => page.getByRole('button', { name, exact: true }).first().click();
    const paste = (text) => page.getByLabel('Link or ID of the post or account').fill(text);
    await d.open('/admin/reads-moderation');
    check('the review page has the list', await d.shows('Hidden now (0)'));
    await page.getByRole('heading', { name: 'Hide everywhere' }).scrollIntoViewIfNeeded();
    await d.shot('1-empty');
    await paste(link.account);
    await press('Continue');
    check('it asks first', await d.shows('Hide this account from everyone?'));
    check('…and nothing is hidden yet', d.items.length === 0);
    await d.shot('2-ask-account');
    await press('Hide account');
    check('the account is hidden', await d.shows('Hidden now (1)'));
    check('…and it says by whom', await d.shows('Hidden by the main admin'));
    await d.shot('3-account-hidden');
    await paste(`${BASE}/${nevent}`);
    await press('Continue');
    check('a link to a post asks about the post', await d.shows('Hide this post from everyone?'));
    await d.shot('4-ask-post');
    await press('Hide post');
    check('both are listed', await d.shows('Hidden now (2)'));
    await press('Undo');
    check('Undo brings one back', await d.shows('Hidden now (1)'));
    await page.getByText('Undone (1)').click();
    check('…and keeps the record', await d.shows('Undone by the main admin'));
    await d.shot('5-undone');
    const wide = await page.evaluate(() => {
      const el = document.querySelector('#app-scroll');
      return el.scrollWidth > el.clientWidth;
    });
    check('nothing is cut off at phone width', !wide);
  },

  /** The feed, then the same feed after a change, both ways, without a deploy. */
  async feed(d) {
    const { check } = d;
    await d.open('/feed?tab=global');
    check('with nothing hidden, the feed has everything', await d.shows('Awful stew'));
    check('…with the shared post', await d.shows('Miracle knives'));
    await d.shot('1-before');
    d.items = [...EVERYTHING];
    await d.page.reload();
    check('hidden: the feed still has the rest', await d.shows('Tomato soup'));
    check('…without the post, though it was saved in the browser', await d.gone('Awful stew'));
    check('…and without the account, or a repost of it', await d.gone('Miracle knives'));
    await d.page.waitForTimeout(4000);
    const later = await d.text();
    check('…and they stay away', !/Awful stew|Miracle knives|Knife Deals/.test(later));
    await d.shot('2-hidden');
    d.items = [];
    await d.page.reload();
    await d.page.waitForTimeout(3000);
    await d.page.reload();
    check('undone: the post is back', await d.shows('Awful stew'));
    check('…and so is the account', await d.shows('Miracle knives'));
  },

  async pages(d) {
    const { check } = d;
    d.items = [...EVERYTHING];
    const none = "This content isn't available";
    for (const [name, path] of [
      ['the hidden post', `/${link.post}`],
      ["the hidden account's profile", `/user/${link.account}`],
      ['the hidden recipe', `/recipe/${link.recipe}`]
    ]) {
      await d.open(path);
      check(`${name} says it isn't available`, await d.shows(none));
    }
    await d.shot('1-unavailable');
    await d.open(`/${nip19.noteEncode(kept[0].id)}`);
    check('a thread keeps its other replies', await d.shows('That soup looks lovely'));
    check("…without the hidden account's", await d.gone('Buy knives'));
    await d.open(`/${nip19.noteEncode(quote.id)}`);
    check('someone who quoted it keeps their post', await d.shows('Look at this one'));
    check('…without the quoted words', await d.gone('Awful stew'));
    await d.shot('2-quote');
  },

  async search(d) {
    d.items = [...EVERYTHING];
    await d.open('/search?q=for');
    d.check('search finds the rest', await d.shows('Tomato soup'));
    d.check('…and nothing hidden', !/Awful stew|Miracle knives/.test(await d.text()));
  },

  async fresh(d) {
    d.items = [...EVERYTHING];
    await d.open('/feed?tab=fresh');
    d.check('Fresh has the rest', await d.shows('Tomato soup'));
    d.check('…and nothing hidden', !/Awful stew|Miracle knives/.test(await d.text()));
  },

  async bites(d) {
    d.items = [EVERYTHING[0]];
    await d.open('/bites');
    d.check('Bites has the other clip', await d.shows('Folding dumplings'));
    d.check('…and not the hidden one', !(await d.text()).includes('Knife trick'));
  },

  /** The list is slow: the feed is shown, and what is hidden goes when the list comes. */
  async slow(d) {
    d.items = [...EVERYTHING];
    d.answer = 6000;
    await d.open('/feed?tab=global');
    d.check('a slow list: the feed is shown without it', await d.shows('Awful stew', 5500));
    d.check('…and the post goes when the list comes', await d.gone('Awful stew', 12000));
    d.check('…and the account with it', await d.gone('Miracle knives'));
    d.check('…and the rest stays', (await d.text()).includes('Tomato soup'));
  },

  /** The recipe grid starts from its saved first page and may fetch nothing more. */
  async recipes(d) {
    await d.open('/recipes');
    d.check('with nothing hidden, the grid has both recipes', await d.shows('Plum Cake'));
    await d.shows('Corn Bread');
    await d.page.waitForTimeout(1500);
    d.items = [...EVERYTHING];
    d.answer = 6000;
    await d.page.evaluate(() => localStorage.removeItem('zc_hidden_list'));
    await d.page.reload();
    d.check('a slow list: the grid is shown without it', await d.shows('Plum Cake', 5500));
    d.check('…and the recipe goes when the list comes', await d.gone('Plum Cake', 12000));
    d.check('…and the other one stays', (await d.text()).includes('Corn Bread'));
  },

  async packs(d) {
    d.items = [...EVERYTHING];
    d.answer = 6000;
    await d.open('/packs');
    d.check('a slow list: the packs are shown without it', await d.shows('Knife club', 5500));
    d.check("…and the hidden account's goes when it comes", await d.gone('Knife club', 12000));
    d.check('…and the other one stays', (await d.text()).includes('Sunday baking'));
  },

  /** A pack reads recipes saved in the browser first, and fetches only the missing ones. */
  async pack(d) {
    await d.open(`/pack/${link.pack}`);
    d.check('with nothing hidden, the pack has both recipes', await d.shows('Plum Cake'));
    d.check('…and counts two', (await d.shows('Corn Bread')) && (await d.shows('2 recipes')));
    await d.page.waitForTimeout(1500);
    d.items = [...EVERYTHING];
    await d.page.reload();
    d.check('hidden: the pack has the other recipe', await d.shows('Corn Bread'));
    d.check('…and not the saved one', await d.gone('Plum Cake'));
    d.check('…and counts one', /\b1 recipe included/i.test(await d.text()));
    d.check('…and waits for nothing', !/Loading \d+ more|still loading/.test(await d.text()));
    d.items = [];
    await lookAgainLater(d.page);
    d.check('undone while it is open: the recipe is back', await d.shows('Plum Cake', 15000));
    // The heading is styled in capitals, and innerText returns it that way.
    d.check('…and counts two', /\b2 recipes included/i.test(await d.text()));
    d.check('…and waits for nothing', !/Loading \d+ more|still loading/.test(await d.text()));
  },

  /** Hidden since before the first visit, so there is no saved copy to bring back. */
  async packFirstVisit(d) {
    d.items = [...EVERYTHING];
    await d.open(`/pack/${link.pack}`);
    d.check('hidden: the pack has the other recipe', await d.shows('Corn Bread'));
    d.check('…and not the hidden one', await d.gone('Plum Cake'));
    await d.page.waitForTimeout(1500);
    d.items = [];
    await lookAgainLater(d.page);
    d.check('undone while it is open: the recipe is loaded', await d.shows('Plum Cake', 10000));
    d.check('…and counts two', /\b2 recipes included/i.test(await d.text()));
    d.check('…and waits for nothing', !/Loading \d+ more|still loading/.test(await d.text()));
    await d.shot('1-loaded');
  },

  /** The list can't be loaded, with a saved copy and without one. */
  async down(d) {
    d.items = [...EVERYTHING];
    await d.open('/feed?tab=global');
    await d.shows('Tomato soup');
    d.answer = 'down';
    await d.page.reload();
    d.check('the list is down: the feed is shown', await d.shows('Tomato soup'));
    await d.page.waitForTimeout(3000);
    d.check('…with the last copy in use', !/Awful stew|Miracle knives/.test(await d.text()));
    await d.page.evaluate(() => localStorage.removeItem('zc_hidden_list'));
    await d.page.reload();
    await d.page.waitForTimeout(3000);
    await d.page.reload();
    d.check('…and with no copy, everything is shown', await d.shows('Awful stew'));
  }
};

await Promise.all(
  Object.entries(steps)
    .filter(([name]) => !ONLY || ONLY === name)
    .map(async ([name, run]) => {
      const d = await device(name, { as: name === 'review' ? ADMIN : undefined });
      await run(d).catch((error) => d.check(name, false, String(error.message).split('\n')[0]));
      console.log(`\n${name}\n${d.log.join('\n')}`);
      await d.context.close();
    })
);
await browser.close();
console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
