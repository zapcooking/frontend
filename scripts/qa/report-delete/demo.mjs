// Browser check: reporting a post, and deleting your own (frontend #1226).
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/report-delete/demo.mjs
//   # another host: QA_URL=https://…   Safari's engine: BROWSER=webkit
//   # Bites needs a browser that plays H.264: CHROME_PATH=…/Google Chrome
//   # one step: ONLY=report   screenshots: SHOTS=/some/folder
//
// Phone size. Accounts made for the run. Every relay, API and other website is faked, so nothing
// is published.
// The fake relays keep returning a deleted post, as some real ones do.
import { readFileSync } from 'node:fs';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { goTo } from '../lib/goTo.mjs';
import { recipeEvent } from '../lib/localRelays.mjs';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const now = Math.floor(Date.now() / 1000);
const account = () => {
  const secret = generateSecretKey();
  return { secret, pubkey: getPublicKey(secret) };
};
const alice = account();
const bob = account();
const make = (who, kind, content, tags = []) =>
  finalizeEvent({ kind, created_at: now - 600, content, tags }, who.secret);

const mine = make(alice, 1, 'My sourdough came out of the oven today #foodstr', [['t', 'foodstr']]);
const other = make(alice, 1, 'Second loaf is proofing #foodstr', [['t', 'foodstr']]);
const theirs = make(bob, 1, 'Buy my miracle knives, link in bio #foodstr', [['t', 'foodstr']]);
const myReply = make(alice, 1, 'I have a question about these knives', [
  ['e', theirs.id, '', 'root'],
  ['p', bob.pubkey]
]);
const quote = make(bob, 1, `Look at this loaf nostr:${nip19.neventEncode({ id: mine.id })}`, [
  ['q', mine.id],
  ['t', 'foodstr']
]);

// For Fresh, Bites and Plated: two posts each, reported one after the other from one page.
const cat = account();
const fresh = [1, 2].map((n) =>
  make(cat, 1, `Fresh post number ${n}, soup again #foodstr`, [['t', 'foodstr']])
);
const bites = [1, 2].map((n) =>
  make(cat, 34236, `Clip number ${n}`, [
    ['d', `clip-${n}`],
    ['title', `Clip number ${n}`],
    ['imeta', `url https://media.example/${n}.mp4`, 'm video/mp4', 'dim 540x960'],
    ['t', 'foodstr']
  ])
);
const recipe = recipeEvent(finalizeEvent, alice.secret, { d: 'qa-cake', title: 'Plum Cake' });
const address = `30023:${alice.pubkey}:qa-cake`;
const plates = [bob, cat].map((who, n) =>
  make(who, 1111, `Made it https://image.example/${n}.png`, [
    ['A', address],
    ['K', '30023'],
    ['P', alice.pubkey],
    ['a', address],
    ['k', '30023'],
    ['p', alice.pubkey],
    ['t', 'cooked']
  ])
);
// The site's own admin key: signing in as it only shows the page, and every answer is made up.
const admin = { pubkey: 'a723805cda67251191c8786f4da58f797e6977582301354ba8e91bcb0342dc9c' };
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

const CLIP = readFileSync(new URL('../../../src/lib/video/fixtures/plain.mp4', import.meta.url));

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
  const d = {
    context,
    events: [
      mine,
      other,
      theirs,
      myReply,
      quote,
      ...fresh,
      ...bites,
      recipe,
      ...plates,
      make(cat, 0, JSON.stringify({ name: 'Cat Cooks' })),
      make(alice, 0, JSON.stringify({ name: 'Alice Bakes' })),
      make(bob, 0, JSON.stringify({ name: 'Knife Deals' }))
    ],
    /** Kinds the relays refuse. */
    refused: new Set(),
    offered: [],
    /** Every request the relays got, as text. */
    asked: [],
    /** What our review page's address answers, and what it was sent. */
    reviewAnswer: 200,
    reviews: []
  };
  // Two different people can be asked to sign: the page's account, or whoever `signAs` says.
  await context.exposeFunction('__sign', (event) =>
    finalizeEvent(event, ((d.signAs ?? d.who) === bob ? bob : alice).secret)
  );
  await context.addInitScript(() => {
    const me = localStorage.getItem('qa_account');
    if (!me) return;
    window.nostr = {
      getPublicKey: async () => me,
      signEvent: async ({ kind, created_at, tags, content }) =>
        window.__sign({ kind, created_at, tags, content }),
      nip44: { encrypt: async (_, text) => btoa(text), decrypt: async (_, text) => atob(text) }
    };
  });
  await context.route(
    (url) => url.origin !== new URL(BASE).origin,
    (route) => {
      const url = decodeURIComponent(route.request().url());
      // Photos are asked for through a resizing service, so by what the address contains.
      if (url.includes('image.example/'))
        return route.fulfill({ contentType: 'image/png', body: PIXEL });
      if (url.startsWith('https://media.example/'))
        return route.fulfill({ contentType: 'video/mp4', body: CLIP });
      return route.abort();
    }
  );
  await context.route('**/api/**', (route) => route.fulfill({ status: 503, json: {} }));
  await context.route('**/api/reads/moderation/report', (route) => {
    d.reviews.push(route.request().postDataJSON());
    const status = d.reviewAnswer;
    return route.fulfill({ status, json: { ok: status === 200 } });
  });
  await context.route('**/qa-blank', (route) =>
    route.fulfill({ contentType: 'text/html', body: 'blank' })
  );
  await context.routeWebSocket(/.*/, (ws) =>
    ws.onMessage((raw) => {
      const [type, body, ...filters] = JSON.parse(String(raw));
      if (type === 'REQ') {
        d.asked.push(JSON.stringify(filters));
        for (const e of d.events)
          if (filters.some((f) => matches(f, e))) ws.send(JSON.stringify(['EVENT', body, e]));
        ws.send(JSON.stringify(['EOSE', body]));
      }
      if (type !== 'EVENT') return;
      d.offered.push(body);
      const no = d.refused.has(body.kind);
      ws.send(JSON.stringify(['OK', body.id, !no, no ? 'blocked: not here' : '']));
      if (!no && !d.events.some((e) => e.id === body.id)) d.events.push(body);
    })
  );
  d.page = await context.newPage();
  return d;
}

async function openAs(d, who, path) {
  d.who = who;
  await goTo(d.page, `${BASE}/qa-blank`);
  await d.page.evaluate((pubkey) => {
    localStorage.setItem('qa_account', pubkey);
    localStorage.setItem('nostrcooking_loggedInPublicKey', pubkey);
    localStorage.setItem('nostrcooking_authMethod', 'nip07');
  }, who.pubkey);
  await goTo(d.page, `${BASE}${path}`);
}

const note = (e) => `/${nip19.noteEncode(e.id)}`;
const sent = (d, kind) => new Set(d.offered.filter((e) => e.kind === kind).map((e) => e.id));
const words = (page, text) => page.getByText(text, { exact: false }).first();
const shows = (page, text) =>
  words(page, text)
    .waitFor()
    .then(
      () => true,
      () => false
    );
const shot = async (d, name) => {
  if (!process.env.SHOTS) return;
  await d.page.waitForTimeout(400);
  await d.page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
};

/** The last menu on the page belongs to the post it was opened for. */
async function openMenu(page, within = page) {
  const button = within.getByRole('button', { name: 'More options' }).last();
  await button.waitFor();
  // It's on the page before the app is running, so one press may do nothing.
  for (let i = 0; i < 20; i++) {
    await button.click();
    if (await words(page, 'Copy Note URI').isVisible()) return;
    await page.waitForTimeout(300);
  }
  throw new Error('the menu never opened');
}
const focused = (page) => page.locator('.focused-note');
const dialog = (page) => page.getByRole('dialog');
const press = (page, name) => dialog(page).getByRole('button', { name, exact: true }).click();
const menuItem = (page, name) => page.getByRole('button', { name, exact: true });

/**
 * A private report on one post, then a report on the next from the same page. The dialog for the
 * second must be public again, in what it says and in what it does.
 */
async function twoInARow(d, name, [first, second], openReport, reason = 'Illegal content') {
  const { page } = d;
  await openReport(first);
  await dialog(page).getByLabel(reason).check();
  check(
    `${name}: the first is private`,
    /This report is private/.test(await dialog(page).innerText())
  );
  await press(page, 'Report');
  check('…sent', await shows(page, 'Report sent to Zap Cooking.'));
  await dialog(page).waitFor({ state: 'hidden' });
  check('…only to us', d.reviews.length === 1 && !sent(d, 1984).size);

  await openReport(second);
  const said = await dialog(page).innerText();
  check('the next starts at Spam', await dialog(page).getByLabel('Spam').isChecked());
  check('…says it is public', /it's also public/.test(said) && !/private/.test(said), said);
  check('…and offers the mute', /Also mute this person/.test(said));
  await shot(d, `${name}-second-post`);
  await press(page, 'Report');
  await dialog(page).waitFor({ state: 'hidden' });
  const reports = d.offered.filter((e) => e.kind === 1984);
  check(
    '…and goes out for that post alone',
    reports.length > 0 &&
      reports.every((e) =>
        e.tags.some((t) => t[0] === 'e' && t[1] === second.id && t[2] === 'spam')
      )
  );
  check(
    '…and to us, as spam',
    d.reviews.length === 2 && d.reviews[1].reason === 'spam' && d.reviews[1].eventId === second.id,
    JSON.stringify(d.reviews.map((r) => r.reason))
  );
}

const steps = {
  async delete() {
    const d = await device();
    const { page } = d;
    await openAs(d, alice, note(mine));
    await shows(page, 'My sourdough');
    await openMenu(page, focused(page));
    check('your own post has Delete, not Report', await menuItem(page, 'Delete').isVisible());
    check('…and no Report', !(await menuItem(page, 'Report').isVisible()));
    await shot(d, 'delete-1-menu');
    await menuItem(page, 'Delete').click();
    check('it asks first, and says copies may stay', await shows(page, 'may keep a copy'));
    await shot(d, 'delete-2-ask');

    d.refused.add(5);
    await press(page, 'Delete');
    check('no relay took it: it says so', await shows(page, "couldn't confirm"));
    check('…and the post is still there', await words(page, 'My sourdough').isVisible());
    await shot(d, 'delete-3-unconfirmed');

    d.refused.clear();
    await press(page, 'Try again');
    check('then it is gone', await shows(page, 'This post was deleted.'));
    check('trying again sent the same request', sent(d, 5).size === 1, `${sent(d, 5).size} sent`);
    const request = d.offered.find((e) => e.kind === 5);
    check(
      'the request names only this post, by its author',
      request?.pubkey === alice.pubkey &&
        JSON.stringify(request.tags) ===
          JSON.stringify([
            ['e', mine.id],
            ['k', '1']
          ])
    );
    await shot(d, 'delete-4-deleted');

    await goTo(page, `${BASE}${note(mine)}`);
    check('after a reload it stays gone', await shows(page, 'This post was deleted.'));
    await goTo(page, `${BASE}/user/${nip19.npubEncode(alice.pubkey)}/posts`);
    check('your profile has your other post', await shows(page, 'Second loaf'));
    check('…and not this one', !(await words(page, 'My sourdough').isVisible()));
    await shot(d, 'delete-5-profile');
    await goTo(page, `${BASE}${note(quote)}`);
    await shows(page, 'Look at this loaf');
    await shot(d, 'delete-6-quote');
    check('a post quoting it says it was deleted', await shows(page, 'deleted note'));
    check('…without its words', !(await words(page, 'My sourdough').isVisible()));
    await d.context.close();
  },

  async reply() {
    const d = await device();
    const { page } = d;
    await openAs(d, alice, note(theirs));
    await shows(page, 'question about these knives');
    await openMenu(page, page.locator('.thread-row'));
    await menuItem(page, 'Delete').click();
    await press(page, 'Delete');
    await shows(page, 'Post deleted.');
    check(
      'a reply goes from the thread',
      !(await words(page, 'question about these knives').isVisible())
    );
    check('…and the post above it stays', await words(page, 'miracle knives').isVisible());
    await d.context.close();
  },

  async report() {
    const d = await device();
    const { page } = d;
    await openAs(d, alice, note(theirs));
    await shows(page, 'miracle knives');
    await openMenu(page, focused(page));
    check("someone else's post has no Delete", !(await menuItem(page, 'Delete').isVisible()));
    await shot(d, 'report-1-menu');
    await menuItem(page, 'Report').click();
    check(
      'it says it goes to Zap Cooking and is public',
      (await shows(page, 'This report goes to Zap Cooking')) &&
        /it's also public/.test(await dialog(page).innerText())
    );
    check('…in plain words', !/NIP|kind \d/i.test(await dialog(page).innerText()));
    const mute = dialog(page).getByLabel('Also mute this person');
    check('muting is off to start with', !(await mute.isChecked()));
    await shot(d, 'report-2-ask');
    await mute.check();
    await press(page, 'Cancel');
    await dialog(page).waitFor({ state: 'hidden' });
    await openMenu(page, focused(page));
    await menuItem(page, 'Report').click();
    check('cancelled and opened again, muting is off again', !(await mute.isChecked()));
    check('…and nothing was sent', !d.reviews.length && !sent(d, 1984).size);
    await mute.check();

    d.refused.add(1984);
    await press(page, 'Report');
    check(
      'no relay took the public one: it says so',
      await shows(page, "Zap Cooking has your report, but we couldn't confirm")
    );
    await shot(d, 'report-3-public-unconfirmed');

    d.refused.clear();
    d.refused.add(10000);
    await press(page, 'Try again');
    check('sent, but the mute was not: it says so', await shows(page, "mute wasn't saved"));
    await shot(d, 'report-4-mute-failed');
    check('one public report, sent again', sent(d, 1984).size === 1, `${sent(d, 1984).size} sent`);
    check('…and one for us', d.reviews.length === 1, `${d.reviews.length} filed`);
    const report = d.offered.find((e) => e.kind === 1984);
    check(
      'both name the post and its author',
      report?.pubkey === alice.pubkey &&
        report.tags.some((t) => t[0] === 'e' && t[1] === theirs.id && t[2] === 'spam') &&
        report.tags.some((t) => t[0] === 'p' && t[1] === bob.pubkey) &&
        d.reviews[0].eventId === theirs.id &&
        d.reviews[0].pubkey === bob.pubkey &&
        d.reviews[0].reason === 'spam'
    );
    await d.context.close();
  },

  async reportLimit() {
    const d = await device();
    const { page } = d;
    d.reviewAnswer = 429;
    await openAs(d, alice, note(theirs));
    await shows(page, 'miracle knives');
    await openMenu(page, focused(page));
    await menuItem(page, 'Report').click();
    await press(page, 'Report');
    check('over the limit: it says so', await shows(page, 'too many reports came from your'));
    await shot(d, 'report-5-limit');
    d.reviewAnswer = 200;
    await press(page, 'Try again');
    check('then it is sent', await shows(page, 'Report sent.'));
    const publicSends = d.offered.filter((e) => e.kind === 1984);
    check('…and only ours was sent again', new Set(publicSends.map((e) => e.id)).size === 1);
    await d.context.close();
  },

  async illegal() {
    const d = await device();
    const { page } = d;
    await openAs(d, alice, note(theirs));
    await shows(page, 'miracle knives');
    await openMenu(page, focused(page));
    await menuItem(page, 'Report').click();
    await dialog(page).getByLabel('Also mute this person').check();
    await dialog(page).getByLabel('Illegal content').check();
    const said = await dialog(page).innerText();
    check('it now says the report is private', /This report is private/.test(said), said);
    check('…and no longer that it is public', !/public/i.test(said));
    check('…and offers no mute', !/Also mute/.test(said));
    await dialog(page).getByPlaceholder('Add details').fill('Please look at this');
    await shot(d, 'illegal-1-ask');

    d.reviewAnswer = 503;
    await press(page, 'Report');
    check('not saved: it says so', await shows(page, "Your report wasn't sent."));
    check('…and the post is still there', await words(page, 'miracle knives').isVisible());
    await shot(d, 'illegal-2-not-sent');

    d.reviewAnswer = 200;
    await press(page, 'Try again');
    check('saved: the post is hidden', await shows(page, 'You reported this post.'));
    check('…without its words', !(await words(page, 'miracle knives').isVisible()));
    await shot(d, 'illegal-3-hidden');
    check(
      'we got the post, its author, the reason and the note, and nothing else',
      JSON.stringify(d.reviews.at(-1)) ===
        JSON.stringify({
          eventId: theirs.id,
          pubkey: bob.pubkey,
          reason: 'illegal',
          details: 'Please look at this'
        }),
      JSON.stringify(d.reviews.at(-1))
    );
    await goTo(page, `${BASE}${note(theirs)}`);
    check('after a reload it stays hidden', await shows(page, 'You reported this post.'));
    check('no report or mute was ever published', !sent(d, 1984).size && !sent(d, 10000).size);
    await d.context.close();
  },

  async childSafety() {
    const d = await device();
    const { page } = d;
    const said = () => dialog(page).innerText();
    const ADVICE = /Please don't share or save it\.[^]*contact your local emergency services\./;
    await openAs(d, alice, note(theirs));
    await shows(page, 'miracle knives');
    await openMenu(page, focused(page));
    await menuItem(page, 'Report').click();
    check('"Child safety" is the first reason', /^[^]*?Child safety[^]*Spam/.test(await said()));
    await dialog(page).getByLabel('Also mute this person').check();
    await dialog(page).getByLabel('Child safety').check();
    check(
      'it is private, and offers no mute',
      /This report is private/.test(await said()) && !/public|Also mute/.test(await said())
    );
    check('…and says what to do', ADVICE.test(await said()), await said());
    await shot(d, 'child-1-post');
    const fits = await dialog(page).evaluate((e) => e.scrollWidth <= e.clientWidth);
    check('it fits a phone', fits);
    d.reviewAnswer = 503;
    await press(page, 'Report');
    check('not saved: it says so', await shows(page, "Your report wasn't sent."));
    check('…with the reason kept', await dialog(page).getByLabel('Child safety').isChecked());
    await shot(d, 'child-2-post-not-sent');
    d.reviewAnswer = 200;
    await press(page, 'Try again');
    check('saved: the post is hidden', await shows(page, 'You reported this post.'));
    check(
      'we got the same report both times',
      d.reviews.length === 2 &&
        d.reviews.every((r) => r.reason === 'child_safety' && r.eventId === theirs.id),
      JSON.stringify(d.reviews)
    );
    check('no report or mute was published', !sent(d, 1984).size && !sent(d, 10000).size);
    await d.context.close();
  },

  async childSafetyTwice() {
    const d = await device();
    const { page } = d;
    await openAs(d, alice, '/feed?tab=fresh');
    await shows(page, 'Fresh post number');
    const openReport = async (post) => {
      const card = page.locator('article').filter({ hasText: post.content.slice(0, 19) });
      await openMenu(page, card.first());
      await menuItem(page, 'Report').click();
    };
    await twoInARow(d, 'child-fresh', fresh, openReport, 'Child safety');
    await d.context.close();
  },

  async childSafetyArticle() {
    const d = await device();
    const { page } = d;
    const naddr = nip19.naddrEncode({ kind: 30023, pubkey: alice.pubkey, identifier: 'qa-cake' });
    await openAs(d, bob, `/recipe/${naddr}`);
    await shows(page, 'Plum Cake');
    const more = page.getByRole('button', { name: 'Recipe options' });
    const item = page.getByRole('button', { name: /^Report (Recipe|Article)$/ });
    // As in openMenu: a press before the app is running does nothing.
    for (let i = 0; i < 20 && !(await item.isVisible()); i++) {
      await more.click();
      await page.waitForTimeout(300);
    }
    await item.click();
    const reasons = await dialog(page).locator('fieldset label').allInnerTexts();
    check(
      'both urgent reasons are first',
      reasons[0].trim() === 'Child safety' && reasons[1].trim() === 'Illegal content',
      reasons.join('|')
    );
    await dialog(page).getByLabel('Child safety').check();
    const said = await dialog(page).innerText();
    check(
      'it is private, and says what to do',
      /only to Zap Cooking/.test(said) &&
        /Please don't share or save it\./.test(said) &&
        /emergency services/.test(said),
      said
    );
    await shot(d, 'child-3-article');
    d.reviewAnswer = 503;
    await press(page, 'Submit report');
    check('not saved: it says so', await shows(page, "Couldn't send the report"));
    check('…with the reason kept', await dialog(page).getByLabel('Child safety').isChecked());
    d.reviewAnswer = 200;
    await press(page, 'Submit report');
    check('then it is saved', await shows(page, 'we received your report'));
    check(
      'we got its ID both times, and never its address',
      d.reviews.length === 2 &&
        d.reviews.every(
          (r) => r.reason === 'child_safety' && r.eventId === recipe.id && r.naddr === ''
        ),
      JSON.stringify(d.reviews)
    );
    check('nothing was published', !d.offered.length, d.offered.map((e) => e.kind).join());
    await d.context.close();
  },

  async fresh() {
    const d = await device();
    const { page } = d;
    await openAs(d, alice, '/feed?tab=fresh');
    await shows(page, 'Fresh post number');
    await twoInARow(d, 'fresh', fresh, async (post) => {
      const card = page
        .locator('article')
        .filter({ hasText: post.content.slice(0, 19) })
        .first();
      await openMenu(page, card);
      await menuItem(page, 'Report').click();
    });
    check('the first is gone from the feed', !(await words(page, 'post number 1').isVisible()));
    await d.context.close();
  },

  async bites() {
    const d = await device();
    const { page } = d;
    await openAs(d, alice, '/bites');
    await shows(page, 'Clip number');
    // Reported clips leave, so the next one comes up by itself.
    const y = async (n) => (await words(page, `Clip number ${n}`).boundingBox()).y;
    // openMenu uses the last menu on the page, so report the lower clip first.
    const up = (await y(1)) > (await y(2)) ? bites : [...bites].reverse();
    await twoInARow(d, 'bites', up, async (post) => {
      await shows(page, post.content);
      await openMenu(page);
      await menuItem(page, 'Report').click();
    });
    await d.context.close();
  },

  async plated() {
    const d = await device();
    const { page } = d;
    const naddr = nip19.naddrEncode({
      kind: 30023,
      pubkey: alice.pubkey,
      identifier: 'qa-cake'
    });
    await openAs(d, alice, `/recipe/${naddr}`);
    const photos = page.getByRole('button', { name: 'Report this photo' });
    await photos.first().waitFor();
    check('two plates', (await photos.count()) === 2);
    // The row's order isn't fixed: ask it which plate is first.
    const src = await page.locator('.plated-thumb img').first().getAttribute('src');
    const order = src.includes('0.png') ? plates : [...plates].reverse();
    await twoInARow(d, 'plated', order, () => photos.first().click());
    await d.context.close();
  },

  async reviewPage() {
    const d = await device();
    const { page } = d;
    const at = new Date(now * 1000).toISOString();
    const item = (reason, n, text) => ({
      id: `${reason === 'spam' ? 'other' : 'urgent'}:${String(n).repeat(64)}`,
      urgent: reason !== 'spam',
      eventId: String(n).repeat(64),
      pubkey: bob.pubkey,
      naddr: '',
      count: 1,
      reasons: { [reason]: 1 },
      apps: { android: 1 },
      first: at,
      last: at,
      notes: [{ at, reason, text }],
      moreNotes: 0,
      open: true
    });
    const illegal = item('illegal', 2, 'Please look');
    const spam = item('spam', 1, 'Knives again');
    let failing = false;
    const posted = [];
    await d.context.route('**/api/admin/reads-moderation', (route) => {
      if (route.request().method() === 'POST') {
        posted.push(route.request().postDataJSON());
        return route.fulfill({ json: { success: true, handled: { by: admin.pubkey, at } } });
      }
      const queue = { open: [illegal, spam], handled: [], openTotal: 2, handledTotal: 0, hits: [] };
      return route.fulfill({
        json: {
          lists: { blockedPubkeys: [], blockedEventIds: [], blockedNaddrs: [], denylist: [] },
          queue: failing ? null : { ...queue, incomplete: false }
        }
      });
    });
    const asked = [];
    page.on('request', (r) => asked.push(r.url()));
    // Straight from its link, as in the admin messages.
    await openAs(d, admin, '/admin/reads-moderation');
    const section = (title) =>
      page.locator('section').filter({ has: page.getByRole('heading', { name: title }) });
    const open = section('Open reports').locator('li');
    await open.first().waitFor();
    check('illegal content is first', /Illegal content/.test(await open.first().innerText()));
    check('it says which app', await shows(open.first(), 'Sent from: Android app'));
    check('its note is closed at first', !(await words(page, 'Please look').isVisible()));
    await open.first().locator('summary').click();
    check('…and opens on a click', await words(page, 'Please look').isVisible());
    check(
      'the reported posts are never asked for',
      !d.asked.some((f) => /1{64}|2{64}/.test(f)) && !asked.some((u) => /1{64}|2{64}/.test(u))
    );
    await shot(d, 'review-1-page');
    await open.first().getByRole('button', { name: 'Mark handled' }).click();
    const handled = section('Handled reports').locator('li');
    await handled.waitFor();
    check('handled: it says by whom', /by the main admin/.test(await handled.innerText()));
    check(
      '…for the reports that were shown',
      posted[0].id === illegal.id && posted[0].upTo === at && posted[0].seen === 1
    );
    await handled.getByRole('button', { name: 'Reopen' }).click();
    check(
      'reopened: it is first again',
      await handled.waitFor({ state: 'detached' }).then(
        async () => /Illegal content/.test(await open.first().innerText()),
        () => false
      )
    );
    failing = true;
    await openAs(d, admin, '/admin/reads-moderation');
    check(
      "reports that can't be read are said, not shown as none",
      await shows(page, "The reports couldn't be loaded")
    );
    await d.context.close();
  },

  async notifications() {
    const d = await device();
    const { page } = d;
    const bad = make(bob, 1, 'Some awful reply', [
      ['e', other.id, '', 'root'],
      ['p', alice.pubkey]
    ]);
    const fine = make(cat, 1, 'What a lovely loaf', [
      ['e', other.id, '', 'root'],
      ['p', alice.pubkey]
    ]);
    const link = nip19.neventEncode({ id: bad.id });
    const quoting = make(alice, 1, `My answer to nostr:${link}`, [['q', bad.id]]);
    const liked = make(cat, 7, '+', [
      ['e', quoting.id],
      ['p', alice.pubkey]
    ]);
    d.events.push(bad, fine, quoting, liked);
    await openAs(d, alice, '/notifications');
    check('both replies are listed', await shows(page, 'Some awful reply'));
    check('…and a post that quotes one', await shows(page, 'My answer to "Some awful reply"'));
    // Reported in a second tab, so the notifications page stays open the whole time.
    await page.evaluate(() => (window.qaSamePage = true));
    const tab = await d.context.newPage();
    await goTo(tab, `${BASE}${note(bad)}`);
    await shows(tab, 'Some awful reply');
    await openMenu(tab, focused(tab));
    await menuItem(tab, 'Report').click();
    await dialog(tab).getByLabel('Illegal content').check();
    await press(tab, 'Report');
    await shows(tab, 'You reported this post.');
    check(
      'reported while the page is open: the quote changes',
      await shows(page, 'My answer to a post')
    );
    check(
      '…its words are gone',
      (await page.getByText('answer to "Some awful reply"').count()) === 0
    );
    check(
      '…and the page was never reloaded',
      await page.evaluate(() => window.qaSamePage === true)
    );
    await shot(d, 'notifications-still-open');
    await tab.close();
    await goTo(page, `${BASE}/notifications`);
    check('after a reload: the other reply is there', await shows(page, 'What a lovely loaf'));
    check('…and the quote has no words from the other', await shows(page, 'My answer to a post'));
    check('…and that one is not', !(await words(page, 'Some awful reply').isVisible()));
    await d.context.close();
  },

  async otherAccount() {
    const d = await device();
    const { page } = d;
    await openAs(d, alice, note(other));
    await shows(page, 'Second loaf');
    await openMenu(page, focused(page));
    await menuItem(page, 'Delete').click();
    // The extension now holds somebody else.
    d.signAs = bob;
    await press(page, 'Delete');
    check('another account signed: nothing is deleted', await shows(page, "wasn't deleted"));
    check('…and nothing was sent', sent(d, 5).size === 0);
    await d.context.close();
  }
};

for (const [name, run] of Object.entries(steps)) {
  if (process.env.ONLY && process.env.ONLY !== name) continue;
  console.log(`\n${name}`);
  await run().catch((error) => check(name, false, error.message));
}
await browser.close();
console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
