// Browser check for Bites: the feed, the link to one clip, and posting one.
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/bites/demo.mjs
//   # Safari's engine: BROWSER=webkit   phone size: PHONE=1   some steps: ONLY=feed
//   # recordings: VIDEO_DIR=dir   nicer clips: QA_CLIPS=dir with 0.mp4 to 5.mp4, mine.mov and,
//   # for the layout, tall.mp4, c23.mp4, c34.mp4, square.mp4 and wide.mp4
//
// What it can't see: iPhone Safari once painted the playing video over the controls while every
// check here passed. Look at a playing clip in the iOS Simulator after changing the layers.
//
// Needs `nak` (local relays) and, for H.264, Google Chrome. Nothing reaches a public relay or
// server: see ../lib/localRelays.mjs and ./lib.mjs. Accounts are made for the run.
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { recipeEvent, startRelayNet } from '../lib/localRelays.mjs';
import { startWeb } from './lib.mjs';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const ENGINE = process.env.BROWSER || 'chromium';
const PHONE = !!process.env.PHONE;
const here = (path) => new URL(path, import.meta.url);

const clips = {};
const own = process.env.QA_CLIPS;
for (let i = 0; i < 6; i++)
  clips[`/${i}.mp4`] = readFileSync(
    own ? join(own, `${i}.mp4`) : here('../../../src/lib/video/fixtures/plain.mp4')
  );
const SHAPES = ['tall', 'c23', 'c34', 'square', 'wide'];
for (const shape of SHAPES)
  clips[`/${shape}.mp4`] =
    own && existsSync(join(own, `${shape}.mp4`))
      ? readFileSync(join(own, `${shape}.mp4`))
      : clips['/0.mp4'];
const mine = readFileSync(
  own ? join(own, 'mine.mov') : here('../../../src/lib/video/fixtures/gps-track.mov')
);

const READ = ['nos.lol', 'relay.nostr.net', 'relay.primal.net', 'nostr.wine', 'relay.divine.video'];
const urls = READ.map((host) => `wss://${host}`);
const PUBLISH = urls.slice(0, 3);
const now = Math.floor(Date.now() / 1000);

const account = (name) => {
  const secret = generateSecretKey();
  return { name, secret, pubkey: getPublicKey(secret) };
};
const ana = account('Ana Cooks');
const ben = account('Ben Bakes');
const me = account('Test Cook');
const people = [ana, ben, me].map((who) =>
  finalizeEvent(
    { kind: 0, created_at: now - 9e6, tags: [], content: JSON.stringify({ name: who.name }) },
    who.secret
  )
);
const recipe = recipeEvent(finalizeEvent, ana.secret, { d: 'plum-cake', title: 'Plum Cake' });
const myRecipe = recipeEvent(finalizeEvent, me.secret, { d: 'qa-bread', title: 'Weeknight Bread' });
const recipeAddress = `30023:${ana.pubkey}:plum-cake`;

let count = 0;
function clip(video, minutesAgo, { title, caption = '', by = ana, kind = 34236, tags = [] } = {}) {
  return finalizeEvent(
    {
      kind,
      created_at: now - minutesAgo * 60,
      content: caption,
      tags: [
        ...(kind === 34236 ? [['d', `clip-${count++}`]] : []),
        ...(title ? [['title', title]] : []),
        ['imeta', `url https://media.example${video}`, 'm video/mp4', 'dim 540x960'],
        ['t', 'foodstr'],
        ...tags
      ]
    },
    by.secret
  );
}

const browser = await playwright[ENGINE].launch({
  channel: ENGINE === 'chromium' ? 'chrome' : undefined
});

/** A browser with its own relays and web. */
async function device({ as, events = [], behaviors = {}, options = {}, name } = {}) {
  const net = await startRelayNet({ behaviors });
  const web = await startWeb({ ...clips });
  for (const u of urls) await net.local(u);
  for (const e of [...people, recipe, myRecipe]) await net.seedEverywhere(e);
  for (const e of events) await net.seed(e, urls.slice(0, 2));
  const viewport = PHONE ? { width: 390, height: 760 } : { width: 1280, height: 860 };
  const dir = process.env.VIDEO_DIR;
  if (dir) mkdirSync(dir, { recursive: true });
  const context = await browser.newContext({
    serviceWorkers: 'block',
    ignoreHTTPSErrors: true,
    proxy: { server: web.proxy, bypass: `127.0.0.1,localhost,${new URL(BASE).hostname}` },
    viewport,
    hasTouch: PHONE,
    isMobile: PHONE,
    recordVideo: dir && name ? { dir, size: viewport } : undefined,
    ...options
  });
  context.setDefaultTimeout(20000);
  await net.route(context);
  // The pretend web takes uploads; nothing else may be written anywhere.
  await context.route('https://nostr.build/**', (route) => route.continue());
  await context.route('**/api/**', (route) =>
    new URL(route.request().url()).origin === new URL(BASE).origin
      ? route.fulfill({ status: 503, json: {} })
      : route.fallback()
  );
  const d = { net, web, context, published: [], signed: [] };
  net.onFrame(({ dir: way, url, msg }) => {
    if (way === 'sent' && msg?.[0] === 'EVENT' && msg[1].kind === 34236)
      d.published.push({ url, event: msg[1] });
  });
  if (as) {
    await context.exposeFunction('__sign', (event) => {
      d.signed.push(event.kind);
      return finalizeEvent(event, as.secret);
    });
    await context.addInitScript((pubkey) => {
      localStorage.setItem('nostrcooking_loggedInPublicKey', pubkey);
      localStorage.setItem('nostrcooking_authMethod', 'nip07');
      window.nostr = {
        getPublicKey: async () => pubkey,
        signEvent: async ({ kind, created_at, tags, content }) =>
          window.__sign({ kind, created_at, tags, content })
      };
    }, as.pubkey);
  }
  d.page = await context.newPage();
  if (process.env.DEBUG) {
    d.page.on('pageerror', (e) => console.log('      page error:', e.message));
    d.page.on(
      'console',
      (m) => m.type() === 'error' && console.log('     ', m.text().slice(0, 300))
    );
  }
  d.close = async () => {
    if (process.env.DEBUG) {
      console.log('     ', JSON.stringify(await look(d.page).catch(String)));
      await shot(d.page, `last-${d.page.url().split('/').pop().slice(0, 5)}`);
    }
    const video = d.page.video();
    await context.close();
    if (video && name) {
      await video.saveAs(join(dir, `${name}-${PHONE ? 'phone' : 'desktop'}-${ENGINE}.webm`));
      await video.delete();
    }
    net.close();
    web.close();
  };
  return d;
}

// ── Reading the page ─────────────────────────────────────────────

const pause = (ms) => new Promise((go) => setTimeout(go, ms));
async function until(done, what, ms = 25000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await done()) return;
    await pause(100);
  }
  throw new Error(`never happened: ${what}`);
}
const must = (ok, what) => {
  if (!ok) throw new Error(what);
};
/** The slide in view, and every video on the page. */
const look = (page) =>
  page.evaluate(() => {
    const feed = document.querySelector('[data-testid=bites-feed]');
    if (!feed?.clientHeight) return null;
    const at = feed.scrollTop / feed.clientHeight;
    const slide = feed.children[Math.round(at)];
    return {
      at,
      text: slide?.innerText ?? '',
      src: slide?.querySelector('video')?.src ?? '',
      videos: [...feed.querySelectorAll('video')].map((v) => ({
        src: v.src,
        playing: !v.paused && v.currentTime > 0,
        muted: v.muted,
        here: slide.contains(v)
      }))
    };
  });
const playing = (page, path) =>
  until(async () => {
    const now = await look(page);
    return now?.src.endsWith(path) && now.videos.some((v) => v.here && v.playing);
  }, `${path} playing`);
/** Note every clip that is in view on any frame from now on. */
const watchView = (page) =>
  page.evaluate(() => {
    window.__seen = new Set();
    const feed = document.querySelector('[data-testid=bites-feed]');
    const tick = () => {
      const slide = feed.children[Math.round(feed.scrollTop / feed.clientHeight)];
      window.__seen.add(slide?.querySelector('video')?.src ?? '');
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
const viewed = (page) => page.evaluate(() => [...window.__seen]);
const showing = (page, text) =>
  until(async () => (await look(page))?.text.includes(text), `"${text}" in view`);
async function next(page) {
  const { at } = await look(page);
  await page.keyboard.press('ArrowDown');
  await until(
    async () => Math.abs((await look(page)).at - Math.round(at) - 1) < 0.02,
    'next slide'
  );
}
const shot = async (page, name) => {
  if (!process.env.VIDEO_DIR) return;
  const file = `${name}-${PHONE ? 'phone' : 'desktop'}-${ENGINE}.png`;
  await page.screenshot({ path: join(process.env.VIDEO_DIR, file) });
};
async function chooseVideo(page, buffer, name = 'IMG_0420.MOV') {
  await page
    .locator('input[type=file][aria-label=Video]')
    .setInputFiles({ name, mimeType: 'video/quicktime', buffer });
  await page.getByRole('button', { name: 'Change video' }).waitFor();
}
const dialog = (page) => page.getByRole('dialog').filter({ hasText: /Bite/ });
/** The button is on the page before the app is running, so one press may do nothing. */
async function openComposer(page, button = 'Post a Bite') {
  await until(async () => {
    if (await dialog(page).isVisible()) return true;
    await page
      .getByRole('button', { name: button })
      .first()
      .click({ timeout: 2000 })
      .catch(() => {});
    return dialog(page)
      .waitFor({ timeout: 2000 })
      .then(
        () => true,
        () => false
      );
  }, 'the Bite composer');
}
const newest = (d) => d.published.at(-1)?.event;
/** What a relay holds at this event's address. */
async function held(d, url, event) {
  const ws = new WebSocket(await d.net.local(url));
  const found = [];
  await new Promise((go, no) => {
    ws.onerror = no;
    ws.onopen = () =>
      ws.send(JSON.stringify(['REQ', 'q', { kinds: [34236], authors: [event.pubkey] }]));
    ws.onmessage = ({ data }) => {
      const msg = JSON.parse(data);
      if (msg[0] === 'EVENT') found.push(msg[2]);
      if (msg[0] === 'EOSE') go();
    };
  });
  ws.close();
  return found;
}
async function onePost(d) {
  const event = newest(d);
  for (const url of PUBLISH) {
    const posts = await held(d, url, event);
    must(posts.length === 1, `${posts.length} posts on ${url}`);
  }
  must(
    new Set(d.published.map((p) => p.event.tags.find((t) => t[0] === 'd')[1])).size === 1,
    'more than one d'
  );
}

// ── Steps ────────────────────────────────────────────────────────

const feedClips = [
  clip('/0.mp4', 10, {
    title: 'Plum cake in a minute',
    caption:
      'Halve the plums and press them in cut side up.\nBake until the edges pull away.\nRest it for ten minutes.\nThen eat it warm.',
    tags: [['a', recipeAddress, 'wss://nos.lol']]
  }),
  clip('/gone.mp4', 20, { title: 'Missing video' }),
  clip('/never.mp4', 30, { title: 'Stuck video' }),
  clip('/1.mp4', 40, { caption: 'Only a caption here', by: ben }),
  clip('/2.mp4', 50, { by: ben }),
  clip('/3.mp4', 60, { title: 'From another app', kind: 22, by: ben }),
  ...Array.from({ length: 8 }, (_, i) =>
    clip(`/${4 + (i % 2)}.mp4?${i}`, 70 + i, { title: `Older clip ${i + 1}` })
  )
];
feedClips.push(clip('/5.mp4', 5, { title: 'Not cooking', tags: [['t', 'comedy']] }));

const steps = {
  async 'feed: signed out, from the menu, one clip at a time'() {
    const d = await device({ events: feedClips, name: 'feed' });
    const { page } = d;
    try {
      await page.goto(`${BASE}/about`);
      if (PHONE) {
        const bites = page.getByRole('link', { name: 'Bites', exact: true }).last();
        await until(async () => {
          await page.getByRole('button', { name: 'Open navigation menu' }).click();
          return bites.waitFor({ timeout: 1500 }).then(
            () => true,
            () => false
          );
        }, 'the menu opening');
        await bites.click();
      } else {
        const bites = page.getByRole('link', { name: 'Bites', exact: true }).first();
        await until(async () => {
          if (!/\/bites$/.test(page.url())) await bites.click({ timeout: 3000 }).catch(() => {});
          await pause(1000);
          return /\/bites$/.test(page.url());
        }, '/bites opening');
      }
      await page.waitForURL('**/bites', { waitUntil: 'commit' });
      await playing(page, '/0.mp4');
      const first = await look(page);
      must(
        first.videos.every((v) => v.muted),
        'sound is on'
      );
      must(first.text.includes('Ana Cooks') || (await showing(page, 'Ana Cooks'), true), 'no name');
      await page.getByTestId('view-recipe').waitFor();
      await shot(page, 'feed');
      await page.getByRole('button', { name: 'more', exact: true }).click();
      await page.getByText('Then eat it warm.').waitFor();
      await page.getByRole('button', { name: 'less', exact: true }).click();

      // The page's actions menu is all on screen.
      const slide = page.getByTestId('bite').first();
      await slide.locator('.menu button').first().click();
      const report = page.getByText('Report', { exact: true }).first();
      await report.waitFor();
      await shot(page, 'menu');
      must(
        await report.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        }),
        'Report is covered or cut off'
      );
      await slide.locator('.menu button').first().click();
      await report.waitFor({ state: 'detached' });
      // So does a tap on the video, which keeps playing.
      await slide.locator('.menu button').first().click();
      await report.waitFor();
      await slide.locator('.feed-play').click({ position: { x: 40, y: 120 } });
      await report.waitFor({ state: 'detached' });
      must(
        (await look(page)).videos.find((v) => v.here).playing,
        'putting the menu away paused it'
      );
      await playing(page, '/0.mp4');

      // A video that's missing, then one that never answers.
      await next(page);
      await watchView(page);
      await playing(page, '/1.mp4');
      await pause(500);
      const seen = await viewed(page);
      must(
        seen.every((src) => /(never|1)\.mp4$/.test(src)),
        `the view moved: ${seen}`
      );
      const landed = await look(page);
      must(Math.abs(landed.at - Math.round(landed.at)) < 0.02, 'the page is between two clips');
      must(landed.text.includes('Only a caption here'), 'no caption');
      must(!landed.text.includes('Untitled'), 'says Untitled');
      must(landed.videos.filter((v) => v.playing).length === 1, 'two clips playing');
      must(landed.videos.length <= 2, 'more than the next clip loaded');

      await page.getByTestId('bite').nth(1).getByRole('button', { name: 'Turn sound on' }).click();
      await until(
        async () => (await look(page)).videos.some((v) => v.here && v.playing && !v.muted),
        'sound on'
      );
      await next(page);
      await playing(page, '/2.mp4');
      const bare = await look(page);
      must(bare.videos.find((v) => v.here).muted === false, 'sound went off again');
      must(!/Untitled/.test(bare.text), 'says Untitled');
      must(
        await page.getByRole('article', { name: 'Video by Ben Bakes' }).nth(1).isVisible(),
        'nothing for screen readers'
      );
      await next(page);
      await playing(page, '/3.mp4');
      for (let i = 0; i < 8; i++) {
        await next(page);
        await playing(page, `.mp4?${i}`);
      }
      await next(page);
      await showing(page, "You've seen all the Bites for now.");
      await shot(page, 'end');
      must(!(await page.getByText('Not cooking').count()), 'an off-topic clip is in');
      must(
        (await look(page)).videos.every((v) => !v.playing),
        'a clip still plays at the end'
      );
      must(d.signed.length === 0 && d.published.length === 0, 'something was signed');
    } finally {
      await d.close();
    }
  },

  async 'layout: every control is clear of the others and on top, for every shape and big text'() {
    const long = 'A long title about plums and butter and a very hot oven, '.repeat(3);
    const events = SHAPES.map((shape, i) =>
      clip(`/${shape}.mp4`, 10 + i, {
        title: i % 2 ? undefined : long,
        caption: long.repeat(3),
        tags: [['a', recipeAddress, 'wss://nos.lol']]
      })
    );
    const d = await device({ events });
    const { page } = d;
    /** What's wrong with the controls of the clip in view. */
    const problems = () =>
      page.evaluate((phone) => {
        const feed = document.querySelector('[data-testid=bites-feed]');
        const slide = feed.children[Math.round(feed.scrollTop / feed.clientHeight)];
        const page = document.querySelector('.bites-page');
        const view = phone ? page.getBoundingClientRect() : feed.getBoundingClientRect();
        const parts = {
          ...(phone && {
            menu: page.querySelector('[aria-label="Open navigation menu"]'),
            post: page.querySelector('[aria-label="Post a Bite"]')
          }),
          creator: slide.querySelector('.creator'),
          title: slide.querySelector('h2'),
          caption: slide.querySelector('.caption'),
          more: slide.querySelector('.more'),
          recipe: slide.querySelector('[data-testid=view-recipe]'),
          sound: slide.querySelector('[aria-label^="Turn sound"]'),
          share: slide.querySelector('[aria-label=Share]'),
          actions: slide.querySelector('.menu button')
        };
        const bad = [];
        const boxes = Object.entries(parts).flatMap(([name, el]) => {
          if (!el) return name === 'title' ? [] : (bad.push(`no ${name}`), []);
          return [{ name, el, r: el.getBoundingClientRect() }];
        });
        for (const { name, el, r } of boxes) {
          if (r.top < view.top || r.bottom > view.bottom + 1 || r.left < 0 || r.right > innerWidth)
            bad.push(`${name} is cut off`);
          if (name === 'title' || name === 'caption') continue;
          if (r.width < 43.9 || r.height < 43.9) bad.push(`${name} is ${r.width}x${r.height}`);
          if (!el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)))
            bad.push(`${name} is covered`);
        }
        for (const a of boxes)
          for (const b of boxes)
            if (
              a.name < b.name &&
              Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left) > 1 &&
              Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top) > 1
            )
              bad.push(`${a.name} and ${b.name} overlap`);
        const v = slide.querySelector('video');
        const frame = slide.getBoundingClientRect();
        const shape = v.videoWidth / v.videoHeight / (frame.width / frame.height);
        const hidden = 1 - Math.min(shape, 1 / shape);
        const fit = getComputedStyle(v).objectFit;
        if (fit !== (hidden <= 0.15 ? 'cover' : 'contain'))
          bad.push(`${fit} would hide ${Math.round(hidden * 100)}%`);
        return bad;
      }, PHONE);
    const controlsFine = async (what) => {
      let bad = [];
      await until(async () => !(bad = await problems()).length, what, 8000).catch(() => {
        throw new Error(`${what}: ${bad.join('; ')}`);
      });
    };
    try {
      await page.goto(`${BASE}/bites`);
      for (const [i, shape] of SHAPES.entries()) {
        if (i) await next(page);
        await playing(page, `/${shape}.mp4`);
        await controlsFine(shape);
        await shot(page, `layout-${shape}`);
      }
      const { at } = await look(page);
      for (const size of PHONE ? [{ width: 844, height: 260 }, page.viewportSize()] : []) {
        await page.setViewportSize(size);
        // Chrome can still be finishing the scroll.
        const same = async () => Math.abs((await look(page)).at - at) < 0.02;
        await until(same, 'the same clip after turning', 5000);
        await controlsFine(`turned to ${size.width} wide`);
        await shot(page, `layout-turned-${size.width}`);
      }
      await page.addStyleTag({ content: 'html { font-size: 150% !important; }' });
      await controlsFine('bigger text');
      await shot(page, 'layout-big-text');
      const header = page.locator('.header-blur');
      if (PHONE) {
        must(!(await header.isVisible()), 'the site header is showing');
        await page.getByRole('button', { name: 'Open navigation menu' }).click();
        await page.getByRole('link', { name: 'Bites', exact: true }).last().waitFor();
        await page.keyboard.press('Escape');
        await page.getByRole('link', { name: 'Recipes', exact: true }).last().click();
        await header.waitFor();
      }
    } finally {
      await d.close();
    }
  },

  async 'feed: the clip being watched stays put when a late relay adds and a broken one leaves'() {
    const late = clip('/5.mp4', 1, { title: 'Late and new' });
    const d = await device({
      events: feedClips.slice(0, 1).concat(feedClips.slice(3, 6)),
      behaviors: { 'wss://nostr.wine': { slowMs: 5000 } }
    });
    await d.net.seed(late, ['wss://nostr.wine']);
    const { page } = d;
    try {
      await page.goto(`${BASE}/bites`);
      await playing(page, '/0.mp4');
      await watchView(page);
      await until(
        () =>
          page.evaluate(() =>
            /Late and new/.test(document.querySelector('[data-testid=bites-feed]').textContent)
          ),
        'the late clip arriving'
      );
      await pause(500);
      const seen = await viewed(page);
      must(seen.length === 1 && seen[0].endsWith('/0.mp4'), `the view moved: ${seen}`);
      await playing(page, '/0.mp4');
    } finally {
      await d.close();
    }
  },

  async 'feed: a clip whose first address is gone plays from its second'() {
    const second = ['imeta', 'url https://media.example/1.mp4', 'm video/mp4', 'dim 540x960'];
    const d = await device({
      events: [
        clip('/gone.mp4', 10, { title: 'Two addresses', tags: [second] }),
        clip('/gone.mp4?2', 20, { title: 'Two more', tags: [second], by: ben })
      ]
    });
    const { page } = d;
    try {
      await page.goto(`${BASE}/bites`);
      await playing(page, '/1.mp4');
      await showing(page, 'Two addresses');
      await next(page);
      await playing(page, '/1.mp4');
      await showing(page, 'Two more');
      must((await look(page)).videos.filter((v) => v.playing).length === 1, 'two clips playing');
    } finally {
      await d.close();
    }
  },

  async 'feed: relays that never answer hold nothing back'() {
    const d = await device({
      events: feedClips.slice(0, 1),
      behaviors: {
        'wss://relay.primal.net': { slowMs: 1e9 },
        'wss://relay.divine.video': { dead: true }
      }
    });
    try {
      const began = Date.now();
      await d.page.goto(`${BASE}/bites`);
      await playing(d.page, '/0.mp4');
      console.log(`      first clip playing after ${((Date.now() - began) / 1000).toFixed(1)} s`);
    } finally {
      await d.close();
    }
  },

  async 'feed: empty, unreachable and offline each say so'() {
    let d = await device({});
    try {
      await d.page.goto(`${BASE}/bites`);
      await d.page.getByText('No Bites yet. Post the first one.').waitFor({ timeout: 40000 });
      await shot(d.page, 'empty');
    } finally {
      await d.close();
    }
    d = await device({
      events: feedClips.slice(0, 1),
      behaviors: Object.fromEntries(urls.map((u) => [u, { dead: true }]))
    });
    try {
      const { page } = d;
      await page.goto(`${BASE}/bites`);
      await page
        .getByText("We couldn't load Bites. Check your connection and try again.")
        .waitFor({ timeout: 40000 });
      must(!(await page.getByText('No Bites yet').count()), 'says empty too');
      await shot(page, 'unreachable');
      for (const u of urls) d.net.set(u, {});
      for (const u of urls.slice(0, 2)) await d.net.seed(feedClips[0], [u]);
      await page.getByRole('button', { name: 'Try again' }).click();
      await playing(page, '/0.mp4');
      await d.context.setOffline(true);
      await page.getByText("You're offline.").waitFor();
      await shot(page, 'offline');
      await pause(11000);
      must((await look(page)).text.includes('Plum cake'), 'the clip was dropped while offline');
      await d.context.setOffline(false);
      await page.getByText("You're offline.").waitFor({ state: 'detached' });
    } finally {
      await d.close();
    }
  },

  async 'feed: reduced motion waits for a tap, and hiding the tab pauses'() {
    const d = await device({ events: feedClips.slice(0, 1), options: { reducedMotion: 'reduce' } });
    const { page } = d;
    try {
      await page.goto(`${BASE}/bites`);
      const play = page.getByRole('button', { name: 'Play', exact: true });
      await play.locator('.feed-play-icon').waitFor();
      await pause(11000);
      must(
        (await look(page)).videos.every((v) => !v.playing),
        'it played by itself'
      );
      await play.click();
      await playing(page, '/0.mp4');
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { value: true, configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await until(async () => (await look(page)).videos.every((v) => !v.playing), 'the pause');
    } finally {
      await d.close();
    }
  },

  async 'link: a signed-out visitor sees the clip and opens its recipe in one tap'() {
    const d = await device({ events: feedClips, name: 'link' });
    const { page } = d;
    try {
      const { pubkey, tags } = feedClips[0];
      const naddr = nip19.naddrEncode({
        kind: 34236,
        pubkey,
        identifier: tags.find((t) => t[0] === 'd')[1],
        relays: ['wss://nos.lol']
      });
      await page.goto(`${BASE}/${naddr}`);
      const video = page.locator('.video-player-frame video');
      await video.waitFor();
      must(await video.evaluate((v) => v.controls && v.src.endsWith('/0.mp4')), 'another player');
      must((await page.getByRole('dialog').count()) === 0, 'something to dismiss first');
      const more = page.getByRole('link', { name: 'More Bites' });
      await more.waitFor();
      const view = page.getByTestId('view-recipe');
      await view.waitFor({ timeout: 30000 });
      await shot(page, 'link');
      if (process.env.VIDEO_DIR) await pause(1500);
      await view.click();
      await page.getByRole('heading', { name: 'Plum Cake', exact: true }).first().waitFor();
      await shot(page, 'recipe');
      await page.goBack();
      await more.click();
      await playing(page, '/0.mp4');
      // A kind 22 clip from another app, by its nevent.
      const other = feedClips[5];
      await page.goto(
        `${BASE}/${nip19.neventEncode({ id: other.id, kind: 22, author: other.pubkey, relays: ['wss://nos.lol'] })}`
      );
      await video.waitFor();
      must(await video.evaluate((v) => v.src.endsWith('/3.mp4')), 'another clip');
      must((await page.getByTestId('view-recipe').count()) === 0, 'a recipe from nowhere');
    } finally {
      await d.close();
    }
  },

  async 'post: choose, link a recipe, post, find it in /bites, open the recipe'() {
    const d = await device({ as: me, events: feedClips, name: 'post' });
    const { page } = d;
    try {
      await page.goto(`${BASE}/bites`);
      await playing(page, '/0.mp4');
      await openComposer(page);
      const box = dialog(page);
      await box.waitFor();
      must(
        await box.getByRole('button', { name: 'Post', exact: true }).isDisabled(),
        'can post nothing'
      );
      await shot(page, 'composer-empty');
      await chooseVideo(page, mine);
      await box
        .getByLabel('Title')
        .pressSequentially('Weeknight bread, start to finish', { delay: 25 });
      await box.getByLabel('Caption (optional)').fill('Five minutes of work. #bread');
      await box.getByRole('button', { name: 'Link a recipe (optional)' }).click();
      await page.getByRole('tab', { name: 'Published' }).click();
      await page.getByRole('option', { name: /Weeknight Bread/ }).click();
      await shot(page, 'picker');
      await page.getByRole('button', { name: 'Link recipe' }).click();
      await box.getByText('Weeknight Bread').waitFor();
      await shot(page, 'composer');
      await box.getByRole('button', { name: 'Post', exact: true }).dblclick();
      await page.getByText('Your Bite is live.').waitFor();
      await page.getByText('Saved on 3 of 3 relays.').waitFor();
      await shot(page, 'live');
      await onePost(d);

      const event = newest(d);
      const tag = (name) => event.tags.find((t) => t[0] === name);
      must(tag('a')[1] === `30023:${me.pubkey}:qa-bread`, 'wrong recipe');
      must(event.tags.filter((t) => t[0] === 't').length === 2, 'caption hashtags became tags');
      const [file, poster] = d.web.uploaded;
      must(mine.includes('+40.6892'), 'the test clip has no location to remove');
      must(!file.bytes.includes('40.6892'), 'a location was uploaded');
      must(file.bytes.length === mine.length, 'the file changed size');
      must(poster?.type === 'image/jpeg', 'no poster');
      if (process.env.VIDEO_DIR) await pause(1500);

      await page.reload();
      await playing(page, file.name);
      await showing(page, 'Weeknight bread, start to finish');
      const view = page.getByTestId('view-recipe').first();
      await view.waitFor();
      await shot(page, 'posted');
      if (process.env.VIDEO_DIR) await pause(1500);
      await view.click();
      await page.getByRole('heading', { name: 'Weeknight Bread', exact: true }).first().waitFor();
      if (process.env.VIDEO_DIR) await pause(1500);
    } finally {
      await d.close();
    }
  },

  async 'post: upload fails, then publishing fails, then the app is closed: still one post'() {
    const d = await device({ as: me, name: 'retry' });
    const { page } = d;
    try {
      await page.goto(`${BASE}/bites`);
      await openComposer(page);
      const box = dialog(page);
      const title = box.getByLabel('Title');
      const post = box.getByRole('button', { name: 'Post', exact: true });
      await chooseVideo(page, mine);
      await title.fill('Retry bread');
      d.web.uploads = 'fails';
      await post.click();
      await box.getByText("Your video didn't upload. Try again.").waitFor();
      await shot(page, 'upload-failed');
      must((await title.inputValue()) === 'Retry bread', 'the title is gone');
      must(d.published.length === 0, 'something was published');

      // Closed before the upload worked: the words are there, the video has to be chosen again.
      await page.reload();
      await openComposer(page, 'Finish your Bite');
      await box.getByText('Choose your video again.').waitFor();
      must((await title.inputValue()) === 'Retry bread', 'the title is gone after closing');
      await shot(page, 'finish');
      await chooseVideo(page, mine);

      d.web.uploads = 'works';
      for (const u of PUBLISH) d.net.set(u, { accepts: [] });
      await post.click();
      const failed = box.getByText(
        "Your video is uploaded, but your Bite wasn't published. Try again."
      );
      await failed.waitFor({ timeout: 40000 });
      await shot(page, 'publish-failed');
      const uploads = d.web.started;
      const signed = d.signed.filter((k) => k === 34236).length;

      await page.reload();
      await openComposer(page, 'Finish your Bite');
      await box.getByRole('button', { name: 'Change video' }).waitFor();
      await pause(1500);
      must(
        d.published.every((p) => p.event.id === newest(d).id),
        'another event'
      );
      for (const u of PUBLISH) d.net.set(u, {});
      await post.click();
      await page.getByText('Your Bite is live.').waitFor();
      must(d.web.started === uploads, 'the video was uploaded again');
      must(d.signed.filter((k) => k === 34236).length === signed, 'it was signed again');
      await onePost(d);
    } finally {
      await d.close();
    }
  },

  async 'post: closed while the poster uploads, then changed after a lost answer: one post'() {
    const d = await device({ as: me });
    const { page } = d;
    const box = dialog(page);
    const post = box.getByRole('button', { name: 'Post', exact: true });
    const live = page.getByText('Your Bite is live.');
    try {
      await page.goto(`${BASE}/bites`);
      await openComposer(page);
      await chooseVideo(page, mine);
      await box.getByLabel('Title').fill('First title');
      d.web.posters = 'never';
      await post.click();
      await until(() => d.web.posterAsked, 'the poster upload');
      await page.reload();
      await openComposer(page, 'Finish your Bite');
      await box.getByRole('button', { name: 'Change video' }).waitFor({ timeout: 3000 });
      must(d.published.length === 0, 'it was published');

      // Every relay refuses it, and one turns out to have it once the app is closed.
      for (const u of PUBLISH) d.net.set(u, { accepts: [] });
      await post.click();
      await box.getByText("your Bite wasn't published. Try again.").waitFor({ timeout: 40000 });
      must(d.web.uploaded.filter((f) => f.type.startsWith('video')).length === 1, 'sent again');
      const first = newest(d);
      await box.getByLabel('Title').fill('Second title');
      await page.reload();
      for (const u of PUBLISH) d.net.set(u, {});
      await d.net.seed(first, [PUBLISH[0]]);
      await openComposer(page, 'Finish your Bite');
      await pause(7000);
      must(!(await live.isVisible()), 'says the change is live');
      must((await box.getByLabel('Title').inputValue()) === 'Second title', 'the change is gone');
      await post.click();
      await live.waitFor();
      await onePost(d);
      const [now] = await held(d, PUBLISH[0], first);
      must(
        now.tags.some((t) => t[0] === 'title' && t[1] === 'Second title'),
        'the old title is still published'
      );
    } finally {
      await d.close();
    }
  },

  async 'post: a slow upload finishes, and a stuck one stops with everything kept'() {
    const d = await device({ as: me });
    const { page } = d;
    // 24 MB: padding players skip.
    const pad = Buffer.alloc(24e6);
    pad.writeUInt32BE(pad.length);
    pad.write('free', 4);
    const big = Buffer.concat([mine, pad]);
    try {
      await page.goto(`${BASE}/bites`);
      await openComposer(page);
      const box = dialog(page);
      const post = box.getByRole('button', { name: 'Post', exact: true });
      await chooseVideo(page, big);
      await box.getByLabel('Title').fill('Slow bread');
      d.web.uploads = 'stalls';
      let began = Date.now();
      await post.click();
      await box.getByText("Your video didn't upload. Try again.").waitFor({ timeout: 60000 });
      console.log(`      stuck upload stopped after ${Math.round((Date.now() - began) / 1000)} s`);
      must(Date.now() - began > 29000, 'stopped too early');
      must((await box.getByLabel('Title').inputValue()) === 'Slow bread', 'the title is gone');

      d.web.uploads = 24e6 / 45;
      began = Date.now();
      await post.click();
      await box.getByText(/Uploading [1-9]\d?%/).waitFor();
      await shot(page, 'uploading');
      await page.getByText('Your Bite is live.').waitFor({ timeout: 120000 });
      console.log(`      slow upload took ${Math.round((Date.now() - began) / 1000)} s`);
      must(Date.now() - began > 35000, 'the upload was not slow');
      await onePost(d);
    } finally {
      await d.close();
    }
  },

  async 'post: from the post composer, whose draft stays'() {
    const d = await device({ as: me });
    const { page } = d;
    try {
      await page.goto(`${BASE}/feed`);
      const box = page.locator('[data-placeholder][contenteditable=true]').first();
      await until(async () => {
        if (await box.isVisible()) return true;
        const soon = { timeout: 1000 };
        try {
          const create = page.locator('button.create-trigger:visible').first();
          if ((await create.getAttribute('aria-expanded', soon)) !== 'true')
            await create.click(soon);
          await page.getByRole('button', { name: 'New post' }).click(soon);
          await box.waitFor(soon);
          return true;
        } catch {
          return false;
        }
      }, 'the post composer');
      await box.click();
      await page.keyboard.type('A post about soup');
      await page.getByRole('button', { name: 'Upload photo or video' }).click();
      await shot(page, 'media-menu');
      await page.getByRole('menuitem', { name: 'Bite' }).click();
      await page.getByText('Choose a video').waitFor();
      await box.waitFor({ state: 'hidden' });
      must(
        await page.evaluate(() =>
          JSON.stringify({ ...localStorage }).includes('A post about soup')
        ),
        'the post draft is gone'
      );
    } finally {
      await d.close();
    }
  },

  async 'as before: a video link, a quoted video and a video page in the main feed'() {
    const naddr = nip19.naddrEncode({
      kind: 34236,
      pubkey: ana.pubkey,
      identifier: feedClips[0].tags.find((t) => t[0] === 'd')[1]
    });
    const note = (content, ago, tags = []) =>
      finalizeEvent(
        { kind: 1, created_at: now - ago, content, tags: [['t', 'foodstr'], ...tags] },
        ana.secret
      );
    const notes = [
      note('Watch this cooking #foodstr https://media.example/4.mp4', 600),
      note(`Best cake recipe #foodstr nostr:${naddr}`, 700)
    ];
    const d = await device({ events: [feedClips[0]] });
    for (const e of notes) await d.net.seedEverywhere(e);
    const { page } = d;
    try {
      for (const [i, e] of notes.entries()) {
        await page.goto(`${BASE}/${nip19.noteEncode(e.id)}`);
        if (i === 0) {
          const v = page.locator('video').first();
          await v.waitFor({ state: 'attached' });
          console.log(
            `      link: ${JSON.stringify(await v.evaluate((x) => ({ controls: x.controls, muted: x.muted, loop: x.loop })))}`
          );
        } else await page.getByText('Plum cake in a minute').first().waitFor();
        await pause(1000);
        await shot(page, `before-${i}`);
      }
      await page.goto(`${BASE}/${naddr}`);
      const v = page.locator('.video-player-frame video');
      await v.waitFor();
      const now = await v.evaluate((x) => ({
        controls: x.controls,
        muted: x.muted,
        loop: x.loop,
        paused: x.paused,
        preload: x.preload
      }));
      console.log(`      page: ${JSON.stringify(now)}`);
      must(now.controls && now.paused && !now.muted, 'the video page player changed');
    } finally {
      await d.close();
    }
  }
};

let failed = 0;
process.setMaxListeners(0);
const waiting = Object.entries(steps).filter(([name]) =>
  new RegExp(process.env.ONLY ?? '').test(name)
);
// Each step has its own browser context, relays and web, so a few can run at once.
await Promise.all(
  [1, 2].map(async () => {
    for (let step; (step = waiting.shift());) {
      const [name, run] = step;
      try {
        await run();
        console.log(`PASS ${name}`);
      } catch (error) {
        failed++;
        console.log(`FAIL ${name}\n     ${error.stack?.split('\n').slice(0, 6).join('\n     ')}`);
      }
    }
  })
);
await browser.close();
if (process.env.VIDEO_DIR) console.log(readdirSync(process.env.VIDEO_DIR).join(' '));
process.exit(failed ? 1 : 0);
