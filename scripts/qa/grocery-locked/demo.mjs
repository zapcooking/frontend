// Browser check: a browser extension that arrives after the page, and grocery
// lists the signer can't unlock, or the cook declines to. None may look like "you
// have no lists", and Add Week must not make a second list for a week that may
// already have one. After a decline, only Try again or Retry asks the cook again.
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/grocery-locked/demo.mjs
//   # another host: QA_URL=https://…   screenshots: SHOTS=/some/folder
//
// Signs in with a key made for the run, through a made-up extension; the key
// never reaches the page. Every relay is faked in the browser, so nothing is
// published.
import { getISOWeek, getISOWeekYear } from 'date-fns';
import { finalizeEvent, generateSecretKey, getPublicKey, nip44 } from 'nostr-tools';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const secret = generateSecretKey();
const me = getPublicKey(secret);
const key = nip44.getConversationKey(secret, me);
const at = Math.floor(Date.now() / 1000) - 500;

const weekOf = (date) => `${getISOWeekYear(date)}-W${String(getISOWeek(date)).padStart(2, '0')}`;
const THIS = weekOf(new Date());
const COD = `30023:${'c'.repeat(64)}:cod`;
const dTag = (event) => event.tags.find((t) => t[0] === 'd')?.[1];
const own = (d, payload) =>
  finalizeEvent(
    {
      kind: 30078,
      created_at: at,
      tags: [['d', d]],
      content: nip44.encrypt(JSON.stringify({ createdAt: at, updatedAt: at, ...payload }), key)
    },
    secret
  );
const read = (event) => JSON.parse(nip44.decrypt(event.content, key));
const plan = (week, note) =>
  own(`mealplan-${week}`, {
    schemaVersion: 1,
    week,
    days: { mon: { slots: { dinner: { type: 'recipe', a: COD, title: 'Baked Cod' } } } },
    notes: note
  });
const groceries = own('grocery-qa', {
  id: 'qa',
  title: 'This week',
  sourceWeekId: THIS,
  items: [
    {
      id: 'i1',
      name: 'Harissa',
      quantity: '2 tbsp',
      normalizedName: 'harissa',
      category: 'other',
      checked: false,
      addedAt: at,
      origin: 'recipe',
      recipeId: COD,
      sources: [
        {
          recipeId: COD,
          recipeTitle: 'Baked Cod',
          occurrenceId: 'mon:dinner',
          quantity: '2 tbsp',
          originalName: 'harissa'
        }
      ]
    },
    {
      id: 'i2',
      name: 'Coffee',
      quantity: '1 bag',
      category: 'beverages',
      checked: false,
      addedAt: at,
      origin: 'manual'
    }
  ]
});
const everything = [plan(THIS, 'Use the freezer'), groceries];
const browser = await playwright.chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined
});
let failed = 0;

/**
 * `arrives`: milliseconds until the extension appears, null for never.
 * `locks`: records (by d tag) the extension can't unlock.
 * `declines`: records the cook declines to unlock when the extension asks.
 */
async function step(name, { arrives = 0, locks = [], declines = [], signIn = 'nip07' }, run) {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 390, height: 844 },
    hasTouch: true
  });
  const relays = {
    stored: [...everything],
    silent: false,
    refused: 0,
    locks: new Set(locks),
    declines: new Set(declines),
    /** Every record the extension was asked to unlock, in order. */
    asked: [],
    saves: new Map()
  };
  await context.exposeFunction('__qa', (what, arg) => {
    if (what === 'encrypt') return nip44.encrypt(arg, key);
    if (what === 'sign') return finalizeEvent(arg, secret);
    const event = relays.stored.find((e) => e.content === arg);
    if (event) relays.asked.push(dTag(event));
    if (event && relays.declines.has(dTag(event))) throw new Error('User rejected the request');
    if (event && relays.locks.has(dTag(event))) {
      relays.refused += 1;
      throw new Error('could not decrypt');
    }
    return nip44.decrypt(arg, key);
  });
  await context.addInitScript(
    ([pubkey, delay, privateKey]) => {
      localStorage.setItem('nostrcooking_loggedInPublicKey', pubkey);
      if (privateKey) return localStorage.setItem('nostrcooking_privateKey', privateKey);
      const appear = () => {
        window.nostr = {
          getPublicKey: async () => pubkey,
          signEvent: async ({ kind, created_at, tags, content }) =>
            window.__qa('sign', { kind, created_at, tags, content }),
          nip44: {
            encrypt: async (_peer, text) => window.__qa('encrypt', text),
            decrypt: async (_peer, text) => window.__qa('decrypt', text)
          }
        };
      };
      if (delay === 0) appear();
      else if (delay !== null) setTimeout(appear, delay);
    },
    [me, arrives, signIn === 'key' ? Buffer.from(secret).toString('hex') : null]
  );
  await context.route('**/api/**', (route) => route.fulfill({ status: 503, json: {} }));
  await context.routeWebSocket(/.*/, (ws) => {
    ws.onMessage((raw) => {
      const [type, id, ...filters] = JSON.parse(String(raw));
      if (type === 'EVENT') {
        if (id.kind === 30078) {
          relays.saves.set(id.id, id);
          relays.stored = [...relays.stored.filter((e) => dTag(e) !== dTag(id)), id];
        }
        return ws.send(JSON.stringify(['OK', id.id, true, '']));
      }
      if (type !== 'REQ') return;
      if (relays.silent && filters.some((f) => f.kinds?.includes(30078))) return;
      for (const f of filters) {
        relays.stored
          .filter((e) => f.kinds?.includes(e.kind) && f.authors?.includes(e.pubkey))
          .filter((e) => !f['#d'] || f['#d'].includes(dTag(e)))
          .filter((e) => e.created_at <= (f.until ?? Infinity))
          .forEach((e) => ws.send(JSON.stringify(['EVENT', id, e])));
      }
      ws.send(JSON.stringify(['EOSE', id]));
    });
  });
  const page = await context.newPage();
  const lists = () => [...new Set(relays.stored.map(dTag).filter((d) => d.startsWith('grocery-')))];
  const shot = (label = '') =>
    process.env.SHOTS &&
    page.screenshot({
      path: `${process.env.SHOTS}/${`${name} ${label}`.trim().replace(/\W+/g, '-')}.png`
    });
  try {
    await run({ page, relays, lists, shot });
    console.log(`PASS ${name}`);
  } catch (e) {
    failed += 1;
    await shot('FAILED');
    console.log(`FAIL ${name}\n     ${String(e.message).split('\n').slice(0, 3).join(' ')}`);
  } finally {
    await context.close();
  }
}

const check = (ok, message) => {
  if (!ok) throw new Error(message);
};
const shows = (page, text) => page.getByText(text).first().waitFor({ timeout: 30000 });
const hidden = async (page, text) =>
  check(!(await page.getByText(text).count()), `"${text}" is showing`);
const EMPTY = 'Your grocery list is empty';
const tryAgain = (page) => page.getByRole('button', { name: 'Try again' }).click();
const addWeek = (page) =>
  page.getByRole('dialog').getByRole('button', { name: 'Add Week', exact: true }).click();

const tryAddWeekAgain = (page) =>
  page.getByRole('dialog').getByRole('button', { name: 'Try again', exact: true }).click();

/** Opens the planner and taps Add Week twice: the button, then the question. */
async function openAddWeek(page) {
  await page.goto(`${BASE}/my-kitchen/planner`);
  await shows(page, 'Baked Cod');
  await page
    .getByRole('button', { name: /Add Week/ })
    .first()
    .click();
  await addWeek(page);
}

const started = Date.now();
for (const [label, arrives] of [
  ['at once', 0],
  ['after half a second', 500],
  ['after 3 seconds', 3000]
]) {
  await step(
    `extension ${label}: the list shows, and Add Week keeps it`,
    { arrives },
    async (t) => {
      await t.page.goto(`${BASE}/my-kitchen/grocery`);
      await shows(t.page, 'This week');
      await hidden(t.page, EMPTY);
      await openAddWeek(t.page);
      await t.page.waitForURL(/grocery\//, { timeout: 30000 });
      await shows(t.page, 'Coffee');
      await t.page.waitForTimeout(2500); // longer than the store's save delay
      check(t.lists().length === 1, `${t.lists().length} lists: a second was made`);
      const saved = read(t.relays.stored.find((e) => dTag(e) === 'grocery-qa'));
      check(
        saved.items.some((i) => i.name === 'Coffee'),
        'Coffee was dropped'
      );
    }
  );
}

await step('extension never arrives: not called empty', { arrives: null }, async (t) => {
  await t.page.goto(`${BASE}/my-kitchen/grocery`);
  await t.page.getByRole('button', { name: 'Sign in' }).waitFor({ timeout: 30000 });
  await shows(t.page, 'Check your signer and try again.');
  await hidden(t.page, EMPTY);
  await hidden(t.page, /^Continue/);
  await t.shot();
  await t.page.goto(`${BASE}/my-kitchen/planner`);
  // The app signs out after five seconds. The message stays.
  await t.page.getByRole('button', { name: 'Sign in' }).waitFor({ timeout: 30000 });
  await shows(t.page, "Couldn't unlock this week's plan");
  await hidden(t.page, 'Nothing planned this week');
  await t.page.goto(`${BASE}/my-kitchen/grocery/qa`);
  await t.page.getByRole('button', { name: 'Sign in' }).waitFor({ timeout: 30000 });
  await shows(t.page, 'Check your signer and try again.');
  check(t.relays.saves.size === 0, 'something was saved');
});

await step('signed in with a key: no wait for an extension', { signIn: 'key' }, async (t) => {
  await t.page.goto(`${BASE}/my-kitchen/grocery`);
  await shows(t.page, 'This week');
});

await step('a locked list: the notice, and Try again', { locks: ['grocery-qa'] }, async (t) => {
  await t.page.goto(`${BASE}/my-kitchen/grocery`);
  await shows(t.page, "Your grocery list couldn't be unlocked, so it isn't shown.");
  await hidden(t.page, EMPTY);
  await t.shot();
  // The notice stays up while it loads, so wait for the signer to be asked again.
  const asked = t.relays.refused;
  await tryAgain(t.page);
  while (t.relays.refused === asked) await t.page.waitForTimeout(50);
  await t.page.getByRole('button', { name: 'Try again', disabled: false }).waitFor();
  await shows(t.page, "Your grocery list couldn't be unlocked, so it isn't shown.");
  await hidden(t.page, /^Continue/);
  t.relays.locks.clear();
  await tryAgain(t.page);
  await shows(t.page, 'This week');
  await hidden(t.page, "couldn't be unlocked");
});

await step('a locked list: Add Week waits, then finds it', { locks: ['grocery-qa'] }, async (t) => {
  await openAddWeek(t.page);
  await shows(
    t.page,
    "Your groceries weren't changed. One of your grocery lists couldn't be unlocked"
  );
  await hidden(t.page, /^Continue/);
  await t.shot();
  t.relays.locks.clear();
  // Carries on with Add Week by itself.
  await tryAddWeekAgain(t.page);
  await t.page.waitForURL(/grocery\//, { timeout: 30000 });
  await shows(t.page, 'Coffee');
  check(t.lists().length === 1, 'a second list was made');
});

await step(
  'a locked list: continuing is the cook’s choice',
  { locks: ['grocery-qa'] },
  async (t) => {
    const before = t.relays.stored.find((e) => dTag(e) === 'grocery-qa').id;
    await openAddWeek(t.page);
    await shows(t.page, "couldn't be unlocked");
    await tryAddWeekAgain(t.page);
    const go = t.page.getByRole('button', { name: 'Continue without it' });
    await go.waitFor({ timeout: 30000 });
    await shows(t.page, 'you could end up with two lists for that week');
    check(t.lists().length === 1, 'a list was made before the cook chose');
    await t.shot();
    await go.click();
    await t.page.waitForURL(/grocery\//, { timeout: 30000 });
    await t.page.waitForTimeout(2500);
    check(t.lists().length === 2, 'no new list was made');
    check(
      t.relays.stored.some((e) => e.id === before),
      'the locked list was changed'
    );
  }
);

await step('relays stop answering: Continue is withdrawn', { locks: ['grocery-qa'] }, async (t) => {
  await openAddWeek(t.page);
  await shows(t.page, "couldn't be unlocked");
  await tryAddWeekAgain(t.page);
  await t.page.getByRole('button', { name: 'Continue without it' }).waitFor({ timeout: 30000 });
  t.relays.silent = true;
  await tryAddWeekAgain(t.page);
  await t.page.getByRole('dialog').getByRole('button', { name: 'Adding…' }).waitFor();
  await t.page
    .getByRole('dialog')
    .getByRole('button', { name: 'Try again', exact: true })
    .waitFor({ timeout: 60000 });
  await hidden(t.page, /^Continue/);
  check(t.relays.saves.size === 0, 'something was saved');
});

const LIST = 'grocery-qa';
const PLAN = `mealplan-${THIS}`;
const count = (t, d) => t.relays.asked.filter((x) => x === d).length;
const askedTimes = async (t, d, times) => {
  while (count(t, d) < times) await t.page.waitForTimeout(50);
  await t.page.waitForTimeout(500);
  check(count(t, d) === times, `${d} was asked for ${count(t, d)} times, not ${times}`);
};

await step('one decline: Try again asks once more', { declines: [LIST] }, async (t) => {
  await t.page.goto(`${BASE}/my-kitchen/grocery`);
  await shows(t.page, "Your grocery list couldn't be unlocked, so it isn't shown.");
  await askedTimes(t, LIST, 1);
  await tryAgain(t.page);
  await askedTimes(t, LIST, 2);
  t.relays.declines.clear();
  await tryAgain(t.page);
  await shows(t.page, 'This week');
  await askedTimes(t, LIST, 3);
});

await step(
  'a declined list opened by itself: Try again opens it',
  { declines: [LIST] },
  async (t) => {
    await t.page.goto(`${BASE}/my-kitchen/grocery/qa`);
    await shows(t.page, "couldn't be unlocked");
    t.relays.declines.clear();
    await tryAgain(t.page);
    await shows(t.page, 'Coffee');
    await askedTimes(t, LIST, 2);
  }
);

await step(
  'two declines in a row: Retry and Try again still ask',
  { declines: [LIST, PLAN] },
  async (t) => {
    await t.page.goto(`${BASE}/my-kitchen/grocery`);
    await shows(t.page, "couldn't be unlocked");
    await tryAgain(t.page);
    await askedTimes(t, LIST, 2);
    // Inside the app, so the declines aren't forgotten.
    await t.page.evaluate(() => {
      const link = document.createElement('a');
      link.href = '/my-kitchen/planner';
      document.body.append(link);
      link.click();
      link.remove();
    });
    await shows(t.page, "Couldn't unlock this week's plan");
    await askedTimes(t, PLAN, 0);
    await t.shot();
    t.relays.declines.delete(PLAN);
    await t.page.getByRole('button', { name: 'Retry' }).click();
    await shows(t.page, 'Baked Cod');
    await askedTimes(t, PLAN, 1);
    await askedTimes(t, LIST, 2);
  }
);

await step('a declined week: Retry asks once', { declines: [PLAN] }, async (t) => {
  await t.page.goto(`${BASE}/my-kitchen/planner`);
  await shows(t.page, "Couldn't unlock this week's plan");
  await askedTimes(t, PLAN, 1);
  await t.page.getByRole('button', { name: 'Retry' }).click();
  await askedTimes(t, PLAN, 2);
  await shows(t.page, "Couldn't unlock this week's plan");
  t.relays.declines.clear();
  await t.page.getByRole('button', { name: 'Retry' }).click();
  await shows(t.page, 'Baked Cod');
  check(t.relays.saves.size === 0, 'something was saved');
});

await step(
  'declined: Continue appears only after being asked again',
  { declines: [LIST] },
  async (t) => {
    await openAddWeek(t.page);
    await shows(t.page, "couldn't be unlocked");
    await hidden(t.page, /^Continue/);
    await askedTimes(t, LIST, 1);
    await t.shot('before');
    await tryAddWeekAgain(t.page);
    await t.page.getByRole('button', { name: 'Continue without it' }).waitFor({ timeout: 30000 });
    await askedTimes(t, LIST, 2);
    await t.shot('after');
    check(t.lists().length === 1, 'a list was made before the cook chose');
    t.relays.declines.clear();
    await tryAddWeekAgain(t.page);
    await t.page.waitForURL(/grocery\//, { timeout: 30000 });
    await shows(t.page, 'Coffee');
    check(t.lists().length === 1, 'a second list was made');
  }
);

await browser.close();
console.log(
  failed ? `${failed} failed` : 'all passed',
  `in ${Math.round((Date.now() - started) / 1000)} s`
);
process.exit(failed ? 1 : 0);
