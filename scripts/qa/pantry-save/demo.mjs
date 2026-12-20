// Browser check: a pantry save looks for a newer pantry first, saved on another
// device, and puts the cook's changes on top of it.
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/pantry-save/demo.mjs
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
  normalizedName: name.toLowerCase(),
  createdAt: now - 900,
  updatedAt: now - 900,
  ...more
});
/** A pantry saved `at`, as another device would. */
const pantry = (at, items, schemaVersion = 1) =>
  finalizeEvent(
    {
      kind: 30078,
      created_at: at,
      tags: [['d', 'pantry']],
      content: nip44.encrypt(
        JSON.stringify({ schemaVersion, items, createdAt: at, updatedAt: at }),
        key
      )
    },
    secret
  );
const namesIn = (event) =>
  JSON.parse(nip44.decrypt(event.content, key))
    .items.map((i) => i.name)
    .join(', ');
const START = pantry(
  now - 500,
  ['Salt', 'Rice'].map((n) => item(n))
);
const LONG = pantry(
  now - 500,
  ['Rice', ...Array.from({ length: 60 }, (_, i) => `Food ${i}`)].map((n) => item(n))
);
const theirs = (at, more = [], rice = {}) =>
  pantry(at, [item('Salt'), item('Rice', rice), ...more]);

// BROWSER=webkit runs it in Safari's engine.
const browser = await playwright[process.env.BROWSER || 'chromium'].launch({
  executablePath: process.env.CHROME_PATH || undefined
});
let failed = 0;

const newRelays = (stored) => ({
  stored,
  /** Which relays connect but never answer about the pantry. */
  silent: null,
  saves: [],
  take(event) {
    if (event.created_at > this.stored.created_at) this.stored = event;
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
        if (id.kind === 30078 && !relays.saves.some((e) => e.id === id.id)) {
          relays.saves.push(id);
          relays.take(id);
        }
        return ws.send(JSON.stringify(['OK', id.id, true, '']));
      }
      if (type !== 'REQ') return;
      const asks = filters.filter((f) => f.kinds?.includes(30078));
      if (asks.length && relays.silent?.test(url)) return;
      if (asks.some((f) => !f['#d'] || f['#d'].includes('pantry'))) {
        ws.send(JSON.stringify(['EVENT', id, relays.stored]));
      }
      ws.send(JSON.stringify(['EOSE', id]));
    });
  });
  const page = await context.newPage();
  await page.goto(`${BASE}/my-kitchen/pantry`);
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
const shows = (page, text) =>
  page.getByText(text, { exact: false }).first().waitFor({ timeout: 45000 });
const gone = (page, text) =>
  page.getByText(text, { exact: false }).first().waitFor({ state: 'hidden', timeout: 45000 });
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

const LOCKED = "A newer version of your pantry couldn't be unlocked";
const UNCONFIRMED = "Your pantry changes aren't saved yet";
const NEWER_APP = 'changed in a newer version of Zap Cooking';
const TWICE = 'changed somewhere else while this was saving';
const REFUSED = "Your signer didn't approve this save";
const AGAIN = 'your signer will ask you to approve this save again';

const steps = [
  step('two devices: both changes are kept', async ({ page, relays, open }) => {
    const other = await open();
    await tap(other.page, 'Garlic');
    await saved(relays, ['Salt, Rice, Garlic']);
    await tap(page, 'Butter');
    await saved(relays, ['Salt, Rice, Garlic', 'Salt, Rice, Garlic, Butter']);
    await shows(page, 'Garlic');
  }),
  step('saving twice never asks to unlock our own save', async ({ page, relays, signer }) => {
    await tap(page, 'Butter');
    await saved(relays, ['Salt, Rice, Butter']);
    await tap(page, 'Garlic');
    await saved(relays, ['Salt, Rice, Butter', 'Salt, Rice, Butter, Garlic']);
    check(signer.unlocks === 1, `asked to unlock ${signer.unlocks} times`);
    check(signer.signs === 2, `asked to sign ${signer.signs} times`);
  }),
  step('newer app', async ({ page, relays, shot }) => {
    await tap(page, 'Butter');
    relays.take(pantry(now - 100, [item('Salt'), item('Beans')], 2));
    await shows(page, NEWER_APP);
    await shows(page, 'Butter');
    check(
      await page.getByPlaceholder(/^Add ingredient/).isDisabled(),
      'an item can still be added'
    );
    for (const name of ['Remove Butter', 'Edit Butter', 'Mark Butter as a staple']) {
      check(await page.getByRole('button', { name }).isDisabled(), `${name} still works`);
    }
    const staples = page.getByRole('button', { name: 'Garlic', exact: true });
    check((await staples.count()) === 0, 'a staple can still be added');
    await shot(page);
    await tap(page, 'Use the newer one');
    await shows(page, 'Beans');
    await gone(page, NEWER_APP);
    await idle(page);
    await saved(relays, []);
  }),
  step('second signer request', async ({ page, relays, signer, shot }) => {
    let approve;
    signer.onSign = async (n) => {
      if (n === 1) relays.take(theirs(now - 100, [item('Beans')]));
      else await new Promise((resolve) => (approve = resolve));
    };
    await tap(page, 'Butter');
    await shows(page, AGAIN);
    await shows(page, 'Beans');
    await saved(relays, []);
    await shot(page);
    await until(() => approve, 'a second request');
    approve();
    await saved(relays, ['Salt, Rice, Beans, Butter']);
    await gone(page, AGAIN);
  }),
  step('changed twice, Try again', async ({ page, relays, signer, shot }) => {
    signer.onSign = async (n) => {
      if (n <= 2) relays.take(theirs(now - 100 + n, [item(`Beans ${n}`)]));
    };
    await tap(page, 'Butter');
    await shows(page, TWICE);
    await saved(relays, []);
    await shot(page);
    await tryAgain(page);
    await saved(relays, ['Salt, Rice, Beans 2, Butter']);
    await gone(page, TWICE);
  }),
  step('kept item', async ({ page, relays, shot }) => {
    relays.take(theirs(now - 100, [], { quantity: 3, unit: 'kg' }));
    await page.getByRole('button', { name: 'Remove Rice' }).click();
    await tap(page, 'Butter');
    await shows(page, '“Rice” is still in your pantry');
    await saved(relays, ['Salt, Rice, Butter']);
    await shot(page);
    await page.getByRole('button', { name: 'Remove Rice' }).click();
    await saved(relays, ['Salt, Rice, Butter', 'Salt, Butter']);
    await gone(page, '“Rice” is still');
  }),
  step('kept item, dismissed', async ({ page, relays }) => {
    relays.take(theirs(now - 100, [item('Oil')], { quantity: 3, unit: 'kg' }));
    await page.getByRole('button', { name: 'Remove Rice' }).click();
    await shows(page, '“Rice” is still in your pantry');
    const size = await page.getByRole('button', { name: 'Dismiss' }).boundingBox();
    check(size.width >= 44 && size.height >= 44, `Dismiss is ${size.width} × ${size.height}`);
    await tap(page, 'Dismiss');
    await gone(page, '“Rice” is still');
    await shows(page, 'Oil');
    check(relays.saves.length === 0, 'dismissing saved something');
  }),
  step('locked, Try again', async ({ page, relays, signer, shot }) => {
    signer.declines = true;
    relays.take(theirs(now - 100, [item('Beans')]));
    await tap(page, 'Butter');
    await shows(page, LOCKED);
    await saved(relays, []);
    await shot(page);
    signer.declines = false;
    await tryAgain(page);
    await saved(relays, ['Salt, Rice, Beans, Butter']);
    await gone(page, LOCKED);
  }),
  step('no answer, then around the app, Try again', async ({ page, relays, shot }) => {
    relays.silent = /./;
    await tap(page, 'Butter');
    await shows(page, UNCONFIRMED);
    await shot(page);
    await page.locator('a[href="/my-kitchen/planner"]').first().click();
    await page.waitForURL(/planner/);
    await page.locator('a[href="/my-kitchen/pantry"]').first().click();
    await shows(page, UNCONFIRMED);
    await shows(page, 'Butter');
    await saved(relays, []);
    relays.silent = null;
    await tryAgain(page);
    await saved(relays, ['Salt, Rice, Butter']);
    await gone(page, UNCONFIRMED);
  }),
  step(
    'a refused signature keeps the change, Try again',
    async ({ page, relays, signer, shot }) => {
      signer.onSign = async (n) => check(n > 1, 'User rejected the request');
      await tap(page, 'Butter');
      await shows(page, REFUSED);
      await saved(relays, []);
      await shot(page);
      await tryAgain(page);
      await saved(relays, ['Salt, Rice, Butter']);
      await gone(page, REFUSED);
    }
  ),
  step(
    'refused at the bottom of a long pantry',
    async ({ page, signer, relays, shot }) => {
      signer.onSign = async () => check(false, 'User rejected the request');
      const scroller = page.locator('#app-scroll');
      const notice = page.getByRole('alert').filter({ hasText: REFUSED });
      const name = page.getByLabel('Edit ingredient name');
      await scroller.evaluate((el) => el.scrollTo(0, el.scrollHeight));
      await page
        .getByRole('button', { name: /^Remove / })
        .last()
        .click();
      await notice.waitFor({ timeout: 45000 });
      const header = await page.locator('.header-blur').boundingBox();
      const top = header.y + header.height;
      const at = (await notice.boundingBox()).y;
      check(Math.abs(at - top) < 3, `notice at ${at}, header ends at ${top}`);
      await shot(page);

      // An item just under the notice, then the phone's keyboard takes half the screen.
      const edit = page.getByRole('button', { name: 'Edit Food 40' });
      await edit.evaluate((el, y) => {
        const by = el.getBoundingClientRect().top - y;
        document.getElementById('app-scroll').scrollBy({ top: by, behavior: 'instant' });
      }, at + 10);
      await edit.evaluate((el) => el.click());
      await page.setViewportSize({ width: 390, height: 460 });
      await page.waitForFunction(() => {
        const alert = document.querySelector('.notices')?.getBoundingClientRect();
        const typing = document.activeElement?.getBoundingClientRect();
        return alert && typing && typing.top >= alert.bottom && typing.bottom <= innerHeight;
      });
      check(await name.isVisible(), 'the item is not being edited');
      await shot(page, 'editing with the keyboard open');
      check(relays.saves.length === 0, 'saved');
    },
    LONG
  ),
  step('a relay that never answers: a tap goes on without it', async ({ page, relays }) => {
    relays.silent = /nos\.lol/;
    await tap(page, 'Butter');
    await shows(page, UNCONFIRMED);
    await saved(relays, []);
    await tryAgain(page);
    await saved(relays, ['Salt, Rice, Butter']);
    await gone(page, UNCONFIRMED);
    await tap(page, 'Garlic');
    await saved(relays, ['Salt, Rice, Butter', 'Salt, Rice, Butter, Garlic']);
    relays.silent = /relay\.nostr\.net/;
    await tap(page, 'Black Pepper');
    await shows(page, UNCONFIRMED);
    check(relays.saves.length === 2, 'saved without a relay the cook was not told about');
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
    await tap(page, 'Butter');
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
