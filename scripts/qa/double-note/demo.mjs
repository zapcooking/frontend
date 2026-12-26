// Browser check: a note that reaches the Global feed from two places at once is listed once.
//
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs QA_URL=https://<preview>.pages.dev \
//     node scripts/qa/double-note/demo.mjs
//   # Safari's engine: BROWSER=webkit   Screenshots: SHOTS=/some/folder
//
// Without the fix, only the first case fails on a built site: the second copy shows, and stays.
// The refresh case puts a note in the feed's list twice too, but the built site draws it once, and
// only a development build stops with an error. Unit tests cover that one. Signed out, with accounts made for
// the run; every relay, API and other website is faked, so nothing is published.
import { join } from 'node:path';
import { finalizeEvent, generateSecretKey } from 'nostr-tools';
import { goTo } from '../lib/goTo.mjs';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { SHOTS, BROWSER = 'chromium' } = process.env;
const BASE = (process.env.QA_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
const seconds = () => Math.floor(Date.now() / 1000);
const [cook, friend] = [generateSecretKey(), generateSecretKey()];
const food = [['t', 'foodstr']];
const post = (time, text) =>
  finalizeEvent({ kind: 1, created_at: time, content: `${text} #foodstr`, tags: food }, cook);
const repost = (time, e) =>
  finalizeEvent(
    {
      kind: 6,
      created_at: time,
      content: JSON.stringify(e),
      tags: [['e', e.id], ['p', e.pubkey], ...food]
    },
    friend
  );

const start = seconds();
const dishes = ['Tomato soup', 'Sourdough bread', 'Roast chicken', 'Onion tart', 'Rice pudding'];
const events = dishes.map((dish, i) => post(start - 600 - i, `${dish} for lunch`));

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

/** A new visitor, with the relays faked. `saved` is a feed kept from an earlier visit. */
async function visit(saved) {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 390, height: 2600 }
  });
  context.setDefaultTimeout(20000);
  await context.route(/^https?:/, (r) =>
    r.request().url().startsWith(BASE) ? r.fallback() : r.abort()
  );
  await context.route('**/api/**', (r) => r.fulfill({ status: 503, json: {} }));
  const open = [];
  await context.routeWebSocket(/.*/, (ws) =>
    ws.onMessage((raw) => {
      const [type, id, ...filters] = JSON.parse(String(raw));
      if (type === 'EVENT') return ws.send(JSON.stringify(['OK', id.id, true, '']));
      if (type === 'CLOSE') {
        const at = open.findIndex((o) => o.ws === ws && o.id === id);
        if (at >= 0) open.splice(at, 1);
      }
      if (type !== 'REQ') return;
      open.push({ ws, id, filters });
      for (const e of events)
        if (filters.some((f) => matches(f, e))) ws.send(JSON.stringify(['EVENT', id, e]));
      ws.send(JSON.stringify(['EOSE', id]));
    })
  );
  if (saved)
    await context.addInitScript(
      (list) =>
        localStorage.setItem(
          'foodstr_instant_v2_global_anon',
          JSON.stringify({ events: list, timestamp: Date.now() })
        ),
      saved
    );
  const page = await context.newPage();
  await goTo(page, `${BASE}/feed?tab=global`);
  const text = () => page.locator('#app-scroll').innerText();
  return {
    page,
    context,
    /** Sends a new note to every live subscription that asks for it. */
    send: (e) => {
      for (const { ws, id, filters } of open)
        if (filters.some((f) => matches(f, e)))
          try {
            ws.send(JSON.stringify(['EVENT', id, e]));
          } catch {
            // That socket has closed.
          }
    },
    async settled(ok) {
      let all = '';
      for (let i = 0; i < 60; i++) {
        all = await text();
        if (ok(all)) break;
        await page.waitForTimeout(250);
      }
      return all;
    },
    shot: async (name) => {
      if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) });
    }
  };
}
const count = (all, part) => all.split(part).length - 1;

try {
  // 1. A feed saved with a note in it twice.
  let feed = await visit([...events, events[1]]);
  let all = await feed.settled((t) => dishes.every((d) => t.includes(d)));
  check(
    'a saved feed with a note in it twice shows every note once',
    dishes.every((d) => count(all, d) === 1),
    dishes.map((d) => [d, count(all, d)])
  );
  await feed.shot('saved');
  await feed.page.waitForTimeout(4000); // the live connection starts late on purpose
  feed.send(post(seconds(), 'Late supper for dinner'));
  all = await feed.settled((t) => t.includes('Late supper'));
  check('and a new note still arrives', count(all, 'Late supper') === 1, count(all, 'Late supper'));
  await feed.context.close();

  // 2. A live note, and the one-minute refresh with a repost of it at the same moment. The refresh
  //    also runs when the tab is looked at again, which is how this starts it. Several rounds: it
  //    has to land inside the feed's 0.3 seconds of waiting.
  feed = await visit();
  await feed.settled((t) => dishes.every((d) => t.includes(d)));
  await feed.page.waitForTimeout(4000); // the live connection starts late on purpose
  const names = ['Leek stew', 'Bean salad', 'Plum cake', 'Corn chowder', 'Egg noodles', 'Fig jam'];
  for (const name of names) {
    const fresh = post(seconds(), `${name} for dinner`);
    events.push(repost(seconds() + 1, fresh));
    feed.send(fresh);
    await feed.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await feed.page.waitForTimeout(1600);
  }
  all = await feed.settled((t) => names.every((d) => t.includes(d)));
  check(
    'a note sent live while a refresh brings its repost is listed once',
    names.every((d) => count(all, d) === 1),
    names.map((d) => [d, count(all, d)])
  );
  await feed.shot('live-and-refresh');
  await feed.context.close();
} catch (e) {
  check('the run', false, String(e.message).split('\n')[0]);
}
await browser.close();
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
