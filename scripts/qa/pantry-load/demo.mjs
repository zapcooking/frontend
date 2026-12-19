// Browser check: the pantry is one saved record, so a page that saves before it
// has loaded would replace everything in it.
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/pantry-load/demo.mjs
//   # another host: QA_URL=https://…   screenshots: SHOTS=/some/folder
//
// Signs in with a key made for the run. Every relay is faked in the browser, so
// nothing is published.
import { finalizeEvent, generateSecretKey, getPublicKey, nip44 } from 'nostr-tools';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const secret = generateSecretKey();
const me = getPublicKey(secret);
const key = nip44.getConversationKey(secret, me);
const at = Math.floor(Date.now() / 1000) - 500;

const FOOD = ['Salt', 'Rice', 'Beans'];
const pantry = finalizeEvent(
  {
    kind: 30078,
    created_at: at,
    tags: [['d', 'pantry']],
    content: nip44.encrypt(
      JSON.stringify({
        schemaVersion: 1,
        items: FOOD.map((name) => ({
          id: name,
          name,
          normalizedName: name.toLowerCase(),
          createdAt: at,
          updatedAt: at
        })),
        createdAt: at,
        updatedAt: at
      }),
      key
    )
  },
  secret
);
const namesIn = (event) =>
  JSON.parse(nip44.decrypt(event.content, key))
    .items.map((i) => i.name)
    .join(', ');

const browser = await playwright.chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined
});
let failed = 0;

async function step(name, stored, run) {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 390, height: 844 },
    hasTouch: true
  });
  await context.addInitScript(
    ([pubkey, privateKey]) => {
      localStorage.setItem('nostrcooking_loggedInPublicKey', pubkey);
      localStorage.setItem('nostrcooking_privateKey', privateKey);
    },
    [me, Buffer.from(secret).toString('hex')]
  );
  // `silent`: connected, but never answers about the cook's records.
  const relays = { stored, silent: false, saves: new Map() };
  await context.routeWebSocket(/.*/, (ws) => {
    ws.onMessage((raw) => {
      const [type, id, ...filters] = JSON.parse(String(raw));
      if (type === 'EVENT') {
        if (id.tags.some((t) => t[0] === 'd' && t[1] === 'pantry')) {
          relays.saves.set(id.id, id);
          relays.stored = [id];
        }
        return ws.send(JSON.stringify(['OK', id.id, true, '']));
      }
      if (type !== 'REQ') return;
      if (relays.silent && filters.some((f) => f.kinds?.includes(30078))) return;
      for (const f of filters) {
        relays.stored
          .filter((e) => f.kinds?.includes(e.kind) && f.authors?.includes(e.pubkey))
          .filter((e) => !f['#d'] || f['#d'].includes('pantry'))
          .filter((e) => e.created_at <= (f.until ?? Infinity))
          .forEach((e) => ws.send(JSON.stringify(['EVENT', id, e])));
      }
      ws.send(JSON.stringify(['EOSE', id]));
    });
  });
  const page = await context.newPage();
  if (process.env.SHOTS) {
    const path = `${process.env.SHOTS}/${name.replace(/\W+/g, '-')}.png`;
    page.shot = () => page.screenshot({ path });
  }
  const saves = () => [...relays.saves.values()].map(namesIn);
  try {
    await run({ page, relays, saves });
    console.log(`PASS ${name}`);
  } catch (e) {
    failed += 1;
    const why = String(e.message).split('\n').slice(0, 3).join(' ');
    console.log(`FAIL ${name}\n     ${why}\n     saved: ${JSON.stringify(saves())}`);
  } finally {
    await context.close();
  }
}

const open = (page) => page.goto(`${BASE}/my-kitchen/pantry`);
const heading = (page) =>
  page.getByRole('heading', { name: 'Pantry', exact: true }).waitFor({ timeout: 30000 });
const shows = (page, text) => page.getByText(text).first().waitFor({ timeout: 30000 });
async function hides(page, text) {
  if (await page.getByText(text).count()) throw new Error(`"${text}" is showing`);
}
/** Leave for the planner inside the app, then outlast the store's save delay. */
async function leave(page) {
  await page.shot?.();
  await page.locator('a[href="/my-kitchen/planner"]').first().click();
  await page.waitForURL(/planner/);
  await page.waitForTimeout(3500);
}
function saved(saves, expected) {
  const got = JSON.stringify(saves());
  if (got !== JSON.stringify(expected)) {
    throw new Error(`saved ${got}, expected ${JSON.stringify(expected)}`);
  }
}
const EMPTY = "What's in your kitchen?";
const FAILED = "Your pantry couldn't be loaded";
const butter = (page) => page.getByRole('button', { name: 'Butter', exact: true });

await Promise.all([
  step('a normal visit saves nothing', [pantry], async ({ page, saves }) => {
    await open(page);
    await shows(page, 'Beans');
    await leave(page);
    saved(saves, []);
  }),
  step('leaving before relays answer saves nothing', [pantry], async ({ page, relays, saves }) => {
    relays.silent = true;
    await open(page);
    await heading(page);
    await page.waitForTimeout(1500);
    await hides(page, EMPTY);
    await leave(page);
    saved(saves, []);
  }),
  step('no answer: says so, and leaving saves nothing', [pantry], async (t) => {
    t.relays.silent = true;
    await open(t.page);
    await shows(t.page, FAILED);
    await hides(t.page, EMPTY);
    if (await butter(t.page).count()) throw new Error('the pantry can be edited');
    await leave(t.page);
    saved(t.saves, []);
  }),
  step('no answer, Retry, add an item: nothing is lost', [pantry], async (t) => {
    t.relays.silent = true;
    await open(t.page);
    await shows(t.page, FAILED);
    t.relays.silent = false;
    await t.page.getByRole('button', { name: 'Retry' }).click();
    await shows(t.page, 'Beans');
    await hides(t.page, FAILED);
    await butter(t.page).click();
    await leave(t.page);
    saved(t.saves, ['Salt, Rice, Beans, Butter']);
  }),
  step('a failed refresh keeps the pantry on screen', [pantry], async (t) => {
    await open(t.page);
    await shows(t.page, 'Beans');
    t.relays.silent = true;
    // Pull to refresh.
    await t.page.evaluate(() => {
      const target = document.elementFromPoint(195, 300);
      const touch = (type, y) => {
        const point = new Touch({ identifier: 1, target, clientX: 195, clientY: y });
        const touches = type === 'touchend' ? [] : [point];
        target.dispatchEvent(
          new TouchEvent(type, {
            touches,
            changedTouches: [point],
            bubbles: true,
            cancelable: true
          })
        );
      };
      touch('touchstart', 200);
      for (let y = 220; y <= 600; y += 20) touch('touchmove', y);
      touch('touchend', 600);
    });
    await shows(t.page, "couldn't be refreshed");
    await shows(t.page, 'Beans');
    await leave(t.page);
    saved(t.saves, []);
  }),
  step('an edit just before leaving is saved', [pantry], async ({ page, saves }) => {
    await open(page);
    await shows(page, 'Beans');
    await butter(page).click();
    await leave(page);
    saved(saves, ['Salt, Rice, Beans, Butter']);
  }),
  step('a new cook can start a pantry', [], async ({ page, saves }) => {
    await open(page);
    await shows(page, EMPTY);
    await butter(page).click();
    await leave(page);
    saved(saves, ['Butter']);
  })
]);

await browser.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
