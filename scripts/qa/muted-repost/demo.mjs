// Browser check: a note first shown as a muted person's repost, when the mute list arrives late.
//
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs QA_URL=https://<preview>.pages.dev \
//     node scripts/qa/muted-repost/demo.mjs
//   # Safari's engine: BROWSER=webkit   Screenshots: SHOTS=/some/folder
//
// Phone width, but tall: the feed only draws posts near the screen. Accounts made for the run; every relay, API and other website is faked, so nothing
// is published. The fake relays hold the mute list back until the posts are on screen.
import { join } from 'node:path';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import { goTo } from '../lib/goTo.mjs';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { SHOTS, BROWSER = 'chromium' } = process.env;
const BASE = (process.env.QA_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
const now = Math.floor(Date.now() / 1000);
const account = () => {
  const secret = generateSecretKey();
  return { secret, pubkey: getPublicKey(secret) };
};
const [me, cook, muted, friend] = [account(), account(), account(), account()];
const make = (who, kind, ago, content, tags = []) =>
  finalizeEvent({ kind, created_at: now - ago, content, tags }, who.secret);
const post = (ago, text) => make(cook, 1, ago, `${text} #foodstr`, [['t', 'foodstr']]);
const repost = (who, ago, e) =>
  make(who, 6, ago, JSON.stringify(e), [
    ['e', e.id],
    ['p', e.pubkey],
    ['t', 'foodstr']
  ]);

// Following first asks for the last hour, so only this note is loaded as itself.
const own = post(2000, 'Tomato soup with basil');
const shared = post(4100, 'Sourdough bread for lunch');
const late = post(4200, 'Roast chicken with lemon');
const word = post(4300, 'Liver and onions');
const lateRepost = repost(friend, 10, late);
const events = [
  make(
    me,
    3,
    9000,
    '',
    [cook, muted, friend].map((p) => ['p', p.pubkey])
  ),
  make(cook, 0, 9000, '{"name":"Cook"}'),
  make(muted, 0, 9000, '{"name":"Loud Reposter"}'),
  make(friend, 0, 9000, '{"name":"Good Friend"}'),
  own,
  repost(muted, 100, own),
  repost(muted, 110, shared),
  repost(friend, 900, shared),
  repost(muted, 120, late),
  repost(muted, 130, word),
  repost(friend, 910, word)
];
const mutes = make(me, 10000, 8000, '', [
  ['p', muted.pubkey],
  ['word', 'liver']
]);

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
const context = await browser.newContext({
  serviceWorkers: 'block',
  viewport: { width: 390, height: 1500 }
});
context.setDefaultTimeout(20000);
await context.route(/^https?:/, (r) =>
  r.request().url().startsWith(BASE) ? r.fallback() : r.abort()
);
await context.route('**/api/**', (r) => r.fulfill({ status: 503, json: {} }));
let released = false;
const waiting = [];
const open = [];
await context.routeWebSocket(/.*/, (ws) =>
  ws.onMessage((raw) => {
    const [type, id, ...filters] = JSON.parse(String(raw));
    if (type === 'EVENT') return ws.send(JSON.stringify(['OK', id.id, true, '']));
    if (type !== 'REQ') return;
    open.push({ ws, id, filters });
    const answer = () => {
      for (const e of [...events, mutes])
        if (filters.some((f) => matches(f, e))) ws.send(JSON.stringify(['EVENT', id, e]));
      ws.send(JSON.stringify(['EOSE', id]));
    };
    if (!released && filters.some((f) => f.kinds?.includes(10000))) waiting.push(answer);
    else answer();
  })
);
await context.addInitScript(
  ([p, k]) => {
    localStorage.setItem('nostrcooking_loggedInPublicKey', p);
    localStorage.setItem('nostrcooking_privateKey', k);
  },
  [me.pubkey, Buffer.from(me.secret).toString('hex')]
);
const page = await context.newPage();
const shot = async (name) => {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
};
const text = () => page.locator('#app-scroll').innerText();
const count = (all, part) => all.split(part).length - 1;
/** Waits for the feed's text to satisfy `ok`, then returns it either way. */
async function settled(ok, tries = 40) {
  let all = '';
  for (let i = 0; i < tries; i++) {
    all = await text();
    if (ok(all)) break;
    await page.waitForTimeout(250);
  }
  return all;
}

try {
  await goTo(page, `${BASE}/feed?tab=following`);
  let all = await settled((t) =>
    ['Loud Reposter', 'Tomato soup', 'Sourdough', 'Roast chicken', 'Liver'].every((w) =>
      t.includes(w)
    )
  );
  check(
    'before the mute list: the muted person’s reposts are on screen',
    /Loud Reposter/.test(all)
  );
  check('before the mute list: all four notes', /Liver/.test(all) && /Sourdough/.test(all), all);
  await shot('before-mutes');

  released = true;
  waiting.splice(0).forEach((answer) => answer());
  all = await settled(
    (t) => !t.includes('Loud Reposter') && t.includes('Tomato soup') && t.includes('Good Friend')
  );
  check('the muted person’s reposts go', !all.includes('Loud Reposter'), all);
  check('a note we also have itself stays, once', count(all, 'Tomato soup') === 1, all);
  check('a note a friend reposted stays, once', count(all, 'Sourdough bread') === 1, all);
  check('and names the friend', all.includes('Good Friend'), all);
  check('a note with a muted word stays hidden', !all.includes('Liver'), all);
  await shot('after-mutes');

  // The relays only had the muted person's repost of this one.
  check('a note with no other copy goes', !all.includes('Roast chicken'), all);
  events.push(lateRepost);
  for (const { ws, id, filters } of open)
    if (filters.some((f) => matches(f, lateRepost)))
      try {
        ws.send(JSON.stringify(['EVENT', id, lateRepost]));
      } catch {
        // That socket has closed.
      }
  all = await settled((t) => t.includes('Roast chicken'));
  check('a note shows when a good copy comes later, once', count(all, 'Roast chicken') === 1, all);
  await shot('later-copy');
} catch (e) {
  check('the run', false, String(e.message).split('\n')[0]);
  await shot('failed');
}
await browser.close();
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
