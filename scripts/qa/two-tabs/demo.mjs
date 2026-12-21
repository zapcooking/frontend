// Browser check (#1216): two tabs of one account change the pantry, a grocery list or
// a week at the same moment. Both changes have to reach relays. And a list that's deleted
// in one tab doesn't come back from the other (#1212).
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/two-tabs/demo.mjs
//   # another host: QA_URL=https://…   Safari's engine: BROWSER=webkit
import { finalizeEvent, nip44 } from 'nostr-tools';
import { goTo } from '../lib/goTo.mjs';
import { BASE, runSteps, same, tag, until } from '../lib/kept.mjs';

const dates = { createdAt: 1, updatedAt: 1 };
/** This week, as the app names it: the first page shows it. */
function thisWeek() {
  const day = new Date();
  day.setHours(12, 0, 0, 0);
  day.setDate(day.getDate() + 4 - (day.getDay() || 7));
  const first = new Date(day.getFullYear(), 0, 1, 12);
  const week = Math.ceil(((day - first) / 86400000 + 1) / 7);
  return `${day.getFullYear()}-W${String(week).padStart(2, '0')}`;
}
const addTo = (placeholder) => async (t, name, page) => {
  await page.getByPlaceholder(placeholder).fill(name);
  await page.getByPlaceholder(placeholder).press('Enter');
};
const DAYS = { Milk: 'mon', Tea: 'tue', Oil: 'wed' };
const LONG = { Tea: 'Tuesday', Oil: 'Wednesday' };

const kinds = {
  pantry: {
    path: '/my-kitchen/pantry',
    d: 'pantry',
    body: {
      ...{ schemaVersion: 1, ...dates },
      items: [{ id: 'Milk', name: 'Milk', normalizedName: 'milk', ...dates }]
    },
    add: addTo(/^Add ingredient/),
    names: (body) => body.items.map((i) => i.name)
  },
  groceries: {
    path: '/my-kitchen/grocery/shop',
    d: 'grocery-shop',
    body: {
      ...{ id: 'shop', title: 'Shop', recipeLinks: [], ...dates },
      items: [
        {
          ...{ id: 'Milk', name: 'Milk', quantity: '', category: 'other', checked: false },
          ...{ addedAt: 1, origin: 'manual' }
        }
      ]
    },
    add: addTo('Add an item...'),
    names: (body) => body.items.map((i) => i.name)
  },
  'meal plan': {
    path: '/my-kitchen/planner',
    d: `mealplan-${thisWeek()}`,
    body: {
      ...{ schemaVersion: 1, week: thisWeek(), ...dates },
      days: { [DAYS.Milk]: { slots: { dinner: { type: 'text', text: 'Milk' } } } }
    },
    async add(t, name, page) {
      await page
        .getByRole('button', { name: new RegExp(`^${LONG[name]} Dinner`) })
        .first()
        .click();
      await page.getByPlaceholder('e.g. Leftovers, Eating out…').fill(name);
      await page.getByRole('button', { name: 'Save', exact: true }).click();
    },
    names: (body) => Object.values(body.days).map((d) => d.slots?.dinner?.text)
  }
};

function tabs(t) {
  const { anna } = t;
  t.ready = async () => {};
  t.open = async (kind) => {
    const event = {
      ...{ kind: 30078, created_at: Math.floor(Date.now() / 1000) - 1000, tags: [['d', kind.d]] },
      content: nip44.encrypt(JSON.stringify(kind.body), anna.key)
    };
    t.held.push(finalizeEvent(event, anna.secret));
    t.namesIn = (e) => kind.names(JSON.parse(nip44.decrypt(e.content, anna.key))).sort();
    await t.visit(anna, kind.path);
    await t.sees('Milk');
    t.other = await t.newPage();
    await goTo(t.other, `${BASE}${kind.path}`);
    await t.sees('Milk', t.other);
  };
  /** Both changes are what relays have, and neither tab has anything left to save. */
  t.bothSaved = async (kind) => {
    const newest = () =>
      t.held.filter((e) => tag(e, 'd') === kind.d).sort((a, b) => b.created_at - a.created_at)[0];
    await t.keeps(0);
    same(t.namesIn(newest()), ['Milk', 'Oil', 'Tea'], 'what relays have');
    for (const page of [t.page, t.other]) {
      same(await page.locator('#kitchen-save-notice').count(), 0, 'notices');
    }
    await t.visit(anna, kind.path);
    for (const name of ['Milk', 'Oil', 'Tea']) await t.sees(name);
  };
}

const steps = {};
for (const [name, kind] of Object.entries(kinds)) {
  steps[`${name}: changed in two tabs while offline, and both save once online`] = async (t) => {
    await t.open(kind);
    await t.context.setOffline(true);
    await kind.add(t, 'Tea', t.page);
    await kind.add(t, 'Oil', t.other);
    await t.keeps(2);
    // Both tabs have tried by now, and wait for the connection.
    for (const page of [t.page, t.other]) {
      await until(() => page.locator('#kitchen-save-notice').count(), 'the notice');
    }
    await t.context.setOffline(false);
    await t.bothSaved(kind);
  };
  steps[`${name}: relays return the first save late`] = async (t) => {
    await t.open(kind);
    t.hides = (e) => {
      if (tag(e, 'd') !== kind.d) return false;
      const names = t.namesIn(e);
      return names.length === 2;
    };
    await kind.add(t, 'Tea', t.page);
    await t.keeps(0);
    await kind.add(t, 'Oil', t.other);
    await until(() => t.held.length > 2, 'the second save');
    await t.bothSaved(kind);
  };
}

for (const [name, saved] of [
  ['groceries: deleted in one tab, and changed in the other', false],
  ['groceries: saved and deleted in one tab, and changed in the other', true]
]) {
  steps[`${name}: it stays deleted`] = async (t) => {
    const kind = kinds.groceries;
    await t.open(kind);
    // Relays built on khatru apply a deletion, and don't return it.
    t.hides = (e) =>
      t.deletions.some(
        (d) =>
          d.created_at >= e.created_at &&
          d.tags.some((x) => x[0] === 'a' && x[1].endsWith(`:${tag(e, 'd')}`))
      );
    if (saved) {
      await kind.add(t, 'Tea', t.page);
      await until(() => t.held.length > 1, 'the save');
      await t.keeps(0);
    }
    await t.page.getByRole('button', { name: 'Delete list' }).first().click();
    await t.page.getByRole('button', { name: 'Delete List', exact: true }).last().click();
    await until(() => t.deletions.length > 0, 'the deletion');
    await t.page.waitForURL(/grocery$/);
    const before = t.held.length;
    await kind.add(t, 'Oil', t.other);
    await until(() => t.other.locator('#kitchen-save-notice').count(), 'the question');
    same(t.held.length, before, 'saves after the deletion');
  };
}

await runSteps(steps, kinds.pantry.path, tabs);
