// Browser check: a planned week is one saved record, so a week that didn't load
// must not look empty. Adding a meal to it would replace the whole week, and the
// week's grocery list would drop everything that came from its meals.
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/planner-load/demo.mjs
//   # another host: QA_URL=https://…   screenshots: SHOTS=/some/folder
//
// Signs in with a key made for the run. Every relay is faked in the browser, so
// nothing is published.
import { addDays, getISOWeek, getISOWeekYear } from 'date-fns';
import { finalizeEvent, generateSecretKey, getPublicKey, nip44 } from 'nostr-tools';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const secret = generateSecretKey();
const me = getPublicKey(secret);
const key = nip44.getConversationKey(secret, me);
const at = Math.floor(Date.now() / 1000) - 500;

const weekOf = (date) => `${getISOWeekYear(date)}-W${String(getISOWeek(date)).padStart(2, '0')}`;
const THIS = weekOf(new Date());
const NEXT = weekOf(addDays(new Date(), 7));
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
const everything = [plan(THIS, 'Use the freezer'), plan(NEXT, 'Guests'), groceries];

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
  await context.route('**/api/**', (route) => route.fulfill({ status: 503, json: {} }));
  // `silent`: never answers about meal plans. `onlyThisWeek`: sends this week's
  // plan, then stops without saying whether there's more.
  const relays = { stored: [...stored], silent: false, onlyThisWeek: false, saves: new Map() };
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
      const forPlans = filters.some((f) => f['#d']?.some((d) => d.startsWith('mealplan-')));
      if (relays.silent && forPlans) return;
      for (const f of filters) {
        relays.stored
          .filter((e) => f.kinds?.includes(e.kind) && f.authors?.includes(e.pubkey))
          .filter((e) => !f['#d'] || f['#d'].includes(dTag(e)))
          .filter((e) => e.created_at <= (f.until ?? Infinity))
          .filter((e) => !forPlans || !relays.onlyThisWeek || dTag(e) === `mealplan-${THIS}`)
          .forEach((e) => ws.send(JSON.stringify(['EVENT', id, e])));
      }
      if (!(forPlans && relays.onlyThisWeek)) ws.send(JSON.stringify(['EOSE', id]));
    });
  });
  const page = await context.newPage();
  const saved = (d) => {
    const event = [...relays.saves.values()].filter((e) => dTag(e) === d).pop();
    return event && read(event);
  };
  const shot = () =>
    process.env.SHOTS &&
    page.screenshot({ path: `${process.env.SHOTS}/${name.replace(/\W+/g, '-')}.png` });
  try {
    await run({ page, relays, saved, shot });
    console.log(`PASS ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${String(e.message).split('\n').slice(0, 3).join(' ')}`);
  } finally {
    await context.close();
  }
}

const check = (ok, message) => {
  if (!ok) throw new Error(message);
};
const shows = (page, text) => page.getByText(text).first().waitFor({ timeout: 30000 });
const hides = async (page, text) =>
  check(!(await page.getByText(text).count()), `"${text}" is showing`);
const openPlanner = (page) => page.goto(`${BASE}/my-kitchen/planner`);
const pastSaveDelay = (page) => page.waitForTimeout(3500);
async function addLunch(page) {
  await page
    .getByRole('button', { name: /^Wednesday Lunch/ })
    .first()
    .click();
  await page.getByPlaceholder('e.g. Leftovers, Eating out…').fill('Tacos');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await pastSaveDelay(page);
}
const EMPTY = 'Nothing planned this week';
const FAILED = "Couldn't load this week's plan";
const isWhole = (week, note) =>
  week?.days?.mon?.slots?.dinner?.title === 'Baked Cod' &&
  week.days.wed?.slots?.lunch?.text === 'Tacos' &&
  week.notes === note;

await Promise.all([
  step('no answer: says so, and nothing can be added', everything, async (t) => {
    t.relays.silent = true;
    await openPlanner(t.page);
    // Wait for whichever message this build shows.
    await t.page.getByText(FAILED).or(t.page.getByText(EMPTY)).first().waitFor({ timeout: 30000 });
    await t.shot();
    if (await t.page.getByText(EMPTY).count()) {
      await addLunch(t.page);
      throw new Error(
        `looked empty; adding a lunch saved ${JSON.stringify(t.saved(`mealplan-${THIS}`)?.days)}`
      );
    }
    check(
      !(await t.page.getByRole('button', { name: /Lunch|Add Week|Cheffy/ }).count()),
      'the week can be edited'
    );
  }),
  step('no answer, Retry, add a lunch: the week is whole', everything, async (t) => {
    t.relays.silent = true;
    await openPlanner(t.page);
    await shows(t.page, FAILED);
    t.relays.silent = false;
    await t.page.getByRole('button', { name: 'Retry' }).click();
    await shows(t.page, 'Baked Cod');
    await addLunch(t.page);
    check(isWhole(t.saved(`mealplan-${THIS}`), 'Use the freezer'), 'part of the week was lost');
  }),
  step('only this week comes back: next week is not called empty', everything, async (t) => {
    t.relays.onlyThisWeek = true;
    await openPlanner(t.page);
    await shows(t.page, 'Baked Cod');
    t.relays.silent = true;
    await t.page.getByRole('button', { name: 'Next week' }).click();
    await shows(t.page, FAILED);
    await hides(t.page, EMPTY);
    t.relays.silent = t.relays.onlyThisWeek = false;
    await t.page.getByRole('button', { name: 'Retry' }).click();
    await shows(t.page, 'Guests');
    await addLunch(t.page);
    check(isWhole(t.saved(`mealplan-${NEXT}`), 'Guests'), 'part of next week was lost');
  }),
  step('a failed refresh keeps the week on screen', everything, async (t) => {
    await openPlanner(t.page);
    await shows(t.page, 'Baked Cod');
    t.relays.silent = true;
    // Pull to refresh.
    await t.page.evaluate(() => {
      window.scrollTo(0, 0);
      document.querySelector('#app-scroll')?.scrollTo(0, 0);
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
    await shows(t.page, 'Baked Cod');
    await t.shot();
    await addLunch(t.page);
    // A save checks for a newer version first, so it waits until relays answer.
    await shows(t.page, "Your changes to this week aren't saved yet");
    check(!t.saved(`mealplan-${THIS}`), 'saved without checking');
    t.relays.silent = false;
    const end = Date.now() + 60000;
    while (!t.saved(`mealplan-${THIS}`)) {
      check(Date.now() < end, 'never saved');
      await t.page.waitForTimeout(100);
    }
    check(isWhole(t.saved(`mealplan-${THIS}`), 'Use the freezer'), 'part of the week was lost');
  }),
  step(
    'a grocery list keeps its ingredients when its week does not load',
    everything,
    async (t) => {
      t.relays.silent = true;
      await t.page.goto(`${BASE}/my-kitchen/grocery/qa`);
      await shows(t.page, 'Coffee');
      // Longer than the planner waits for a silent relay, and then the save delay.
      await t.page.waitForTimeout(18000);
      const items = t.saved('grocery-qa')?.items.map((i) => i.name);
      check(!items, `opening the list saved it as ${JSON.stringify(items)}`);
      await shows(t.page, 'Harissa');
    }
  ),
  step('a normal week takes an edit', everything, async (t) => {
    await openPlanner(t.page);
    await shows(t.page, 'Baked Cod');
    await addLunch(t.page);
    check(isWhole(t.saved(`mealplan-${THIS}`), 'Use the freezer'), 'part of the week was lost');
  }),
  step('a new cook can start a plan', [], async (t) => {
    await openPlanner(t.page);
    await shows(t.page, EMPTY);
    await addLunch(t.page);
    check(t.saved(`mealplan-${THIS}`)?.days.wed.slots.lunch.text === 'Tacos', 'not saved');
  })
]);

await browser.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
