// Browser check: grocery lists when there are many records, when relays don't
// answer, and when there are no lists (#1089). Also that checking an item keeps
// what another app saved (docs/grocery-contract.md).
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/grocery-load/demo.mjs
//   # screenshots: SHOTS=/some/folder
//
// Signs in with a key made for the run. Every relay is faked in the browser, so
// nothing is published.
import { finalizeEvent, generateSecretKey, getPublicKey, nip44 } from 'nostr-tools';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const secret = generateSecretKey();
const me = getPublicKey(secret);
const key = nip44.getConversationKey(secret, me);
const T0 = Math.floor(Date.now() / 1000) - 100_000;
/** Saved by a device whose clock is ten minutes ahead. */
const AHEAD = T0 + 100_600;

const sign = (kind, created_at, tags, content) =>
  finalizeEvent({ kind, created_at, tags, content }, secret);
const list = (id, at, title, extra = {}) =>
  sign(
    30078,
    at,
    [['d', `grocery-${id}`]],
    nip44.encrypt(
      JSON.stringify({ id, title, items: [], createdAt: at, updatedAt: at, ...extra }),
      key
    )
  );
const relayList = sign(10002, T0, [['r', 'wss://nos.lol']], '');
const others = Array.from({ length: 150 }, (_, i) =>
  sign(30078, T0 + 100 + i, [['d', `other-${i}`]], '{}')
);
const manyRecords = [
  list('old', T0, 'Oldest list'),
  list('new', T0 + 9000, 'Newest list'),
  ...others
];

const browser = await playwright[process.env.BROWSER || 'chromium'].launch();
let failed = 0;

// With no relay list, the app uses its default relays.
async function step(name, events, run, relayLists = [relayList]) {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 390, height: 844 }
  });
  await context.addInitScript(
    ([pubkey, privateKey]) => {
      localStorage.setItem('nostrcooking_loggedInPublicKey', pubkey);
      localStorage.setItem('nostrcooking_privateKey', privateKey);
    },
    [me, Buffer.from(secret).toString('hex')]
  );
  // `silent`: connected, but the saved records never come.
  // `down`: hosts that stay silent about them. `refusing`: hosts that never have any.
  const relays = { events, silent: false, down: [] };
  relays.saved = new Promise((resolve) => (relays.onSave = resolve));
  const refusing = ['relay.nostr.net', 'nostr.wine'];
  await context.routeWebSocket(/.*/, (ws) => {
    const host = new URL(ws.url()).host;
    const stored = () => (refusing.includes(host) ? [] : relays.events);
    ws.onMessage((raw) => {
      const [type, id, ...filters] = JSON.parse(String(raw));
      if (type === 'EVENT') {
        if (id.kind === 30078) relays.onSave(id);
        return ws.send(JSON.stringify(['OK', id.id, true, '']));
      }
      if (type !== 'REQ') return;
      const silent = relays.silent || relays.down.includes(host);
      if (silent && filters.some((f) => f.kinds?.includes(30078))) return;
      for (const f of filters) {
        [...relayLists, ...stored()]
          .filter((e) => f.kinds?.includes(e.kind) && f.authors?.includes(e.pubkey))
          .filter((e) => !f['#d'] || f['#d'].includes(e.tags[0][1]))
          .filter((e) => e.created_at <= (f.until ?? Infinity))
          .sort((a, b) => b.created_at - a.created_at)
          .slice(0, f.limit ?? 500)
          .forEach((e) => ws.send(JSON.stringify(['EVENT', id, e])));
      }
      ws.send(JSON.stringify(['EOSE', id]));
    });
  });
  const page = await context.newPage();
  try {
    await run(page, relays);
    console.log(`PASS ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${String(e.message).split('\n').slice(0, 4).join('\n     ')}`);
  } finally {
    if (process.env.SHOTS) {
      await page.screenshot({ path: `${process.env.SHOTS}/${name.replace(/\W+/g, '-')}.png` });
    }
    await context.close();
  }
}

const shows = (page, text) => page.getByText(text).first().waitFor({ timeout: 30000 });
async function hides(page, text) {
  if (await page.getByText(text).count()) throw new Error(`"${text}" is showing`);
}
const EMPTY = 'Your grocery list is empty';
const FAILED = "Your grocery lists couldn't be loaded";
const retry = (page) => page.getByRole('button', { name: 'Try again' }).click();

await Promise.all([
  step('many records: every list loads', manyRecords, async (page) => {
    await page.goto(`${BASE}/my-kitchen/grocery`);
    await shows(page, 'Newest list');
    await shows(page, 'Oldest list');
    await hides(page, FAILED);
  }),
  step('no answer: says so, then Try again works', manyRecords, async (page, relays) => {
    relays.silent = true;
    await page.goto(`${BASE}/my-kitchen/grocery`);
    await shows(page, FAILED);
    await hides(page, EMPTY);
    relays.silent = false;
    await retry(page);
    await shows(page, 'Oldest list');
    await hides(page, FAILED);
  }),
  step('no answer: the notice', manyRecords, async (page, relays) => {
    relays.silent = true;
    await page.goto(`${BASE}/my-kitchen/grocery`);
    await shows(page, FAILED);
  }),
  step(
    'one list opened directly, no answer: Try again opens it',
    manyRecords,
    async (page, relays) => {
      relays.silent = true;
      await page.goto(`${BASE}/my-kitchen/grocery/old`);
      await shows(page, FAILED);
      relays.silent = false;
      await retry(page);
      await shows(page, 'Oldest list');
    }
  ),
  step('no lists: the normal empty state', others, async (page) => {
    await page.goto(`${BASE}/my-kitchen/grocery`);
    await shows(page, EMPTY);
    await hides(page, FAILED);
  }),
  step(
    'default relays, every one that stores lists silent: not called empty',
    manyRecords,
    async (page, relays) => {
      relays.down = ['nos.lol', 'relay.primal.net', 'relay.nostr.net'];
      await page.goto(`${BASE}/my-kitchen/grocery`);
      await shows(page, FAILED);
      await hides(page, EMPTY);
    },
    []
  ),
  step(
    'default relays, new cook, one that stores lists silent: normal empty state',
    [],
    async (page, relays) => {
      relays.down = ['nos.lol'];
      await page.goto(`${BASE}/my-kitchen/grocery`);
      await shows(page, EMPTY);
      await hides(page, FAILED);
    },
    []
  ),
  step(
    'checking an item keeps unknown fields and saves a later version',
    [
      list('shared', AHEAD, 'Shared list', {
        items: [{ id: 'i1', name: 'Flour', quantity: '2 cups', futureItem: 1 }],
        recipeLinks: ['30023:p:bread'],
        futureList: 2
      })
    ],
    async (page, relays) => {
      await page.goto(`${BASE}/my-kitchen/grocery/shared`);
      await page.getByRole('button', { name: 'Check item' }).first().click();
      let timer;
      const late = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('nothing was saved')), 30000);
      });
      const event = await Promise.race([relays.saved, late]).finally(() => clearTimeout(timer));
      const body = JSON.parse(nip44.decrypt(event.content, key));
      const got = JSON.stringify([
        body.items[0].checked,
        body.items[0].futureItem,
        body.futureList,
        body.recipeLinks,
        event.tags.filter((t) => t[0] === 'a').map((t) => t[1]),
        event.created_at - AHEAD
      ]);
      const want = '[true,1,2,["30023:p:bread"],["30023:p:bread"],1]';
      if (got !== want) throw new Error(`saved ${got}, expected ${want}`);
    }
  )
]);

await browser.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
