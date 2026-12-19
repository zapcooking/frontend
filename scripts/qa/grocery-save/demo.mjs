// Browser check: saving a grocery list looks for a newer version first, saved on
// another device, and puts the cook's changes on top of it.
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/grocery-save/demo.mjs
//   # another host: QA_URL=https://…   screenshots: SHOTS=/some/folder
//
// Signs in with a key made for the run, held by a pretend extension. Every relay
// is faked in the browser, so nothing is published.
import { finalizeEvent, generateSecretKey, getPublicKey, nip44 } from 'nostr-tools';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const secret = generateSecretKey();
const me = getPublicKey(secret);
const key = nip44.getConversationKey(secret, me);
const now = Math.floor(Date.now() / 1000);

const item = (name, more = {}) => ({
  id: name,
  name,
  quantity: '1',
  category: 'other',
  checked: false,
  addedAt: now - 900,
  origin: 'manual',
  ...more
});
const ADDRESS = `30078:${me}:grocery-party`;
/** The list saved `at`, as another device would. */
const list = (at, items, title = 'Party') =>
  finalizeEvent(
    {
      kind: 30078,
      created_at: at,
      tags: [['d', 'grocery-party']],
      content: nip44.encrypt(
        JSON.stringify({
          id: 'party',
          title,
          items,
          recipeLinks: [],
          createdAt: at,
          updatedAt: at
        }),
        key
      )
    },
    secret
  );
const deletion = (at) =>
  finalizeEvent({ kind: 5, created_at: at, tags: [['a', ADDRESS]], content: '' }, secret);
const namesIn = (event) =>
  JSON.parse(nip44.decrypt(event.content, key))
    .items.map((i) => `${i.name}${i.checked ? ' ✓' : ''}`)
    .join(', ');
const START = list(
  now - 500,
  ['Salt', 'Rice'].map((n) => item(n))
);
const LONG = list(
  now - 500,
  ['Rice', ...Array.from({ length: 60 }, (_, i) => `Food ${i}`)].map((n) => item(n))
);
const theirs = (at, more = [], rice = {}) => list(at, [item('Salt'), item('Rice', rice), ...more]);

// BROWSER=webkit runs it in Safari's engine.
const browser = await playwright[process.env.BROWSER || 'chromium'].launch({
  executablePath: process.env.CHROME_PATH || undefined
});
let failed = 0;

const newRelays = (stored) => ({
  stored,
  /** Which relays connect but never answer about the list. */
  silent: null,
  saves: [],
  deletions: [],
  published: 0,
  take(event) {
    if (event.created_at > (this.stored?.created_at ?? 0)) this.stored = event;
  }
});

/** One device: its own browser, with its own extension. Devices can share relays. */
async function device(relays) {
  const signer = { unlocks: 0, declines: false, signs: 0, onSign: async () => {} };
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 390, height: 844 },
    hasTouch: true
  });
  await context.exposeFunction('__qa', async (what, arg) => {
    if (what === 'encrypt') return nip44.encrypt(arg, key);
    if (what === 'sign') {
      if (arg.kind === 30078) await signer.onSign(++signer.signs);
      return finalizeEvent(arg, secret);
    }
    signer.unlocks += 1;
    if (signer.declines) throw new Error('User rejected the request');
    return nip44.decrypt(arg, key);
  });
  await context.addInitScript((pubkey) => {
    localStorage.setItem('nostrcooking_loggedInPublicKey', pubkey);
    localStorage.setItem('nostrcooking_authMethod', 'nip07');
    window.nostr = {
      getPublicKey: async () => pubkey,
      signEvent: async ({ kind, created_at, tags, content }) =>
        window.__qa('sign', { kind, created_at, tags, content }),
      nip44: {
        encrypt: async (_peer, text) => window.__qa('encrypt', text),
        decrypt: async (_peer, text) => window.__qa('decrypt', text)
      }
    };
  }, me);
  await context.route('**/api/**', (route) => route.fulfill({ status: 503, json: {} }));
  await context.routeWebSocket(/.*/, (ws) => {
    const url = ws.url();
    ws.onMessage((raw) => {
      const [type, id, ...filters] = JSON.parse(String(raw));
      if (type === 'EVENT') {
        if (id.kind === 5) relays.published += 1;
        if (id.kind === 30078 && !relays.saves.some((e) => e.id === id.id)) {
          relays.saves.push(id);
          relays.take(id);
        }
        return ws.send(JSON.stringify(['OK', id.id, true, '']));
      }
      if (type !== 'REQ') return;
      const asks = filters.filter((f) => f.kinds?.includes(30078));
      if (asks.length && relays.silent?.test(url)) return;
      if (relays.stored && asks.some((f) => !f['#d'] || f['#d'].includes('grocery-party'))) {
        ws.send(JSON.stringify(['EVENT', id, relays.stored]));
      }
      if (filters.some((f) => f.kinds?.includes(5) && f['#a']?.includes(ADDRESS))) {
        relays.deletions.forEach((e) => ws.send(JSON.stringify(['EVENT', id, e])));
      }
      ws.send(JSON.stringify(['EOSE', id]));
    });
  });
  const page = await context.newPage();
  await page.goto(`${BASE}/my-kitchen/grocery/party`);
  await shows(page, 'Rice');
  return { page, signer, context };
}

async function step(name, run, stored = START) {
  const relays = newRelays(stored);
  const devices = [];
  const open = async () => {
    const d = await device(relays);
    devices.push(d);
    return d;
  };
  const shot = (page, label = name) =>
    process.env.SHOTS &&
    page.screenshot({ path: `${process.env.SHOTS}/${label.replace(/\W+/g, '-')}.png` });
  try {
    await run({ ...(await open()), relays, open, shot });
    console.log(`PASS ${name}`);
  } catch (e) {
    failed += 1;
    if (devices[0]) await shot(devices[0].page, `FAILED ${name}`);
    const why = String(e.message).split('\n').slice(0, 3).join(' ');
    console.log(
      `FAIL ${name}\n     ${why}\n     saved: ${JSON.stringify(relays.saves.map(namesIn))}`
    );
  } finally {
    await Promise.all(devices.map((d) => d.context.close()));
  }
}

const check = (ok, message) => {
  if (!ok) throw new Error(message);
};
/** Matched by case, so "Rice" isn't "price". */
const onScreen = (page, text) =>
  page
    .getByText(new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .filter({ visible: true })
    .first();
const shows = (page, text) => onScreen(page, text).waitFor({ timeout: 45000 });
const gone = (page, text) => onScreen(page, text).waitFor({ state: 'hidden', timeout: 45000 });
const tap = (page, name) => page.getByRole('button', { name, exact: true }).click();
const tryAgain = (page) => tap(page, 'Try again');
async function until(ok, what) {
  const end = Date.now() + 45000;
  while (!ok()) {
    check(Date.now() < end, `never: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
async function saved(relays, expected) {
  await until(() => relays.saves.length >= expected.length, `${expected.length} saves`);
  const got = JSON.stringify(relays.saves.map(namesIn));
  check(got === JSON.stringify(expected), `saved ${got}, expected ${JSON.stringify(expected)}`);
}
const idle = (page) => page.waitForTimeout(3000);

const add = async (page, name) => {
  await page.getByPlaceholder('Add an item...').fill(name);
  await page.getByPlaceholder('Add an item...').press('Enter');
};
const remove = (page, name) =>
  page
    .getByRole('listitem')
    .filter({ hasText: name })
    .getByRole('button', { name: 'Remove item' })
    .click();

const LOCKED = "A newer version of this list couldn't be unlocked";
const UNCONFIRMED = "Your changes to this list aren't saved yet";
const TWICE = 'changed somewhere else while it was saving';
const REFUSED = "Your signer didn't approve this save";
const AGAIN = 'your signer will ask you to approve this save again';
const MISSING = 'This list was deleted somewhere else';

const steps = [
  step('two devices: both changes are kept', async ({ page, relays, open }) => {
    const other = await open();
    await add(other.page, 'Garlic');
    await saved(relays, ['Salt, Rice, Garlic']);
    await add(page, 'Butter');
    await saved(relays, ['Salt, Rice, Garlic', 'Salt, Rice, Garlic, Butter']);
    await shows(page, 'Garlic');
  }),
  step('a stopped delete with an edit waiting', async ({ page, relays }) => {
    await add(page, 'Butter');
    relays.take(theirs(now - 100, [item('Beans')]));
    await tap(page, 'Delete list');
    await page.getByRole('dialog').getByRole('button', { name: 'Delete List' }).click();
    await shows(page, 'was changed somewhere else');
    await saved(relays, ['Salt, Rice, Beans, Butter']);
    await shows(page, 'Beans');
    check(relays.published === 0, 'something was deleted');
  }),
  step('second signer request', async ({ page, relays, signer, shot }) => {
    let approve;
    signer.onSign = async (n) => {
      if (n === 1) relays.take(theirs(now - 100, [item('Beans')]));
      else await new Promise((resolve) => (approve = resolve));
    };
    await add(page, 'Butter');
    await shows(page, AGAIN);
    await shows(page, 'Beans');
    await saved(relays, []);
    await shot(page);
    await until(() => approve, 'a second request');
    approve();
    await saved(relays, ['Salt, Rice, Beans, Butter']);
    await gone(page, AGAIN);
  }),
  step('changed twice, Try again', async ({ page, relays, signer }) => {
    signer.onSign = async (n) => {
      if (n <= 2) relays.take(theirs(now - 100 + n, [item(`Beans ${n}`)]));
    };
    await add(page, 'Butter');
    await shows(page, TWICE);
    await saved(relays, []);
    await tryAgain(page);
    await saved(relays, ['Salt, Rice, Beans 2, Butter']);
    await gone(page, TWICE);
  }),
  step('kept item', async ({ page, relays, shot }) => {
    relays.take(theirs(now - 100, [], { quantity: '3 kg' }));
    await remove(page, 'Rice');
    await shows(page, '“Rice” is still on this list');
    const size = await page.getByRole('button', { name: 'Dismiss' }).boundingBox();
    check(size.width >= 44 && size.height >= 44, `Dismiss is ${size.width} × ${size.height}`);
    await shot(page);
    await tap(page, 'Dismiss');
    await gone(page, '“Rice” is still');
    await saved(relays, []);
  }),
  step('locked, Try again', async ({ page, relays, signer, shot }) => {
    signer.declines = true;
    relays.take(theirs(now - 100, [item('Beans')]));
    await add(page, 'Butter');
    await shows(page, LOCKED);
    await saved(relays, []);
    await shot(page);
    signer.declines = false;
    await tryAgain(page);
    await saved(relays, ['Salt, Rice, Beans, Butter']);
    await gone(page, LOCKED);
  }),
  step('no answer, then the page with every list', async ({ page, relays, shot }) => {
    relays.silent = /./;
    await add(page, 'Butter');
    await shows(page, UNCONFIRMED);
    await page.getByRole('link', { name: 'All Lists' }).click();
    await shows(page, "“Party” has changes that aren't saved. Open it to see why.");
    await shot(page);
    relays.silent = null;
    await page.getByRole('link', { name: /Party/ }).first().click();
    await shows(page, 'Butter');
    await saved(relays, []);
    await tryAgain(page);
    await saved(relays, ['Salt, Rice, Butter']);
    await gone(page, UNCONFIRMED);
  }),
  step(
    'refused at the bottom of a long list',
    async ({ page, relays, signer, shot }) => {
      signer.onSign = async (n) => check(n > 1, 'User rejected the request');
      await page.locator('#app-scroll').evaluate((el) => el.scrollTo(0, el.scrollHeight));
      await page.getByRole('button', { name: 'Remove item' }).last().click();
      const notice = page.getByRole('alert').filter({ hasText: REFUSED });
      await notice.waitFor({ timeout: 45000 });
      const header = await page.locator('.header-blur').boundingBox();
      const at = (await notice.boundingBox()).y;
      const top = header.y + header.height;
      check(Math.abs(at - top) < 3, `notice at ${at}, header ends at ${top}`);
      await shot(page);
      await tryAgain(page);
      await until(() => relays.saves.length === 1, 'a save');
      await gone(page, REFUSED);
    },
    LONG
  ),
  step('deleted elsewhere, Keep this list', async ({ page, relays, shot }) => {
    relays.deletions.push(deletion(now - 100));
    await add(page, 'Butter');
    await shows(page, MISSING);
    await saved(relays, []);
    await shot(page);
    await tap(page, 'Keep this list');
    await saved(relays, ['Salt, Rice, Butter']);
    check(relays.saves[0].created_at > now - 100, 'dated before the deletion');
    await gone(page, MISSING);
  }),
  step('deleted elsewhere, Remove it', async ({ page, relays }) => {
    relays.deletions.push(deletion(now - 100));
    await add(page, 'Butter');
    await shows(page, MISSING);
    relays.stored = null;
    await tap(page, 'Remove it');
    await page.waitForURL(/grocery$/);
    await gone(page, 'Party');
    await idle(page);
    await saved(relays, []);
    check(relays.published === 0, 'a deletion was published');
  }),
  step('a relay that never answers: a tap goes on without it', async ({ page, relays }) => {
    relays.silent = /nos\.lol/;
    await add(page, 'Butter');
    await shows(page, UNCONFIRMED);
    await saved(relays, []);
    await tryAgain(page);
    await saved(relays, ['Salt, Rice, Butter']);
    await gone(page, UNCONFIRMED);
  }),
  step('a reload warns only while something is unsaved', async ({ page, relays }) => {
    const asked = [];
    page.on('dialog', (d) => {
      asked.push(d.type());
      return d.accept();
    });
    await page.reload();
    await shows(page, 'Rice');
    check(asked.length === 0, 'warned with nothing unsaved');
    relays.silent = /./;
    await add(page, 'Butter');
    await shows(page, UNCONFIRMED);
    relays.silent = null;
    await page.reload();
    check(asked.join() === 'beforeunload', `asked: ${asked.join() || 'nothing'}`);
    await shows(page, 'Rice');
  })
];
await Promise.all(steps);

await browser.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
