// Dinner changes on the app's real default relays, with a throwaway account.
//
//   DINNER_QA_URL=https://… DINNER_PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs \
//     node scripts/qa/dinner-changes/real-relays.mjs [rounds]
//
// Makes a new key, publishes one encrypted meal plan and one encrypted grocery list for it, then
// swaps Tuesday's dinner back and forth, timing the check before each save and what each relay
// answers. Recipes are real ones the app suggests; none are published. At the end it asks relays to
// delete the plan and the list. Never uses an existing account.
import { createRequire } from 'node:module';
const { chromium } = await import(process.env.DINNER_PLAYWRIGHT_MODULE || 'playwright');

const require = createRequire(process.cwd() + '/package.json');
const { generateSecretKey, getPublicKey, finalizeEvent } = require('nostr-tools/pure');
const nip44 = require('nostr-tools/nip44');
const { getISOWeek, getISOWeekYear, addDays } = require('date-fns');

const BASE = process.env.DINNER_QA_URL || 'http://127.0.0.1:4173';
const ROUNDS = Number(process.argv[2] ?? 5);
const RELAYS = [
  'wss://nos.lol',
  'wss://relay.nostr.net',
  'wss://relay.primal.net',
  'wss://nostr.wine'
];
const sk = generateSecretKey();
const pk = getPublicKey(sk);
const secret = nip44.getConversationKey(sk, pk);
const now = Math.floor(Date.now() / 1000);
const next = addDays(new Date(), 7);
const week = `${getISOWeekYear(next)}-W${String(getISOWeek(next)).padStart(2, '0')}`;
const PLAN = `mealplan-${week}`;
const LIST = 'grocery-qareal';

/** One relay request from here, outside the app. */
function ask(url, message, done) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    const got = [];
    const end = (how) => {
      clearTimeout(timer);
      ws.close();
      resolve({ url, how, got });
    };
    const timer = setTimeout(() => end('no answer'), 10000);
    ws.onopen = () => ws.send(JSON.stringify(message));
    ws.onerror = () => end('error');
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      got.push(msg);
      if (done(msg)) end(JSON.stringify(msg.slice(msg[0] === 'OK' ? 2 : 0)));
    };
  });
}
const publish = (event) =>
  Promise.all(RELAYS.map((url) => ask(url, ['EVENT', event], (m) => m[0] === 'OK')));
const sign = (kind, tags, content) =>
  finalizeEvent({ kind, created_at: Math.floor(Date.now() / 1000), tags, content }, sk);
const own = (d, payload) => sign(30078, [['d', d]], nip44.encrypt(JSON.stringify(payload), secret));
const stored = (url, d) =>
  ask(
    url,
    ['REQ', 'q', { kinds: [30078], authors: [pk], '#d': [d] }],
    (m) => m[0] === 'EOSE' || m[0] === 'CLOSED'
  ).then(({ got }) => {
    const ev = got.find((m) => m[0] === 'EVENT')?.[2];
    return ev ? JSON.parse(nip44.decrypt(ev.content, secret)) : null;
  });

const OLD = `30023:${getPublicKey(generateSecretKey())}:qa-old-dinner`; // published nowhere
const source = (quantity, originalName) => ({
  recipeId: OLD,
  recipeTitle: 'QA old dinner',
  occurrenceId: 'tue:dinner',
  quantity,
  originalName
});
console.log('throwaway account', pk, 'week', week);
const seeds = [
  own(PLAN, {
    schemaVersion: 1,
    week,
    days: { tue: { slots: { dinner: { type: 'recipe', a: OLD, title: 'QA old dinner' } } } },
    createdAt: now,
    updatedAt: now
  }),
  own(LIST, {
    id: 'qareal',
    title: 'Groceries QA',
    items: [
      {
        id: 'i1',
        name: 'Harissa',
        quantity: '2 tbsp',
        normalizedName: 'harissa',
        category: 'other',
        checked: false,
        addedAt: now,
        origin: 'recipe',
        recipeId: OLD,
        sources: [source('2 tbsp', 'harissa')]
      }
    ],
    sourceWeekId: week,
    createdAt: now,
    updatedAt: now
  })
];
for (const ev of seeds) {
  for (const r of await publish(ev)) console.log('seed', ev.tags[0][1], r.url, r.how);
}

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROME_PATH || undefined
});
let failed = false;
try {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true });
  await ctx.addInitScript(
    ({ pk, sk }) => {
      localStorage.setItem('nostrcooking_loggedInPublicKey', pk);
      localStorage.setItem('nostrcooking_privateKey', sk);
    },
    { pk, sk: Buffer.from(sk).toString('hex') }
  );
  const page = await ctx.newPage();
  // Every request for this account's own plan or list, and when its relay finished answering.
  let reads = [];
  let saves = [];
  page.on('websocket', (ws) => {
    const url = ws.url().replace(/\/$/, '');
    const open = new Map();
    const parse = (f) => {
      try {
        return JSON.parse(String(f.payload));
      } catch {
        return [];
      }
    };
    ws.on('framesent', (f) => {
      const msg = parse(f);
      if (msg[0] === 'REQ' && msg.slice(2).some((x) => x['#d'] && x.authors?.includes(pk))) {
        const read = { url, d: msg[2]['#d'].join(), at: Date.now(), ms: null, how: 'no answer' };
        open.set(msg[1], read);
        reads.push(read);
      } else if (msg[0] === 'EVENT' && msg[1].kind === 30078) {
        saves.push({ url, id: msg[1].id, at: Date.now(), ms: null, how: 'no answer' });
      }
    });
    ws.on('framereceived', (f) => {
      const msg = parse(f);
      if (msg[0] === 'EOSE' || msg[0] === 'CLOSED') {
        const read = open.get(msg[1]);
        if (read && read.ms === null) {
          read.ms = Date.now() - read.at;
          read.how = msg[0] === 'EOSE' ? 'answered' : `closed: ${msg[2]}`;
        }
      } else if (msg[0] === 'OK') {
        const save = saves.find((s) => s.url === url && s.id === msg[1] && s.ms === null);
        if (save) Object.assign(save, { ms: Date.now() - save.at, how: msg[2] ? 'ok' : msg[3] });
      }
    });
  });

  const modal = page.getByTestId('dinner-change');
  const show = (rows) =>
    rows.map((r) => `${r.url} ${r.d ?? 'save'} ${r.ms ?? '-'}ms ${r.how}`).join('\n    ');
  for (let round = 1; round <= ROUNDS; round++) {
    await page.goto(`${BASE}/my-kitchen/planner`);
    await page.getByRole('button', { name: 'Tuesday Dinner' }).first().waitFor({ timeout: 40000 });
    for (let i = 0; i < 20 && !(await page.getByRole('button', { name: 'Today' }).count()); i++) {
      await page.getByRole('button', { name: 'Next week' }).click();
      await page.waitForTimeout(250);
    }
    const cell = page.getByRole('button', { name: 'Tuesday Dinner', exact: true });
    await cell.filter({ hasNotText: /^\s*(Dinner)?\s*(Add)?\s*\+?\s*$/ }).click({ timeout: 40000 });
    await page.getByRole('button', { name: 'Change this dinner' }).click({ timeout: 40000 });
    const choose = modal.getByRole('button', { name: /^Choose (?!my own)/ });
    await choose.first().waitFor({ timeout: 60000 });
    const picked = await choose.nth(Math.min(round - 1, (await choose.count()) - 1));
    const title = (await picked.getAttribute('aria-label')).replace(/^Choose /, '');

    reads = [];
    let from = Date.now();
    await picked.click();
    const review = modal.getByText('Nothing changes until you approve it.');
    const problem = modal.getByRole('alert');
    await review.or(problem).first().waitFor({ timeout: 60000 });
    console.log(`round ${round}: "${title}"`);
    console.log(`  review after ${Date.now() - from}ms${(await review.count()) ? '' : ' BLOCKED'}`);
    console.log('    ' + show(reads));
    if (!(await review.count())) {
      failed = true;
      continue;
    }

    reads = [];
    saves = [];
    from = Date.now();
    await modal.getByTestId('dinner-change-actions').getByRole('button').last().click();
    await modal
      .getByText(/dinner is changed|Couldn’t|Something changed/)
      .first()
      .waitFor({ timeout: 60000 });
    const firstSave = Math.min(...saves.map((s) => s.at));
    console.log(
      `  check before saving ${firstSave - from}ms, finished after ${Date.now() - from}ms`
    );
    console.log('    ' + show(reads));
    console.log('    ' + show(saves));
    const said = (await modal.innerText()).replace(/\s+/g, ' ').trim();
    console.log('  says: ' + said.slice(0, 160));
    if (!/dinner is changed(, and|\. Your)/.test(said)) failed = true;
    for (const url of RELAYS) {
      const plan = await stored(url, PLAN);
      const list = await stored(url, LIST);
      console.log(
        `  on ${url}: ${plan?.days.tue.slots.dinner.title ?? 'no plan'}; ` +
          (list ? `${list.items.length} groceries` : 'no list')
      );
    }
  }
} catch (err) {
  failed = true;
  console.log('STOPPED', err.message);
} finally {
  await browser.close();
  const gone = sign(
    5,
    [PLAN, LIST].map((d) => ['a', `30078:${pk}:${d}`]),
    ''
  );
  for (const r of await publish(gone)) console.log('delete', r.url, r.how);
}
process.exit(failed ? 1 : 0);
