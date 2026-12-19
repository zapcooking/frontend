// Browser check: deleting grocery lists looks for newer versions first, saved on
// another device, and deletes all of the chosen lists or none.
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/grocery-delete/demo.mjs
//   # another host: QA_URL=https://…   screenshots: SHOTS=/some/folder   BROWSER=webkit: Safari's engine
//
// Signs in with a key made for the run, held by a pretend extension. Every relay
// is faked in the browser, so nothing is published.
import { finalizeEvent, generateSecretKey, getPublicKey, nip44 } from 'nostr-tools';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const secret = generateSecretKey();
const me = getPublicKey(secret);
const key = nip44.getConversationKey(secret, me);
const T0 = Math.floor(Date.now() / 1000) - 5000;

const dTag = (event) => event.tags.find((t) => t[0] === 'd')?.[1];
const list = (id, title, at, food = 'Flour') =>
  finalizeEvent(
    {
      kind: 30078,
      created_at: at,
      tags: [['d', `grocery-${id}`]],
      content: nip44.encrypt(
        JSON.stringify({
          id,
          title,
          items: [
            { id: 'i1', name: food, quantity: '', category: 'other', checked: false, addedAt: at }
          ],
          recipeLinks: [],
          createdAt: at,
          updatedAt: at
        }),
        key
      )
    },
    secret
  );

const browser = await playwright[process.env.BROWSER || 'chromium'].launch({
  executablePath: process.env.CHROME_PATH || undefined
});
let failed = 0;

async function step(name, run) {
  const relays = {
    stored: [
      list('party', 'Party', T0),
      list('shop', 'Weekly shop', T0 + 50),
      list('camp', 'Camping', T0 - 50)
    ],
    /** Which relays connect but never answer about lists. */
    silent: null,
    /** Ids of records the extension can't unlock. */
    locked: new Set(),
    deletions: [],
    put(event) {
      this.stored = [...this.stored.filter((e) => dTag(e) !== dTag(event)), event];
      return event;
    }
  };
  const signer = { refuses: false };
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 390, height: 844 },
    hasTouch: true
  });
  await context.exposeFunction('__qa', async (what, arg) => {
    if (what === 'encrypt') return nip44.encrypt(arg, key);
    if (what === 'sign') {
      if (arg.kind === 5 && signer.refuses) throw new Error('User rejected the request');
      return finalizeEvent(arg, secret);
    }
    const event = relays.stored.find((e) => e.content === arg);
    if (event && relays.locked.has(event.id)) throw new Error('User rejected the request');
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
        if (id.kind === 5 && !relays.deletions.some((e) => e.id === id.id)) {
          relays.deletions.push(id);
          // As real relays do: every version up to the deletion's date.
          const gone = id.tags.filter((t) => t[0] === 'a').map((t) => t[1].split(':')[2]);
          relays.stored = relays.stored.filter(
            (e) => !gone.includes(dTag(e)) || e.created_at > id.created_at
          );
        }
        if (id.kind === 30078) relays.put(id);
        return ws.send(JSON.stringify(['OK', id.id, true, '']));
      }
      if (type !== 'REQ') return;
      const asks = filters.filter((f) => f.kinds?.includes(30078));
      if (asks.length && relays.silent?.test(url)) return;
      for (const f of asks) {
        relays.stored
          .filter((e) => !f['#d'] || f['#d'].includes(dTag(e)))
          .filter((e) => e.created_at <= (f.until ?? Infinity))
          .forEach((e) => ws.send(JSON.stringify(['EVENT', id, e])));
      }
      ws.send(JSON.stringify(['EOSE', id]));
    });
  });
  const page = await context.newPage();
  const shot = async (label = name) => {
    if (!process.env.SHOTS) return;
    if (label === name) await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await page.screenshot({ path: `${process.env.SHOTS}/${label.replace(/\W+/g, '-')}.png` });
  };
  try {
    await page.goto(`${BASE}/my-kitchen/grocery`);
    await shows(page, 'Weekly shop');
    await run({ page, relays, signer, shot });
    console.log(`PASS ${name}`);
  } catch (e) {
    failed += 1;
    await shot(`FAILED ${name}`);
    console.log(`FAIL ${name}\n     ${String(e.message).split('\n').slice(0, 3).join(' ')}`);
  } finally {
    await context.close();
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
const select = (page, title) => page.getByRole('button', { name: title }).first().click();
const confirm = (page, name) => page.getByRole('dialog').getByRole('button', { name }).click();

/** Chooses Party and Weekly shop, and confirms. */
async function deleteTwo(page) {
  await tap(page, 'Edit');
  await select(page, 'Party');
  await select(page, 'Weekly shop');
  await tap(page, 'Delete');
  await confirm(page, 'Delete 2 Lists');
}
async function nothingDeleted(page, relays, selected = 2) {
  check(relays.deletions.length === 0, 'something was deleted');
  await shows(page, `${selected} ${selected === 1 ? 'list' : 'lists'} selected`);
}
async function deletedTwo(page, relays, at = T0 + 50) {
  await gone(page, 'Weekly shop');
  await shows(page, 'Camping');
  check(relays.deletions.length === 1, `${relays.deletions.length} deletions`);
  const [deletion] = relays.deletions;
  check(deletion.created_at === at, `dated ${deletion.created_at - T0} s after the start`);
  check(deletion.tags.filter((t) => t[0] === 'a').length === 2, 'not two lists');
}
const noRetry = async (page) =>
  check((await page.getByRole('button', { name: 'Try again' }).count()) === 0, 'Try again shows');

await Promise.all([
  step('two lists, one deletion', async ({ page, relays }) => {
    await deleteTwo(page);
    await deletedTwo(page, relays);
    await page.reload();
    await shows(page, 'Camping');
    check((await page.getByText('Party').count()) === 0, 'Party came back');
  }),
  step('changed somewhere else', async ({ page, relays, shot }) => {
    relays.put(list('party', 'Big party', T0 + 100, 'Cake'));
    await deleteTwo(page);
    await shows(page, '“Big party” was changed somewhere else.');
    await page.getByRole('button', { name: 'Deselect Big party' }).waitFor();
    await nothingDeleted(page, relays);
    await noRetry(page);
    await shot();
    await tap(page, 'Delete');
    await confirm(page, 'Delete 2 Lists');
    await deletedTwo(page, relays, T0 + 100);
  }),
  step('stopped for two reasons', async ({ page, relays, shot }) => {
    relays.put(list('party', 'Party', T0 + 100, 'Cake'));
    relays.locked.add(relays.put(list('shop', 'Weekly shop', T0 + 100)).id);
    await deleteTwo(page);
    await shows(page, '“Party” was changed somewhere else. “Weekly shop” has a newer version');
    await nothingDeleted(page, relays);
    await noRetry(page);
    await shot();
  }),
  step('locked, Try again shows what changed', async ({ page, relays, shot }) => {
    relays.locked.add(relays.put(list('shop', 'Big shop', T0 + 100)).id);
    await deleteTwo(page);
    await shows(page, '“Weekly shop” has a newer version');
    await nothingDeleted(page, relays);
    await shot();
    relays.locked.clear();
    await tryAgain(page);
    await shows(page, '“Big shop” was changed somewhere else.');
    await page.getByRole('button', { name: 'Deselect Big shop' }).waitFor();
    await nothingDeleted(page, relays);
    await noRetry(page);
  }),
  step('no answer, Try again', async ({ page, relays, shot }) => {
    relays.silent = /./;
    await deleteTwo(page);
    await shows(page, "your lists couldn't be checked");
    await nothingDeleted(page, relays);
    await shot();
    relays.silent = null;
    await tryAgain(page);
    await deletedTwo(page, relays);
  }),
  step('refused, Try again', async ({ page, relays, signer, shot }) => {
    signer.refuses = true;
    await deleteTwo(page);
    await shows(page, "your signer didn't approve it");
    await nothingDeleted(page, relays);
    await shot();
    signer.refuses = false;
    await tryAgain(page);
    await deletedTwo(page, relays);
  }),
  step('a new selection clears the notice', async ({ page, relays, signer }) => {
    signer.refuses = true;
    await deleteTwo(page);
    await shows(page, "your signer didn't approve it");
    await select(page, 'Camping');
    await gone(page, "your signer didn't approve it");
    await nothingDeleted(page, relays, 3);
  }),
  step('from the list itself', async ({ page, relays, shot }) => {
    await page.getByText('Party').first().click();
    await shows(page, 'Flour');
    relays.put(list('party', 'Party', T0 + 100, 'Cake'));
    await tap(page, 'Delete list');
    await confirm(page, 'Delete List');
    await shows(page, '“Party” was changed somewhere else.');
    await shows(page, 'Cake');
    check(relays.deletions.length === 0, 'something was deleted');
    await shot();
    await tap(page, 'Delete list');
    await confirm(page, 'Delete List');
    await page.waitForURL(/grocery$/);
    await shows(page, 'Weekly shop');
    check(relays.deletions[0].created_at === T0 + 100, 'wrong date');
  })
]);

await browser.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
