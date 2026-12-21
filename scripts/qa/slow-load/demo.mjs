// Browser check (#1212): the lists or weeks load slowly, an edit is sent meanwhile, and
// the load then finds a version another device saved. Both changes have to be kept.
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/slow-load/demo.mjs
//   # another host: QA_URL=https://…   Safari's engine: BROWSER=webkit
import { finalizeEvent, nip44 } from 'nostr-tools';
import { check, pause, runSteps, same, tag, until } from '../lib/kept.mjs';

const PLANNER = '/my-kitchen/planner';
const LISTS = '/my-kitchen/grocery';

function slow(t) {
  const { anna } = t;
  const start = Math.floor(Date.now() / 1000) - 1000;
  const event = (d, body, at) =>
    finalizeEvent(
      {
        kind: 30078,
        created_at: at,
        tags: [['d', d]],
        content: nip44.encrypt(JSON.stringify(body), anna.key)
      },
      anna.secret
    );
  const newest = (prefix) =>
    t.held
      .filter((e) => e.kind === 30078 && tag(e, 'd').startsWith(prefix))
      .sort((a, b) => b.created_at - a.created_at)[0];
  const body = (prefix) => JSON.parse(nip44.decrypt(newest(prefix).content, anna.key));

  t.list = (names) => ({
    ...{ id: 'shop', title: 'Shop', recipeLinks: [] },
    items: names.map((name) => ({
      ...{ id: name, name, quantity: '', category: 'other', checked: false, addedAt: 1 },
      origin: 'manual'
    }))
  });
  t.items = () => body('grocery-shop').items.map((i) => i.name);
  t.dinners = () =>
    Object.fromEntries(
      Object.entries(body('mealplan-').days)
        .filter(([, d]) => d.slots?.dinner)
        .map(([day, d]) => [day, d.slots.dinner.text])
        .sort()
    );
  t.ready = async () => {};
  t.saveList = (names, at = start) => t.held.push(event('grocery-shop', t.list(names), at));

  /** While true, a load's requests wait. The ones a save makes ask for one record, and don't. */
  t.holdLoads = false;
  const loads = [];
  const sockets = new Set();
  t.oks = [];
  const isLoad = (filters) =>
    filters.length === 1 && filters[0].kinds?.includes(30078) && filters[0]['#d']?.length !== 1;
  const answer = (send, id, filters, held) => {
    for (const f of filters) {
      for (const e of held) {
        if (f.kinds && !f.kinds.includes(e.kind)) continue;
        if (f.authors && !f.authors.includes(e.pubkey)) continue;
        if (f.until !== undefined && e.created_at > f.until) continue;
        if (f['#d'] && !f['#d'].includes(tag(e, 'd'))) continue;
        if (f['#a'] && !f['#a'].includes(tag(e, 'a'))) continue;
        const replaced = held.some(
          (o) => o.kind === e.kind && tag(o, 'd') === tag(e, 'd') && o.created_at > e.created_at
        );
        if (e.kind === 30078 && replaced) continue;
        send(['EVENT', id, e]);
      }
    }
    send(['EOSE', id]);
  };
  // Takes over from the one in kept.mjs: the last route added goes first.
  t.routed = t.context.routeWebSocket(/.*/, (ws) => {
    sockets.add(ws);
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
        if (id.kind === 30078 && !t.held.some((e) => e.id === id.id)) t.held.push(id);
        const ok = () => send(['OK', id.id, true, '']);
        if (id.kind === 30078 && t.writes === 'quiet') t.oks.push(ok);
        else ok();
      } else if (type === 'REQ') {
        if (t.holdLoads && isLoad(filters)) loads.push((held) => answer(send, id, filters, held));
        else answer(send, id, filters, t.held);
      }
    });
  });

  /** Pull to refresh. Plain events, because not every engine here has `Touch`. */
  t.pull = () =>
    t.page.evaluate(() => {
      window.scrollTo(0, 0);
      document.querySelector('#app-scroll')?.scrollTo(0, 0);
      const target = document.querySelector('.pull-content');
      const touch = (type, y) => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        event.touches = type === 'touchend' ? [] : [{ clientX: 195, clientY: y }];
        target.dispatchEvent(event);
      };
      touch('touchstart', 200);
      for (let y = 220; y <= 600; y += 20) touch('touchmove', y);
      touch('touchend', 600);
    });
  t.slowLoad = async (begin) => {
    t.holdLoads = true;
    await begin();
    await until(() => loads.length > 0, 'the slow load');
  };
  /**
   * Runs `edit` and waits until a relay has it. Another device's version then gets there,
   * dated before or after it; the load answers with that; and the relay says the edit is saved.
   */
  t.foundWhileSending = async (d, edit, theirs, which) => {
    const base = newest(d);
    t.writes = 'quiet';
    const before = t.held.length;
    await edit();
    await until(() => t.held.length > before && t.oks.length > 0, 'the edit being sent');
    const mine = newest(d);
    const at = which === 'older' ? base.created_at + 1 : mine.created_at + 5;
    const other = event(tag(base, 'd'), theirs, at);
    check(which === 'older' ? at < mine.created_at : at > mine.created_at, 'the dates');
    const without = t.held.filter((e) => e.id !== mine.id);
    t.held.push(other);
    loads.splice(0).forEach((load) => load([...without, other]));
    t.holdLoads = false;
    await pause(600);
    t.writes = 'ok';
    t.oks.splice(0).forEach((ok) => ok());
  };
  t.kitchenSaved = async () => {
    await t.keeps(0);
    same(await t.notice().count(), 0, 'notices');
  };
  t.meal = async (day, text) => {
    await t.page
      .getByRole('button', { name: new RegExp(`^${day} Dinner`) })
      .first()
      .click();
    await t.page.getByPlaceholder('e.g. Leftovers, Eating out…').fill(text);
    await t.button('Save').click();
  };
  t.week = async () => {
    await t.page
      .getByRole('button', { name: /^Monday Dinner/ })
      .first()
      .waitFor();
    await t.meal('Monday', 'Cod');
    await until(() => newest('mealplan-') && t.dinners().mon === 'Cod', 'the first save');
    await t.keeps(0);
  };
  /** The week as another device would save it. */
  t.weekWith = (dinners) => {
    const week = body('mealplan-');
    for (const [day, text] of Object.entries(dinners)) {
      week.days[day] = { ...week.days[day], slots: { dinner: { type: 'text', text } } };
    }
    return week;
  };
}

const list = async (t, shot, which) => {
  t.saveList(['Milk']);
  await t.visit(t.anna, LISTS);
  await t.sees('Shop');
  await t.slowLoad(t.pull);
  await t.page.getByText('Shop', { exact: true }).filter({ visible: true }).first().click();
  await t.sees('Milk');
  await t.foundWhileSending(
    'grocery-shop',
    async () => {
      await t.page.getByPlaceholder('Add an item...').fill('Tea');
      await t.page.getByPlaceholder('Add an item...').press('Enter');
    },
    t.list(['Milk', 'Eggs']),
    which
  );
  await until(() => `${t.items()}` === 'Milk,Eggs,Tea', 'both items on relays');
  await t.sees('Eggs');
  await t.sees('Tea');
  await t.kitchenSaved();
  await shot(`grocery ${which}`);
  await t.visit(t.anna, `${LISTS}/shop`);
  for (const name of ['Milk', 'Eggs', 'Tea']) await t.sees(name);
};

const week = async (t, shot, which) => {
  await t.visit(t.anna, PLANNER);
  await t.week();
  await t.slowLoad(t.pull);
  await t.foundWhileSending(
    'mealplan-',
    () => t.meal('Tuesday', 'Soup'),
    t.weekWith({ thu: 'Pizza' }),
    which
  );
  const all = { mon: 'Cod', thu: 'Pizza', tue: 'Soup' };
  await until(() => JSON.stringify(t.dinners()) === JSON.stringify(all), 'both dinners on relays');
  for (const meal of Object.values(all)) await t.sees(meal);
  await t.kitchenSaved();
  await shot(`planner ${which}`);
  await t.visit(t.anna, PLANNER);
  for (const meal of Object.values(all)) await t.sees(meal);
};

const steps = {};
for (const which of ['older', 'newer']) {
  steps[`groceries, a version dated ${which}: both items are kept`] = (t, shot) =>
    list(t, shot, which);
  steps[`meal plan, a version dated ${which}: both dinners are kept`] = (t, shot) =>
    week(t, shot, which);
  steps[`meal plan, the same dinner changed (${which}): the cook chooses`] = async (t, shot) => {
    await t.visit(t.anna, PLANNER);
    await t.week();
    await t.slowLoad(t.pull);
    await t.foundWhileSending(
      'mealplan-',
      () => t.meal('Monday', 'Soup'),
      t.weekWith({ mon: 'Curry', thu: 'Pizza' }),
      which
    );
    await t.button('Keep mine').waitFor();
    await shot(`planner choice ${which}`);
    await t.button('Keep mine').click();
    const all = { mon: 'Soup', thu: 'Pizza' };
    await until(() => JSON.stringify(t.dinners()) === JSON.stringify(all), 'the choice on relays');
    await t.kitchenSaved();
  };
}
steps['groceries: closed before it was sent, back while the lists load slowly'] = async (t) => {
  t.saveList(['Milk']);
  await t.visit(t.anna, `${LISTS}/shop`);
  await t.sees('Milk');
  await t.page.getByPlaceholder('Add an item...').fill('Tea');
  await t.page.getByPlaceholder('Add an item...').press('Enter');
  await t.keeps(1);
  await t.foundWhileSending(
    'grocery-shop',
    () => t.slowLoad(() => t.visit(t.anna, `${LISTS}/shop`)),
    t.list(['Milk', 'Eggs']),
    'older'
  );
  await until(() => `${t.items()}` === 'Milk,Eggs,Tea', 'both items on relays');
  await t.sees('Eggs');
  await t.kitchenSaved();
};

await runSteps(steps, PLANNER, slow);
