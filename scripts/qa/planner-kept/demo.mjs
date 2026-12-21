// Browser check (#1171): a planner change that wasn't sent before the page closed is
// back on the next visit and is sent once. Another account never gets it, and signing
// out offers to save it, asks before deleting it, and leaves nothing of it in storage.
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/planner-kept/demo.mjs
//   # another host: QA_URL=https://…   Safari's engine: BROWSER=webkit
//   # screenshots of the sign-out question: SHOTS=/some/folder   one step: ONLY='two tabs'
//
// Signs in with keys made for each step, held by a pretend extension. Every relay is
// faked in the browser, so nothing is published.
import { finalizeEvent, generateSecretKey, getPublicKey, nip44 } from 'nostr-tools';
import { goTo } from '../lib/goTo.mjs';
import { damageKept } from './damageKept.mjs';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const SIZES = { phone: { width: 390, height: 844 }, desktop: { width: 1280, height: 800 } };
const PLANNER = '/my-kitchen/planner';
const KEPT = 'zapcooking-kept-changes';
const check = (ok, message) => {
  if (!ok) throw new Error(message);
};
const same = (got, want, what) =>
  check(
    JSON.stringify(got) === JSON.stringify(want),
    `${what}: ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`
  );
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(test, what, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await test()) return;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await pause(50);
  }
}
const UNOPENED =
  "Some unsaved changes on this device couldn't be opened. Signing out deletes them.";
const tag = (event, name) => event.tags.find((t) => t[0] === name)?.[1];
const browser = await playwright[process.env.BROWSER || 'chromium'].launch({
  executablePath: process.env.CHROME_PATH || undefined
});

function account() {
  const secret = generateSecretKey();
  const pubkey = getPublicKey(secret);
  return { secret, pubkey, key: nip44.getConversationKey(secret, pubkey) };
}

async function setUp(size) {
  const anna = account();
  const ben = account();
  const who = { [anna.pubkey]: anna, [ben.pubkey]: ben };
  const t = {
    anna,
    ben,
    /** What relays do with a save: 'ok', 'refuse', or 'quiet' (takes it and never says so). */
    writes: 'ok',
    reads: 'ok',
    ms: 20,
    /** The signer doesn't answer until this is false. */
    holdSigner: false,
    held: [],
    /** Every request a signer got, with the account it was for. */
    asked: [],
    errors: []
  };
  const context = (t.context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: SIZES[size]
  }));
  await context.exposeFunction('__qa', async (what, pubkey, arg) => {
    t.asked.push({ what, pubkey, arg: typeof arg === 'string' ? arg : JSON.stringify(arg) });
    const { secret, key } = who[pubkey];
    if (what === 'decrypt') return nip44.decrypt(arg, key);
    if (what === 'encrypt') return nip44.encrypt(arg, key);
    while (t.holdSigner && arg.kind === 30078) await pause(20);
    return finalizeEvent(arg, secret);
  });
  await context.addInitScript(() => {
    const me = localStorage.getItem('qa_account');
    if (!me) return;
    window.nostr = {
      getPublicKey: async () => me,
      signEvent: ({ kind, created_at, tags, content }) =>
        window.__qa('sign', me, { kind, created_at, tags, content }),
      nip44: {
        encrypt: (_peer, text) => window.__qa('encrypt', me, text),
        decrypt: (_peer, text) => window.__qa('decrypt', me, text)
      }
    };
  });
  await context.route('**/api/**', (route) => route.fulfill({ status: 503, json: {} }));
  await context.route('**/qa-blank', (route) =>
    route.fulfill({ contentType: 'text/html', body: 'blank' })
  );
  await context.routeWebSocket(/.*/, (ws) => {
    const send = (message) =>
      setTimeout(() => {
        try {
          ws.send(JSON.stringify(message));
        } catch {
          // That page has closed.
        }
      }, t.ms);
    ws.onMessage((raw) => {
      const [type, id, ...filters] = JSON.parse(String(raw));
      if (type === 'EVENT') {
        const plan = id.kind === 30078;
        if (plan && t.writes === 'refuse') return send(['OK', id.id, false, 'blocked']);
        if (plan && !t.held.some((e) => e.id === id.id)) t.held.push(id);
        if (!plan || t.writes === 'ok') send(['OK', id.id, true, '']);
        return;
      }
      if (type !== 'REQ' || t.reads === 'silent') return;
      for (const f of filters) {
        for (const e of t.held) {
          if (f.kinds && !f.kinds.includes(e.kind)) continue;
          if (f.authors && !f.authors.includes(e.pubkey)) continue;
          if (f['#d'] && !f['#d'].includes(tag(e, 'd'))) continue;
          if (f['#a'] && !f['#a'].includes(tag(e, 'a'))) continue;
          const newer = (o) =>
            o.kind === e.kind && o.pubkey === e.pubkey && tag(o, 'd') === tag(e, 'd');
          if (e.kind === 30078 && t.held.some((o) => newer(o) && o.created_at > e.created_at))
            continue;
          send(['EVENT', id, e]);
        }
      }
      send(['EOSE', id]);
    });
  });

  t.newPage = async () => {
    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    page.on('pageerror', (e) => t.errors.push(e.message));
    page.on('dialog', (d) => void d.accept().catch(() => {}));
    return page;
  };
  /** Closes every page at once, as when the browser is closed, and opens `path` as `who`. */
  t.visit = async (as = anna, path = PLANNER) => {
    const before = context.pages();
    const page = await t.newPage();
    await Promise.all(before.map((p) => p.close()));
    await goTo(page, `${BASE}/qa-blank`);
    await page.evaluate((pubkey) => {
      localStorage.setItem('qa_account', pubkey);
      localStorage.setItem('nostrcooking_loggedInPublicKey', pubkey);
      localStorage.setItem('nostrcooking_authMethod', 'nip07');
    }, as.pubkey);
    t.page = page;
    await goTo(page, `${BASE}${path}`);
    if (path === PLANNER) await t.ready(page);
    return page;
  };
  t.ready = (page) =>
    page
      .getByRole('button', { name: /^Monday Dinner/ })
      .first()
      .waitFor();
  t.meal = async (day, text, page = t.page) => {
    await page
      .getByRole('button', { name: new RegExp(`^${day} Dinner`) })
      .first()
      .click();
    await page.getByPlaceholder('e.g. Leftovers, Eating out…').fill(text);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
  };
  t.sees = (text, page = t.page) =>
    page.getByText(text, { exact: true }).filter({ visible: true }).first().waitFor();
  const newest = (by = anna) =>
    t.held
      .filter((e) => e.kind === 30078 && e.pubkey === by.pubkey)
      .sort((a, b) => b.created_at - a.created_at)[0];
  t.body = (by = anna) => newest(by) && JSON.parse(nip44.decrypt(newest(by).content, by.key));
  /** `{ mon: 'Soup' }`: the dinners on relays. */
  t.dinners = (by = anna) =>
    Object.fromEntries(
      Object.entries(t.body(by)?.days ?? {})
        .filter(([, d]) => d.slots?.dinner)
        .map(([day, d]) => [day, d.slots.dinner.text])
        .sort()
    );
  /** Did any relay ever get this? */
  t.everSent = (text) =>
    t.held.some((e) => e.kind === 30078 && nip44.decrypt(e.content, anna.key).includes(text));
  /**
   * Another tab has a change relays refused, the cook deletes it by signing out here,
   * and signs back in. Relays go on refusing. Resolves with that other tab.
   */
  t.deletedAndBack = async () => {
    await t.start();
    const other = await t.newPage();
    await goTo(other, `${BASE}${PLANNER}`);
    await t.sees('Cod', other);
    t.writes = 'refuse';
    await t.meal('Tuesday', 'Zucchinisoup', other);
    await t.keeps(1);
    await t.page.bringToFront();
    await t.logOut();
    await t.asks(ASK);
    await pause(700);
    await t.button('Delete and sign out').click();
    await t.nothingLeft('Zucchini');
    await goTo(t.page, `${BASE}/login`);
    await t.button('Use a Nostr extension').click();
    await until(
      () =>
        t.page
          .evaluate(() => !!localStorage.getItem('nostrcooking_loggedInPublicKey'))
          .catch(() => false),
      'signing back in'
    );
    return other;
  };
  /** Another device changes the week on relays. */
  t.elsewhere = (change) => {
    const body = t.body();
    change(body.days);
    const last = newest();
    t.held.push(
      finalizeEvent(
        {
          kind: 30078,
          created_at: last.created_at + 1,
          tags: last.tags,
          content: nip44.encrypt(JSON.stringify(body), anna.key)
        },
        anna.secret
      )
    );
  };
  /** Everything in this site's storage, as text, and how many kept copies and keys there are. */
  t.storage = () =>
    t.page.evaluate(async (KEPT) => {
      const all = [JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage })];
      const count = { copies: 0, keys: 0 };
      const ask = (request) =>
        new Promise((ok, no) => {
          request.onsuccess = () => ok(request.result);
          request.onerror = () => no(request.error);
        });
      const names = (await indexedDB.databases()).map((d) => d.name);
      for (const name of names) {
        const db = await ask(indexedDB.open(name));
        for (const store of db.objectStoreNames) {
          const rows = await ask(db.transaction(store).objectStore(store).getAll());
          if (name === KEPT) count[store] = rows.length;
          for (const row of rows) {
            all.push(
              JSON.stringify(row, (_k, v) =>
                v instanceof ArrayBuffer || ArrayBuffer.isView(v)
                  ? new TextDecoder('latin1').decode(v)
                  : v instanceof CryptoKey
                    ? `CryptoKey extractable=${v.extractable}`
                    : v
              )
            );
          }
        }
        db.close();
      }
      return { text: all.join('\n'), ...count };
    }, KEPT);
  t.kept = async () => {
    const { copies, keys } = await t.storage();
    return { copies, keys };
  };
  t.keeps = (copies) =>
    until(async () => (await t.storage()).copies === copies, `${copies} kept copies`);
  t.logOut = async (page = t.page) => {
    const out = page.getByRole('button', { name: 'Log out' });
    // The menu is still open after "Stay signed in".
    if (!(await out.isVisible())) {
      await page.getByRole('button', { name: 'Open user menu' }).first().click();
    }
    await out.click();
  };
  t.button = (name) => t.page.getByRole('button', { name, exact: true });
  t.question = () => t.page.locator('dialog [role=status]');
  t.asks = (text) =>
    until(
      async () =>
        (await t
          .question()
          .textContent({ timeout: 500 })
          .catch(() => '')) === text,
      `the question: ${text}`
    );
  t.signedOut = () =>
    until(
      () =>
        t.page
          .evaluate(() => !localStorage.getItem('nostrcooking_loggedInPublicKey'))
          .catch(() => false),
      'signing out'
    );
  /** The last step of signing out reloads the page. */
  t.nothingLeft = async (...texts) => {
    await t.signedOut();
    await until(async () => {
      const left = await t.storage().catch(() => null);
      return left && !left.copies && !left.keys;
    }, 'the copies and key going');
    await pause(1500);
    const left = await t.storage();
    same([left.copies, left.keys], [0, 0], 'kept copies and keys after signing out');
    for (const text of texts) check(!left.text.includes(text), `"${text}" is still in storage`);
  };
  /** An unsent post that has been given up on. */
  t.unsentPosts = (count) =>
    t.page.evaluate(
      ([pubkey, count]) =>
        new Promise((ok, no) => {
          const open = indexedDB.open('zapcooking-publish-queue');
          open.onerror = () => no(open.error);
          open.onsuccess = () => {
            const tx = open.result.transaction('pendingPublishes', 'readwrite');
            for (let i = 0; i < count; i++) {
              tx.objectStore('pendingPublishes').put({
                id: `qa-${i}`,
                pubkey,
                eventData: {
                  kind: 1,
                  content: `post ${i}`,
                  tags: [],
                  created_at: Math.floor(Date.now() / 1000)
                },
                relayMode: 'all',
                createdAt: Date.now(),
                retryCount: 3,
                lastAttempt: Date.now(),
                lastError: 'refused',
                status: 'stopped',
                checked: true
              });
            }
            tx.oncomplete = () => (open.result.close(), ok());
            tx.onerror = () => no(tx.error);
          };
        }),
      [anna.pubkey, count]
    );
  /** The first visit, with Cod on Monday saved. */
  t.start = async () => {
    await t.visit();
    await t.meal('Monday', 'Cod');
    await until(() => t.dinners().mon === 'Cod', 'the first save');
    await t.keeps(0);
  };
  return t;
}

const savedAll = async (t, dinners) => {
  await until(
    () => JSON.stringify(t.dinners()) === JSON.stringify(dinners),
    JSON.stringify(dinners)
  );
  await t.keeps(0);
};
const ASK =
  "Some changes to your meal plan aren't saved yet. Signing out now deletes them from this device.";
const FAILED =
  "Some changes to your meal plan still aren't saved. Try again, or stay signed in and open My Kitchen to see why. Signing out now deletes them from this device.";

/** Closing at each point of a save. `close` gets there; the page is then closed. */
const closings = {
  'just after the edit': async (t) => {
    await t.keeps(1);
    same(t.held.length, 1, 'saves before closing');
  },
  'while relays are being checked': async (t) => {
    t.reads = 'silent';
    await pause(2600);
  },
  'while the signer is asked': async (t) => {
    t.holdSigner = true;
    await until(() => t.asked.filter((a) => a.what === 'sign').length >= 2, 'the signer');
  },
  'after relays refused it': async (t) => {
    t.writes = 'refuse';
    await t.page.locator('#planner-save-notice').waitFor();
  },
  'after a relay took it without saying so': async (t) => {
    t.writes = 'quiet';
    await until(() => t.held.length === 2, 'the save');
  }
};

const steps = {
  ...Object.fromEntries(
    Object.entries(closings).map(([when, getThere]) => [
      `closed ${when}: back, and sent once`,
      async (t) => {
        await t.start();
        await t.meal('Tuesday', 'Soup');
        await getThere(t);
        await t.keeps(1);
        Object.assign(t, { reads: 'ok', writes: 'ok', holdSigner: false, ms: 400 });
        const before = t.held.length;
        await t.visit();
        await t.sees('Soup');
        if (before === 1) await t.sees('Saving… Keep Zap Cooking open.');
        await savedAll(t, { mon: 'Cod', tue: 'Soup' });
        same(t.held.length, 2, 'saves');
        t.ms = 20;
        await t.visit();
        await t.sees('Soup');
        await pause(3000);
        same(t.held.length, 2, 'saves after another visit');
      }
    ])
  ),
  'reloaded, not closed: back, and sent once': async (t) => {
    await t.start();
    await t.meal('Tuesday', 'Soup');
    await t.keeps(1);
    await t.page.reload();
    await t.sees('Soup');
    await savedAll(t, { mon: 'Cod', tue: 'Soup' });
    same(t.held.length, 2, 'saves');
  },
  'from another section of My Kitchen: sent from there': async (t) => {
    await t.start();
    await t.meal('Tuesday', 'Soup');
    await t.keeps(1);
    t.ms = 300;
    await t.visit(t.anna, '/my-kitchen/pantry');
    await t.sees('Saving meal plan… Keep Zap Cooking open.');
    await savedAll(t, { mon: 'Cod', tue: 'Soup' });
  },
  'changed elsewhere meanwhile: other meals are both kept': async (t) => {
    await t.start();
    await t.meal('Tuesday', 'Soup');
    await t.keeps(1);
    t.elsewhere((days) => (days.wed = { slots: { dinner: { type: 'text', text: 'Rice' } } }));
    await t.visit();
    await savedAll(t, { mon: 'Cod', tue: 'Soup', wed: 'Rice' });
  },
  'the same meal changed elsewhere: the cook chooses first': async (t) => {
    await t.start();
    await t.meal('Monday', 'Soup');
    await t.keeps(1);
    t.elsewhere((days) => (days.mon.slots.dinner.text = 'Curry'));
    await t.visit();
    await t.button('Keep mine').waitFor();
    same(t.held.length, 2, 'saves before choosing');
    await t.keeps(1);
    await t.button('Keep mine').click();
    await savedAll(t, { mon: 'Soup' });
  },
  'deleted elsewhere meanwhile: only the change comes back': async (t) => {
    await t.start();
    await t.meal('Tuesday', 'Soup');
    await t.keeps(1);
    const [last] = t.held;
    t.held.push(
      finalizeEvent(
        {
          kind: 5,
          created_at: last.created_at + 1,
          tags: [['a', `30078:${t.anna.pubkey}:${tag(last, 'd')}`]],
          content: ''
        },
        t.anna.secret
      )
    );
    await t.visit();
    await savedAll(t, { tue: 'Soup' });
  },
  'what is stored: no plan text, and a key that cannot be exported': async (t) => {
    await t.start();
    await t.meal('Tuesday', 'Zucchinisoup');
    await t.keeps(1);
    const { text } = await t.storage();
    check(!text.includes('Zucchini'), 'the meal is readable in storage');
    check(
      !/20\d\d-W\d\d/.test(
        text
          .split('\n')
          .filter((l) => l.includes('keyId'))
          .join()
      ),
      'week'
    );
    check(text.includes('CryptoKey extractable=false'), 'no protected key');
  },
  'the account changes without a logout: kept for the first, unseen by the second': async (t) => {
    await t.start();
    await t.meal('Tuesday', 'Soup');
    await t.keeps(1);
    const asked = t.asked.length;
    await t.visit(t.ben);
    await t.meal('Friday', 'Pie');
    await until(() => t.dinners(t.ben).fri === 'Pie', "Ben's save");
    await pause(2500);
    check((await t.page.getByText('Soup').count()) === 0, "Ben sees Anna's meal");
    check(
      t.asked.slice(asked).every((a) => a.pubkey === t.ben.pubkey && !/Soup|Cod/.test(a.arg)),
      "Ben's signer got Anna's plan"
    );
    same(t.dinners(), { mon: 'Cod' }, "Anna's plan on relays");
    // No question for Ben, and Anna's stays.
    await t.logOut();
    await t.signedOut();
    await pause(1500);
    same(await t.kept(), { copies: 1, keys: 1 }, 'kept after Ben signs out');
    await t.visit(t.anna);
    await savedAll(t, { mon: 'Cod', tue: 'Soup' });
  },
  'two tabs change the same week, and both close: both are sent': async (t) => {
    await t.start();
    const other = await t.newPage();
    await goTo(other, `${BASE}${PLANNER}`);
    await t.sees('Cod', other);
    t.reads = 'silent';
    await t.meal('Tuesday', 'Soup');
    await t.meal('Wednesday', 'Rice', other);
    await t.keeps(2);
    t.reads = 'ok';
    await t.visit();
    await savedAll(t, { mon: 'Cod', tue: 'Soup', wed: 'Rice' });
  },
  'storage blocked: saves work as before': async (t) => {
    await t.context.addInitScript((KEPT) => {
      const open = IDBFactory.prototype.open;
      IDBFactory.prototype.open = function (name, ...rest) {
        if (name === KEPT) throw new DOMException('blocked', 'SecurityError');
        return open.call(this, name, ...rest);
      };
    }, KEPT);
    await t.visit();
    await t.meal('Monday', 'Cod');
    await until(() => t.dinners().mon === 'Cod', 'the save');
    // Nothing can be read, so there may be something: it asks, and still signs out.
    await t.logOut();
    await t.asks(UNOPENED);
    await pause(700);
    await t.button('Delete and sign out').click();
    await t.signedOut();
  },
  'sign out, nothing unsaved: no question, and nothing left': async (t) => {
    await t.start();
    await t.logOut();
    await t.nothingLeft();
  },
  'sign out: save and sign out': async (t, shot) => {
    await t.start();
    t.reads = 'silent';
    await t.meal('Tuesday', 'Zucchinisoup');
    await t.keeps(1);
    await t.logOut();
    await t.asks(ASK);
    const focused = await t.page.evaluate(() => document.activeElement?.textContent.trim());
    check(!/Delete/.test(focused), `focus is on "${focused}"`);
    await shot('1 unsaved changes');
    Object.assign(t, { reads: 'ok', holdSigner: true });
    await t.button('Save and sign out').click();
    await t.asks('Saving… Keep Zap Cooking open.');
    await pause(300);
    await shot('3 saving');
    same(
      await t.page.evaluate(() => document.activeElement?.textContent.trim()),
      'Stay signed in',
      'focus while saving'
    );
    t.holdSigner = false;
    await t.nothingLeft('Zucchini');
    same(t.dinners(), { mon: 'Cod', tue: 'Zucchinisoup' }, 'on relays');
  },
  'sign out: a second tap on Save deletes nothing': async (t) => {
    await t.start();
    t.holdSigner = true;
    await t.meal('Tuesday', 'Soup');
    await t.keeps(1);
    await t.logOut();
    await t.asks(ASK);
    await pause(1000);
    const box = await t.button('Save and sign out').boundingBox();
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    await t.page.mouse.click(x, y);
    await t.asks('Saving… Keep Zap Cooking open.');
    // Everywhere a finger could be, over all the buttons.
    for (const dy of [-40, 0, 40, 80, 120]) await t.page.mouse.click(x, y + dy, { delay: 0 });
    await pause(1000);
    same(await t.kept(), { copies: 1, keys: 1 }, 'kept');
    check(
      await t.page.evaluate(() => !!localStorage.getItem('nostrcooking_loggedInPublicKey')),
      'signed out'
    );
    t.holdSigner = false;
    await savedAll(t, { mon: 'Cod', tue: 'Soup' });
  },
  'sign out from Settings, with a change from an earlier visit': async (t) => {
    await t.start();
    await t.meal('Tuesday', 'Soup');
    await t.keeps(1);
    await t.visit(t.anna, '/settings#security');
    // The first opens the confirmation, whose own button comes last.
    await until(async () => {
      const buttons = t.button('Disconnect');
      if ((await buttons.count()) < 2) await buttons.first().click();
      return (await buttons.count()) > 1;
    }, 'the confirmation');
    await t.button('Disconnect').last().click();
    await t.asks(ASK);
    same(t.held.length, 1, 'saves before the answer');
    await t.button('Save and sign out').click();
    await t.nothingLeft();
    same(t.dinners(), { mon: 'Cod', tue: 'Soup' }, 'on relays');
  },
  "sign out: some can't be saved, then stay, then delete": async (t, shot) => {
    await t.start();
    t.writes = 'refuse';
    await t.meal('Tuesday', 'Zucchinisoup');
    await t.keeps(1);
    await t.logOut();
    await t.asks(ASK);
    await t.button('Save and sign out').click();
    await t.asks(FAILED);
    await pause(300);
    await shot('4 not saved');
    await t.button('Stay signed in').click();
    await t.question().waitFor({ state: 'detached' });
    same((await t.kept()).copies, 1, 'kept after staying');
    await t.page.reload();
    await t.sees('Zucchinisoup');
    await t.logOut();
    await t.asks(ASK);
    await t.button('Delete and sign out').click();
    await t.nothingLeft('Zucchini');
    same(t.dinners(), { mon: 'Cod' }, 'on relays');
  },
  'sign out: deleting while the signer is asked': async (t) => {
    await t.start();
    t.holdSigner = true;
    await t.meal('Tuesday', 'Zucchinisoup');
    await t.keeps(1);
    await t.logOut();
    await t.asks(ASK);
    await t.button('Save and sign out').click();
    await t.asks('Saving… Keep Zap Cooking open.');
    const signs = () => t.asked.filter((a) => a.what === 'sign' && /mealplan/.test(a.arg)).length;
    await until(() => signs() === 2, 'the signer being asked');
    const asked = t.asked.length;
    await t.button('Delete and sign out').click();
    t.holdSigner = false;
    await t.nothingLeft('Zucchini');
    same(
      t.asked.slice(asked).filter((a) => a.what !== 'decrypt'),
      [],
      'signer requests after deleting'
    );
    same(t.dinners(), { mon: 'Cod' }, 'on relays');
  },
  'sign out: another open tab cannot put it back': async (t) => {
    await t.start();
    const other = await t.newPage();
    await goTo(other, `${BASE}${PLANNER}`);
    await t.sees('Cod', other);
    t.reads = 'silent';
    await t.meal('Wednesday', 'Zucchinirice', other);
    await t.keeps(1);
    await t.page.bringToFront();
    await t.logOut();
    await t.asks(ASK);
    await t.button('Delete and sign out').click();
    await t.signedOut();
    t.reads = 'ok';
    // Changed after that, so it's not what the cook deleted.
    await t.meal('Thursday', 'Zucchinipie', other);
    await pause(8000);
    await t.nothingLeft('Zucchini');
    same(t.dinners(), { mon: 'Cod', thu: 'Zucchinipie' }, 'on relays');
    check(!t.everSent('Zucchinirice'), 'the deleted change was sent');
  },
  'deleted, signed back in, then changed in another window beside it: only that is sent': async (
    t
  ) => {
    const other = await t.deletedAndBack();
    // Never hidden and never focused, and too soon for its next try.
    await t.meal('Thursday', 'Pie', other);
    await other.getByText('Zucchinisoup').waitFor({ state: 'detached', timeout: 1500 });
    await t.sees('Pie', other);
    await t.keeps(1);
    t.writes = 'ok';
    await until(() => t.dinners().thu === 'Pie', 'the new change');
    await t.keeps(0);
    await pause(3000);
    same(t.dinners(), { mon: 'Cod', thu: 'Pie' }, 'on relays');
    check(!t.everSent('Zucchinisoup'), 'the deleted change was sent');
  },
  'deleted, signed back in, then back to another tab: gone before it can be changed': async (t) => {
    const other = await t.deletedAndBack();
    await other.evaluate(() => window.dispatchEvent(new Event('focus')));
    await other.getByText('Zucchinisoup').waitFor({ state: 'detached', timeout: 1500 });
    await t.sees('Cod', other);
    t.writes = 'ok';
    await pause(8000);
    same(t.dinners(), { mon: 'Cod' }, 'on relays');
    check(!t.everSent('Zucchinisoup'), 'the deleted change was sent');
    await t.meal('Thursday', 'Pie', other);
    await until(() => t.dinners().thu === 'Pie', 'a new change');
    same(t.dinners(), { mon: 'Cod', thu: 'Pie' }, 'on relays');
  },
  'sign out: deleting, with a tab opened since the change': async (t) => {
    await t.start();
    t.writes = 'refuse';
    await t.meal('Tuesday', 'Zucchinisoup');
    await t.keeps(1);
    const other = await t.newPage();
    await goTo(other, `${BASE}${PLANNER}`);
    await t.sees('Cod', other);
    await pause(1000);
    await t.page.bringToFront();
    await t.logOut();
    await t.asks(ASK);
    await pause(700);
    const asked = t.asked.length;
    // Not sooner: the planner tries again by itself, and would save it.
    t.writes = 'ok';
    await t.button('Delete and sign out').click();
    await t.nothingLeft('Zucchini');
    await pause(3000);
    same(
      t.asked.slice(asked).filter((a) => a.what !== 'decrypt'),
      [],
      'signer requests after deleting'
    );
    same(t.dinners(), { mon: 'Cod' }, 'on relays');
  },
  'sign out: posts unsent too': async (t, shot) => {
    await t.start();
    await t.unsentPosts(2);
    t.reads = 'silent';
    await t.meal('Tuesday', 'Soup');
    await t.keeps(1);
    await t.logOut();
    await t.asks(
      `You have 2 unsent items, and some changes to your meal plan aren't saved yet. Signing out now deletes all of these from this device.`
    );
    await pause(300);
    await shot('2 unsaved changes and posts');
    t.reads = 'ok';
    t.writes = 'refuse';
    await t.button('Save changes').click();
    await t.asks(
      `You have 2 unsent items, and some changes to your meal plan still aren't saved. Try again, or stay signed in and open My Kitchen to see why. Signing out now deletes all of these from this device.`
    );
    await pause(300);
    await shot('5 not saved, and posts');
    t.writes = 'ok';
    await t.button('Try again').click();
    await t.asks(
      'Your changes are saved. You have 2 unsent items. Signing out deletes them from this device.'
    );
    await pause(300);
    await shot('6 saved, posts left');
    await t.button('Sign out').click();
    await t.nothingLeft();
    same(t.dinners(), { mon: 'Cod', tue: 'Soup' }, 'on relays');
  },
  'sign out: saved before a button is picked': async (t, shot) => {
    await t.start();
    t.holdSigner = true;
    await t.meal('Tuesday', 'Soup');
    await t.keeps(1);
    await t.logOut();
    await t.asks(ASK);
    t.holdSigner = false;
    await t.asks('Your changes are saved.');
    await pause(300);
    await shot('7 saved by itself');
    await t.button('Sign out').click();
    await t.nothingLeft();
  },
  "sign out: a kept copy that can't be opened": async (t, shot) => {
    await t.start();
    await t.meal('Tuesday', 'Soup');
    await t.keeps(1);
    await t.visit(t.anna, '/qa-blank');
    await t.page.evaluate(damageKept, KEPT);
    await t.visit();
    await t.sees('Cod');
    await t.logOut();
    await t.asks(UNOPENED);
    await pause(300);
    await shot("8 can't be opened");
    await t.button('Stay signed in').click();
    await t.question().waitFor({ state: 'detached' });
    await t.unsentPosts(2);
    await t.logOut();
    await t.asks(
      `You have 2 unsent items, and some unsaved changes on this device couldn't be opened. Signing out now deletes all of these from this device.`
    );
    await pause(700);
    await shot("9 can't be opened, and posts");
    await t.button('Delete and sign out').click();
    await t.nothingLeft();
  }
};

const waiting = Object.entries(steps)
  .filter(([name]) => name.includes(process.env.ONLY || ''))
  .flatMap(([name, run]) => Object.keys(SIZES).map((size) => ({ name, run, size })));
let failed = 0;
const worker = async () => {
  for (let next; (next = waiting.shift());) {
    const { name, run, size } = next;
    let t;
    const shot = async (label) => {
      if (!process.env.SHOTS) return;
      // The question fades in.
      await t.page.evaluate(() =>
        Promise.allSettled(
          [...document.querySelectorAll('dialog')]
            .flatMap((dialog) => [dialog, ...dialog.querySelectorAll('*'), dialog.parentElement])
            .flatMap((node) => node.getAnimations())
            .filter((a) => Number.isFinite(a.effect.getComputedTiming().endTime))
            .map((a) => a.finished)
        )
      );
      await t.page.screenshot({
        path: `${process.env.SHOTS}/${`${size} ${label}`.replace(/\W+/g, '-')}.png`
      });
    };
    try {
      t = await setUp(size);
      await run(t, shot);
      check(!t.errors.length, `page errors: ${t.errors}`);
      console.log(`PASS ${size}: ${name}`);
    } catch (e) {
      failed += 1;
      if (t?.page) await shot(`FAILED ${name}`)?.catch(() => {});
      console.log(
        `FAIL ${size}: ${name}\n     ${String(e.message).split('\n').slice(0, 4).join(' ')}`
      );
    } finally {
      await t?.context.close();
    }
  }
};
await Promise.all(Array.from({ length: Number(process.env.AT_ONCE) || 3 }, worker));
await browser.close();
console.log(failed ? `${failed} failed` : 'All passed');
process.exit(failed ? 1 : 0);
