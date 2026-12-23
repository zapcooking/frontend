// Browser acceptance run: Dinner changes (Meal Planner → a planned dinner → Change this dinner).
//
//   pnpm build && PUBLIC_DINNER_CHANGES_ENABLED=true PUBLIC_KEEPERS_ENABLED=true \
//     PUBLIC_SOUS_CHEF_COOK_ENABLED=true PUBLIC_KITCHEN_PROFILE_ENABLED=true \
//     pnpm preview --port 4173 --host 127.0.0.1
//   DINNER_PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs \
//     node scripts/qa/dinner-changes/demo.mjs /tmp/dinner-shots
//   # flag off: serve without PUBLIC_DINNER_CHANGES_ENABLED and run with DINNER_FLAG=off
//   # another host: DINNER_QA_URL=https://…
//
// Throwaway keys and made-up recipes. Every relay connection is answered inside the page, so no
// meal plan or grocery list reaches a real relay. Step names carry the spec's test numbers.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.DINNER_PLAYWRIGHT_MODULE || 'playwright');

const require = createRequire(process.cwd() + '/package.json');
const { generateSecretKey, getPublicKey, finalizeEvent } = require('nostr-tools/pure');
const nip44 = require('nostr-tools/nip44');
const { getISOWeek, getISOWeekYear, addDays } = require('date-fns');

const OUT = process.argv[2] ?? '.';
mkdirSync(OUT, { recursive: true });
const BASE = process.env.DINNER_QA_URL || 'http://127.0.0.1:4173';
const FLAG_OFF = process.env.DINNER_FLAG === 'off';

const me = generateSecretKey();
const mePk = getPublicKey(me);
const author = generateSecretKey();
const authorPk = getPublicKey(author);
const secret = nip44.getConversationKey(me, mePk);
const now = Math.floor(Date.now() / 1000);
const sha = (s) => createHash('sha256').update(s).digest('hex');

let clock = now - 9000;
function recipe(d, title, ingredients, { by = author, cook = '15 min', servings = '4' } = {}) {
  return finalizeEvent(
    {
      kind: 30023,
      created_at: clock++,
      tags: [
        ['d', d],
        ['title', title],
        ['t', 'zapcooking'],
        ['t', 'zapcooking-dinner']
      ],
      content: [
        '## Details',
        '- ⏲️ Prep time: 5 min',
        `- 🍳 Cook time: ${cook}`,
        `- 🍽️ Servings: ${servings}`,
        '',
        '## Ingredients',
        ...ingredients.map((i) => `- ${i}`),
        '',
        '## Directions',
        '1. Cook it in a skillet.',
        '2. Serve.',
        ''
      ].join('\n')
    },
    by
  );
}
const addr = (d, pk = authorPk) => `30023:${pk}:${d}`;
const COD = recipe('cod', 'Cod With Harissa Butter', ['2 onions', '1 lb cod', '2 tbsp harissa']);
const SOUP = recipe('soup', 'Carrot Soup', ['1 onion', '3 carrots']);
const BEEF = recipe('beef', 'Cumin Beef Stir-Fry', [
  '1 onion',
  '1 lb beef',
  '8 oz green beans',
  '2-3 cloves garlic'
]);
const CHICKEN = recipe('chicken', 'Lemon Chicken', ['2 lb chicken thighs', '1 lemon']);
const MINE = recipe('my-stew', 'My Beef Stew', ['2 lb beef', '1 onion'], { by: me });

const weekOf = (date) => `${getISOWeekYear(date)}-W${String(getISOWeek(date)).padStart(2, '0')}`;
const thisWeek = weekOf(new Date());
const week = weekOf(addDays(new Date(), 7));
const slot = (d, title) => ({ type: 'recipe', a: addr(d), title });
const tagOf = (ev) => ev.tags.find((t) => t[0] === 'd')?.[1];

function own(d, payload, createdAt, links = []) {
  return finalizeEvent(
    {
      kind: 30078,
      created_at: createdAt,
      tags: [['d', d], ...links.map((a) => ['a', a])],
      content: nip44.encrypt(JSON.stringify(payload), secret)
    },
    me
  );
}
const plan = () => ({
  schemaVersion: 1,
  week,
  days: {
    mon: { slots: { dinner: { type: 'text', text: 'Pizza night' } } },
    tue: { slots: { dinner: slot('cod', 'Cod With Harissa Butter') }, notes: 'Guests at 7' },
    wed: { slots: { lunch: { type: 'text', text: 'Leftovers' } } },
    thu: { slots: { dinner: slot('soup', 'Carrot Soup') } }
  },
  notes: 'Use the freezer',
  createdAt: now - 600,
  updatedAt: now - 600
});
const source = (d, title, at, quantity, originalName) => ({
  recipeId: addr(d),
  recipeTitle: title,
  occurrenceId: at,
  quantity,
  originalName
});
const cod = (q, n) => source('cod', 'Cod With Harissa Butter', 'tue:dinner', q, n);
const soup = (q, n) => source('soup', 'Carrot Soup', 'thu:dinner', q, n);
const item = (id, name, quantity, normalizedName, sources, more = {}) => ({
  id,
  name,
  quantity,
  normalizedName,
  category: 'other',
  checked: false,
  addedAt: now - 600,
  origin: 'recipe',
  recipeId: sources[0].recipeId,
  sources,
  ...more
});
const list = () => ({
  id: 'qa1',
  title: 'Groceries QA',
  items: [
    item('i1', 'Onions', '3', 'onion', [cod('2', 'onions'), soup('1', 'onion')]),
    item('i2', 'Cod', '1 lb', 'cod', [cod('1 lb', 'cod')]),
    item('i3', 'Harissa', '2 tbsp', 'harissa', [cod('2 tbsp', 'harissa')]),
    item('i4', 'Carrots', '3', 'carrot', [soup('3', 'carrots')]),
    {
      id: 'i5',
      name: 'Coffee',
      quantity: '1 bag',
      category: 'beverages',
      checked: false,
      addedAt: now - 600,
      origin: 'manual'
    }
  ],
  sourceWeekId: week,
  createdAt: now - 600,
  updatedAt: now - 600
});
const PLAN = `mealplan-${week}`;
const LIST = 'grocery-qa1';

let events = [];
let silent = false; // relays accept the request for our own lists but never answer
let silentAfterRefusal = false;
let refuse = null; // refuse publishes with this d tag prefix
const published = [];
// Each reset is dated after the last step: the browser remembers versions it has seen, and the app
// rightly refuses to save over a week when relays only return an older one.
let seededAt = now - 600;
function reset() {
  seededAt = Math.max(seededAt, ...events.map((e) => e.created_at)) + 10;
  events = [
    COD,
    SOUP,
    BEEF,
    CHICKEN,
    MINE,
    own(PLAN, plan(), seededAt),
    own(LIST, list(), seededAt, [addr('cod'), addr('soup')]),
    own(
      `mealplan-${thisWeek}`,
      {
        schemaVersion: 1,
        week: thisWeek,
        days: Object.fromEntries(
          ['mon', 'sun'].map((d) => [
            d,
            { slots: { dinner: slot('cod', 'Cod With Harissa Butter') } }
          ])
        ),
        createdAt: now - 600,
        updatedAt: now - 600
      },
      seededAt
    )
  ];
  silent = silentAfterRefusal = false;
  refuse = null;
  published.length = 0;
}
function put(ev) {
  const i = events.findIndex(
    (e) => e.kind === ev.kind && e.pubkey === ev.pubkey && tagOf(e) === tagOf(ev)
  );
  if (i < 0) events.push(ev);
  else if (events[i].created_at < ev.created_at) events[i] = ev;
}
const payload = (d) =>
  JSON.parse(nip44.decrypt(events.find((e) => tagOf(e) === d).content, secret));
/** Another device's edit. */
function elsewhere(d, change) {
  const ev = events.find((e) => tagOf(e) === d);
  const p = payload(d);
  change(p);
  put(
    own(
      d,
      p,
      ev.created_at + 5,
      ev.tags.filter((t) => t[0] === 'a').map((t) => t[1])
    )
  );
}

function matches(ev, f) {
  if (f.kinds && !f.kinds.includes(ev.kind)) return false;
  if (f.authors && !f.authors.includes(ev.pubkey)) return false;
  if (f.ids && !f.ids.includes(ev.id)) return false;
  for (const [k, v] of Object.entries(f)) {
    if (k.startsWith('#') && !ev.tags.some((t) => t[0] === k.slice(1) && v.includes(t[1])))
      return false;
  }
  return true;
}

const apiCalls = [];
const pageErrors = [];
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROME_PATH || undefined
});
/** A phone-sized browser with made-up relays, and no account. */
async function phone() {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true
  });
  await ctx.routeWebSocket(/^wss?:\/\//, (ws) => {
    ws.onMessage((raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (msg[0] === 'REQ') {
        const [, sub, ...filters] = msg;
        if (silent && filters.some((f) => f.kinds?.includes(30078))) return;
        for (const ev of events) {
          if (filters.some((f) => matches(ev, f))) ws.send(JSON.stringify(['EVENT', sub, ev]));
        }
        ws.send(JSON.stringify(['EOSE', sub]));
      } else if (msg[0] === 'EVENT') {
        const ev = msg[1];
        if (refuse && tagOf(ev)?.startsWith(refuse)) {
          silent ||= silentAfterRefusal;
          ws.send(JSON.stringify(['OK', ev.id, false, 'blocked: QA']));
          return;
        }
        if (!published.some((p) => p.id === ev.id)) published.push(ev);
        put(ev);
        ws.send(JSON.stringify(['OK', ev.id, true, '']));
      }
    });
  });
  ctx.on('request', (req) => {
    const path = new URL(req.url()).pathname;
    if (path.startsWith('/api/')) apiCalls.push(path);
  });
  await ctx.route('**/api/**', (route) =>
    route.fulfill({ status: 503, json: { ok: false, error: 'blocked in QA' } })
  );
  return ctx;
}

const ctx = await phone();
await ctx.addInitScript(
  ({ pk, sk, hash, a }) => {
    if (localStorage.getItem('__seeded')) return;
    localStorage.setItem('__seeded', '1');
    localStorage.setItem('nostrcooking_loggedInPublicKey', pk);
    localStorage.setItem('nostrcooking_privateKey', sk);
    localStorage.setItem(
      `zc.kitchenProfile.v1:${pk}`,
      JSON.stringify({ v: 1, profile: { householdServings: 4 } })
    );
    localStorage.setItem(
      `zc.keepers.v1:${pk}`,
      JSON.stringify({ v: 1, items: [{ a, hash, on: '2026-12-01' }] })
    );
  },
  { pk: mePk, sk: Buffer.from(me).toString('hex'), hash: sha(BEEF.content), a: addr('beef') }
);

async function newPage(from) {
  const opened = await from.newPage();
  opened.on('pageerror', (e) => pageErrors.push(e.message));
  return opened;
}
let page = await newPage(ctx);
const log = [];
let failed = 0;
async function step(name, fn) {
  reset();
  try {
    await fn();
    log.push('OK   ' + name);
  } catch (e) {
    failed++;
    log.push('FAIL ' + name + ': ' + e.message.split('\n').slice(0, 4).join(' '));
    await page.screenshot({ path: `${OUT}/fail-${failed}.png` }).catch(() => {});
  }
}
const check = (ok, msg) => {
  if (!ok) throw new Error(msg);
};
let modal = page.getByTestId('dinner-change');
const modalText = async () => (await modal.innerText()).replace(/\s+/g, ' ').trim();
const says = (text) => modal.getByText(text).first().waitFor({ timeout: 25000 });
const button = (name) => modal.getByRole('button', { name, exact: true });
const shot = (n) => page.screenshot({ path: `${OUT}/${n}.png` });

async function openSlot(name, { next = true } = {}) {
  await page.goto(`${BASE}/my-kitchen/planner`);
  // The page may not respond to the first tap until it has started up.
  await page.getByRole('button', { name: 'Tuesday Dinner' }).first().waitFor({ timeout: 25000 });
  for (
    let i = 0;
    next && i < 20 && !(await page.getByRole('button', { name: 'Today' }).count());
    i++
  ) {
    await page.getByRole('button', { name: 'Next week' }).click();
    await page.waitForTimeout(250);
  }
  await page
    .getByRole('button', { name, exact: true })
    .filter({ hasText: /Cod|Soup|Pizza|Beef|Chicken|Stew/ })
    .click({ timeout: 25000 });
}
async function openChange() {
  await openSlot('Tuesday Dinner');
  await page.getByRole('button', { name: 'Change this dinner' }).click();
  await says('Other recipes');
}
async function searched() {
  await page.waitForFunction(
    () =>
      !/Checking your Keepers|Looking through community/.test(
        document.querySelector('[data-testid=dinner-change]')?.textContent ?? ''
      ),
    null,
    { timeout: 40000 }
  );
}
async function toReview(title = 'Cumin Beef Stir-Fry') {
  await openChange();
  await button(`Choose ${title}`).click({ timeout: 40000 });
  await says('Nothing changes until you approve it.');
}
const ownSaves = () => published.filter((e) => e.kind === 30078);
const picks = () =>
  page.evaluate(
    (pk) =>
      JSON.stringify(
        Object.entries(localStorage).filter(([k]) => /signals/i.test(k) && k.includes(pk))
      ),
    mePk
  );

if (FLAG_OFF) {
  await step('19 flag off: Replace recipe, as on main', async () => {
    await openSlot('Tuesday Dinner');
    await page.getByRole('button', { name: 'Replace recipe' }).waitFor();
    check(!(await page.getByText('Change this dinner').count()), 'new button shown');
    await openSlot('Monday Dinner');
    await page.getByRole('button', { name: 'Add recipe' }).waitFor();
    check(!(await page.getByText('Change this dinner').count()), 'new button shown');
  });
} else {
  await step('16 suggestions leave out this week’s recipes and make no /api call', async () => {
    await openSlot('Tuesday Dinner');
    check(!(await page.getByText('Replace recipe').count()), 'Replace recipe still shown');
    const before = apiCalls.length;
    await page.getByRole('button', { name: 'Change this dinner' }).click();
    await says('Other recipes');
    await searched();
    const text = await modalText();
    check(/Now: Cod With Harissa Butter/.test(text), text);
    check(
      /Your Keepers Cumin Beef Stir-Fry You marked this as a Keeper\. It takes 20 minutes\./.test(
        text
      ),
      text
    );
    check(/Other recipes .*Lemon Chicken/.test(text), text);
    check(!/Choose Carrot Soup|Choose Cod/.test(await modal.innerHTML()), 'planned recipe offered');
    check(/I checked time and meal only, not ingredients, allergies or diet\./.test(text), text);
    await shot('1-choose');
    check(apiCalls.length === before, 'API: ' + apiCalls.slice(before));
  });

  await step('2, 3 the review, then Cancel, saves nothing', async () => {
    await toReview();
    const text = await modalText();
    for (const want of [
      'Tuesday: Cod With Harissa Butter',
      'Cumin Beef Stir-Fry. Your other days stay the same.',
      'Tuesday’s note stays as it is.',
      'Groceries for 4',
      'Onions: 3 → 2',
      'Cod: 1 lb',
      'Harissa: 2 tbsp',
      'Beef: 1 lb',
      'Green Beans: 8 oz',
      'Change dinner and update 6 groceries'
    ])
      check(text.includes(want), `missing "${want}" in ${text}`);
    check(!/Sous Chef will/.test(text), 'Sous Chef line shown');
    await shot('2-review');
    await button('Cancel').click();
    await modal.waitFor({ state: 'detached' });
    check(ownSaves().length === 0, 'published ' + ownSaves().length);
  });

  await step('1, 5, 7 approving with one row off, then reopening the list', async () => {
    const l = list();
    l.items[1].checked = true; // Cod
    put(own(LIST, l, seededAt + 1, [addr('cod'), addr('soup')]));
    await toReview();
    await says('Cod: 1 lb. Already checked off.');
    await modal.getByRole('checkbox', { name: 'Remove Harissa, 2 tbsp' }).uncheck();
    await button('Change dinner and update 4 groceries').click();
    await says('Tuesday’s dinner is changed, and 4 groceries are updated.');
    await shot('3-done');
    const p = payload(PLAN);
    const want = plan();
    want.days.tue.slots.dinner = { type: 'recipe', a: addr('beef'), title: 'Cumin Beef Stir-Fry' };
    want.updatedAt = p.updatedAt;
    check(JSON.stringify(p) === JSON.stringify(want), JSON.stringify(p));
    await modal.getByRole('link', { name: 'See grocery list' }).click();
    await page.getByText('Harissa').first().waitFor({ timeout: 25000 });
    await page.goto(`${BASE}/my-kitchen/grocery/qa1`);
    await page.getByText('Harissa').first().waitFor({ timeout: 25000 });
    await page.waitForTimeout(3000); // longer than the store's save delay
    const items = payload(LIST).items;
    const shown = items.map((i) => `${i.name} ${i.quantity} ${i.checked}`).sort();
    check(
      shown.join() ===
        'Beef 1 lb false,Carrots 3 false,Cod 1 lb true,Coffee 1 bag false,' +
          shown.find((s) => /garlic/i.test(s)) +
          ',Green Beans 8 oz false,Harissa 2 tbsp false,Onions 2 false',
      shown.join()
    );
    check(ownSaves().length === 2, 'saves: ' + ownSaves().map(tagOf));
    await shot('4-grocery-list');
  });

  await step('18 for two: scaled, labelled, and what Sous Chef opens at', async () => {
    await openChange();
    await modal.getByLabel('Anything in mind?').fill('Under 25 minutes, for two');
    await button('Search').click();
    await says('25 minutes or less');
    await button('Choose Cumin Beef Stir-Fry').click({ timeout: 40000 });
    await says('Groceries for 2');
    const text = await modalText();
    check(/Beef: 1\/2 lb/.test(text), text);
    check(/garlic: 2.*\(unscaled\)/i.test(text), text);
    check(
      /Sous Chef will still open this dinner for 4\. You can change that when you cook\./.test(
        text
      ),
      text
    );
    await shot('5-for-two');
  });

  await step('18 nothing typed: scaled to the saved household of 2', async () => {
    const household = (n) =>
      page.evaluate(
        ([key, n]) =>
          localStorage.setItem(key, JSON.stringify({ v: 1, profile: { householdServings: n } })),
        [`zc.kitchenProfile.v1:${mePk}`, n]
      );
    await household(2);
    try {
      await toReview();
      const text = await modalText();
      check(/Groceries for 2/.test(text), text);
      check(/Beef: 1\/2 lb/.test(text), text);
      check(!/Sous Chef will/.test(text), text);
      await shot('11-household-of-2');
    } finally {
      await household(4);
    }
  });

  await step('12 relays don’t answer: nothing saved, then Try again works', async () => {
    await toReview();
    silent = true;
    await button('Change dinner only').click();
    await says('Couldn’t check for newer changes. Nothing was changed.');
    check(ownSaves().length === 0, 'published');
    await shot('6-couldnt-check');
    silent = false;
    await button('Try again').click();
    await says('Tuesday’s dinner is changed. Your grocery list is the same.');
    check(payload(PLAN).days.tue.slots.dinner.a === addr('beef'), 'not changed');
  });

  await step('11 checked off on another device: the latest review, choices kept', async () => {
    await toReview();
    await modal.getByRole('checkbox', { name: 'Remove Cod, 1 lb' }).uncheck();
    elsewhere(LIST, (l) => (l.items[2].checked = true));
    await button('Change dinner and update 5 groceries').click();
    await says('Something changed since you opened this. Here’s the latest.');
    await says('Harissa: 2 tbsp. Already checked off.');
    check(ownSaves().length === 0, 'published');
    check(
      !(await modal.getByRole('checkbox', { name: 'Remove Cod, 1 lb' }).isChecked()),
      'choice lost'
    );
    await shot('7-changed-elsewhere');
  });

  await step('13 groceries refused: the message, then Try again updates them once', async () => {
    await toReview();
    refuse = 'grocery-';
    await button('Change dinner and update 6 groceries').click();
    await says('Tuesday’s dinner is changed, but your groceries weren’t updated.');
    await shot('8-groceries-not-saved');
    refuse = null;
    await button('Try again').click();
    await says('Tuesday’s dinner is changed, and 6 groceries are updated.');
    check(ownSaves().length === 2, 'saves: ' + ownSaves().map(tagOf));
  });

  await step('13 the dinner refused: the planner still shows the old one', async () => {
    await toReview();
    refuse = 'mealplan-';
    await button('Change dinner and update 6 groceries').click();
    await says('Couldn’t save. Nothing was changed.');
    await button('Cancel').click();
    await page
      .getByRole('button', { name: 'Tuesday Dinner', exact: true })
      .getByText('Cod With')
      .waitFor();
  });

  await step('13 groceries refused, closed, Thursday edited, list opened: rows stay', async () => {
    await toReview();
    await modal.getByRole('checkbox', { name: 'Remove Harissa, 2 tbsp' }).uncheck();
    refuse = 'grocery-';
    await button('Change dinner and update 5 groceries').click();
    await says('Tuesday’s dinner is changed, but your groceries weren’t updated.');
    await button('Close').click();
    await modal.waitFor({ state: 'detached' });
    refuse = null;
    // A fresh page, so this edit is made before the grocery lists are loaded.
    await openSlot('Thursday Dinner');
    await page.getByRole('button', { name: 'Remove from slot' }).click();
    const saved = () => ownSaves().some((e) => tagOf(e) === LIST);
    for (let i = 0; i < 60 && !saved(); i++) await page.waitForTimeout(250);
    check(saved(), 'Thursday’s groceries were not updated');
    for (let i = 0; i < 2; i++) {
      await page.goto(`${BASE}/my-kitchen/grocery/qa1`);
      await page.getByText('Harissa').first().waitFor({ timeout: 25000 });
      await page.waitForTimeout(3000); // longer than the store's save delay
      const shown = payload(LIST).items.map((x) => `${x.name} ${x.quantity}`);
      check(shown.join() === 'Onions 2,Cod 1 lb,Harissa 2 tbsp,Coffee 1 bag', shown.join());
    }
    await shot('9-rows-stay');
  });

  await step('13 the save can’t be confirmed: says so, then Try again finds out', async () => {
    await toReview();
    refuse = 'mealplan-';
    silentAfterRefusal = true;
    await button('Change dinner and update 6 groceries').click();
    await says('Couldn’t confirm that Tuesday’s dinner was saved. Try again to check.');
    check(!/Nothing was changed/.test(await modalText()), await modalText());
    await shot('10-unconfirmed');
    refuse = null;
    silent = silentAfterRefusal = false;
    await button('Try again').click();
    await says('Tuesday’s dinner is changed, and 6 groceries are updated.');
  });

  await step('14 a double tap saves once', async () => {
    await toReview();
    await button('Change dinner and update 6 groceries').dblclick();
    await says('Tuesday’s dinner is changed, and 6 groceries are updated.');
    check(ownSaves().length === 2, 'saves: ' + ownSaves().map(tagOf));
  });

  await step('16 Choose my own counts as a pick; a suggestion takes it back', async () => {
    await openChange();
    await button('Choose my own').click();
    await page.getByRole('tab', { name: 'Published' }).click();
    await page.getByRole('option', { name: /My Beef Stew/ }).click({ timeout: 25000 });
    await page.getByRole('button', { name: 'Choose', exact: true }).last().click();
    await says('Nothing changes until you approve it.');
    check(!(await picks()).includes(week), 'pick before saving: ' + (await picks()));
    await button('Change dinner only').click();
    await says('Tuesday’s dinner is changed.');
    check((await picks()).includes(week), 'no pick: ' + (await picks()));
    await toReview();
    await button('Change dinner only').click();
    await says('Tuesday’s dinner is changed.');
    check(!(await picks()).includes(week), 'pick kept: ' + (await picks()));
  });

  await step('17 a text dinner, no list yet, and a past day', async () => {
    events = events.filter((e) => tagOf(e) !== LIST);
    await openSlot('Monday Dinner');
    await page.getByRole('button', { name: 'Change this dinner' }).click();
    await says('Now: Pizza night');
    await button('Choose Lemon Chicken').click({ timeout: 40000 });
    await says('There’s no grocery list for this week yet.');
    check(!/and update/.test(await modalText()), 'grocery button shown');
    await button('Change dinner only').click();
    await says('Monday’s dinner is changed.');
    check(!events.some((e) => tagOf(e)?.startsWith('grocery-')), 'list made');
    if (new Date().getDay() !== 1) {
      await openSlot('Monday Dinner', { next: false });
      await page.getByRole('button', { name: 'Replace recipe' }).waitFor();
    }
    await openSlot('Sunday Dinner', { next: false });
    await page.getByRole('button', { name: 'Change this dinner' }).waitFor();
  });

  await step('a locked grocery list: waits, then changes the dinner only', async () => {
    events = events.filter((e) => tagOf(e) !== LIST);
    const other = nip44.getConversationKey(author, mePk);
    const locked = finalizeEvent(
      {
        kind: 30078,
        created_at: seededAt,
        tags: [['d', 'grocery-locked']],
        content: nip44.encrypt('{}', other)
      },
      me
    );
    events.push(locked);
    await openChange();
    await button('Choose Cumin Beef Stir-Fry').click({ timeout: 40000 });
    await says('Nothing was changed.');
    check(!(await button('Continue without it').count()), 'offered before trying again');
    await button('Try again').click();
    await button('Continue without it').waitFor({ timeout: 25000 });
    await says('You can still change the dinner.');
    await shot('locked-1');
    await button('Continue without it').click();
    await says('One of your grocery lists is locked');
    check(!/no grocery list for this week/.test(await modalText()), 'says there is no list');
    await shot('locked-2');
    await button('Change dinner only').click();
    await says('Tuesday’s dinner is changed.');
    check(payload(PLAN).days.tue.slots.dinner.a === addr('beef'), 'dinner not changed');
    const lists = events.filter((e) => tagOf(e)?.startsWith('grocery-'));
    check(lists.length === 1 && lists[0].id === locked.id, 'grocery lists changed');
  });
  await step('21 keyboard only, named checkboxes, nothing off screen', async () => {
    await toReview();
    const labels = await modal
      .getByRole('checkbox')
      .evaluateAll((boxes) => boxes.map((b) => b.getAttribute('aria-label')));
    check(labels.includes('Change Onions from 3 to 2'), labels.join('; '));
    check(labels.includes('Add Beef, 1 lb'), labels.join('; '));
    const focused = () =>
      page.evaluate(
        () =>
          document.activeElement?.getAttribute('aria-label') ||
          document.activeElement?.textContent?.trim()
      );
    check(/Nothing changes until/.test(await focused()), 'focus starts at ' + (await focused()));
    const reached = [];
    for (let i = 0; i < 9; i++) {
      await page.keyboard.press('Tab');
      reached.push(await focused());
    }
    for (const want of [...labels, 'Cancel', 'Change dinner only', /update 6 groceries/]) {
      check(
        reached.some((r) => (want instanceof RegExp ? want.test(r) : r === want)),
        `can’t tab to ${want}: ${reached.join(' | ')}`
      );
    }
    await modal.getByRole('checkbox', { name: 'Add Beef, 1 lb' }).focus();
    await page.keyboard.press('Space');
    await button('Change dinner and update 5 groceries').focus();
    await page.keyboard.press('Enter');
    await says('Tuesday’s dinner is changed, and 5 groceries are updated.');
    check(/dinner is changed/.test(await focused()), 'focus after saving: ' + (await focused()));
    const wide = await page.evaluate(() => {
      const d = document.querySelector('dialog[open]');
      return Math.max(
        d.scrollWidth - d.clientWidth,
        d.getBoundingClientRect().right - window.innerWidth
      );
    });
    check(wide <= 1, `sideways by ${wide}px`);
  });

  // A simulated NIP-07 extension. The key stays in this process, and signing in goes through the real
  // sign-in screen. The extension is there from the start: on a cold load, the planner doesn't wait
  // for one that appears later, and shows "Couldn't unlock this week's plan" until Retry.
  const used = { signEvent: 0, encrypt: 0, decrypt: 0 };
  let declineSigning = false;
  const extension = await phone();
  await extension.exposeFunction('__qaExtension', (what, arg) => {
    used[what]++;
    if (what === 'encrypt') return nip44.encrypt(arg, secret);
    if (what === 'decrypt') return nip44.decrypt(arg, secret);
    if (declineSigning) throw new Error('User rejected');
    return finalizeEvent(arg, me);
  });
  await extension.addInitScript((pk) => {
    const ask = (what, peer, text) => {
      if (peer !== pk) throw new Error('QA: not this account');
      return window.__qaExtension(what, text);
    };
    window.nostr = {
      getPublicKey: async () => pk,
      signEvent: async ({ kind, created_at, tags, content }) =>
        window.__qaExtension('signEvent', { kind, created_at, tags, content }),
      nip44: {
        encrypt: async (peer, text) => ask('encrypt', peer, text),
        decrypt: async (peer, text) => ask('decrypt', peer, text)
      }
    };
  }, mePk);
  page = await newPage(extension);
  modal = page.getByTestId('dinner-change');

  await step('NIP-07: sign in with an extension, change a dinner, and open the list', async () => {
    await page.goto(`${BASE}/login`);
    await page.waitForFunction(() => window.nostr, null, { timeout: 25000 });
    await page
      .getByRole('button', { name: 'Use a Nostr extension', exact: true })
      .click({ timeout: 25000 });
    await page.waitForFunction(
      (pk) => localStorage.getItem('nostrcooking_loggedInPublicKey') === pk,
      mePk,
      { timeout: 25000 }
    );
    await toReview();
    await modal.getByRole('checkbox', { name: 'Remove Harissa, 2 tbsp' }).uncheck();
    await button('Change dinner and update 5 groceries').click();
    await says('Tuesday’s dinner is changed, and 5 groceries are updated.');
    check(payload(PLAN).days.tue.slots.dinner.a === addr('beef'), 'dinner not changed');
    check(ownSaves().length === 2, 'saves: ' + ownSaves().map(tagOf));
    check(
      !(await page.evaluate(() => localStorage.getItem('nostrcooking_privateKey'))),
      'the page holds a private key'
    );
    check(used.signEvent >= 2 && used.encrypt >= 2 && used.decrypt >= 2, JSON.stringify(used));
    await page.goto(`${BASE}/my-kitchen/grocery/qa1`);
    for (const name of ['Harissa', 'Beef']) {
      await page.getByText(name).first().waitFor({ timeout: 25000 });
    }
    await shot('12-extension-list');
  });

  await step('NIP-07: signing declined saves nothing, then Try again works', async () => {
    await toReview();
    declineSigning = true;
    await button('Change dinner and update 6 groceries').click();
    await says('Couldn’t save. Nothing was changed.');
    check(ownSaves().length === 0, 'published');
    declineSigning = false;
    await button('Try again').click();
    await says('Tuesday’s dinner is changed, and 6 groceries are updated.');
  });
  log.push(`     extension calls: ${JSON.stringify(used)}`);
  await extension.close();
}

await ctx.close();
await browser.close();
console.log(log.join('\n'));
if (pageErrors.length) console.log('page errors:', [...new Set(pageErrors)].join(' | '));
process.exit(failed ? 1 : 0);
