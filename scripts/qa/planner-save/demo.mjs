// Browser check (#1140): saving a week looks for a newer version first, saved on
// another device, and puts the cook's changes on top of it.
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/planner-save/demo.mjs
//   # another host: QA_URL=https://…   screenshots: SHOTS=/some/folder   Safari's engine: BROWSER=webkit
//   # one step: ONLY='every relay refuses'   how many at once: AT_ONCE=1
//
// Signs in with keys made for the run, held by a pretend extension. Every relay
// is faked in the browser, so nothing is published.
import { finalizeEvent, generateSecretKey, getPublicKey, nip44 } from 'nostr-tools';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const cook = (secret = generateSecretKey()) => {
  const pubkey = getPublicKey(secret);
  return { secret, pubkey, key: nip44.getConversationKey(secret, pubkey) };
};
const alice = cook();
const bob = cook();
const dTag = (event) => event.tags.find((t) => t[0] === 'd')?.[1];

const browser = await playwright[process.env.BROWSER || 'chromium'].launch({
  executablePath: process.env.CHROME_PATH || undefined
});
let failed = 0;
const check = (ok, message) => {
  if (!ok) throw new Error(message);
};

/** Relays every device shares. Each keeps the newest version of a week, as relays do. */
const newRelays = () => ({
  events: [],
  saves: 0,
  refuses: false,
  take(event) {
    if (this.events.some((e) => e.id === event.id)) return;
    this.saves += 1;
    this.events.push(event);
  },
  newest(d, pubkey = alice.pubkey) {
    return this.events
      .filter((e) => dTag(e) === d && e.pubkey === pubkey)
      .sort((a, b) => b.created_at - a.created_at)[0];
  }
});

/** One device: its own browser, with its own extension. */
async function device(relays, who = alice) {
  const t = { offline: false, sockets: new Set(), asks: 0, onAsk: async () => {}, dialogs: 0 };
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 390, height: 844 },
    hasTouch: true
  });
  await context.exposeFunction('__qa', async (what, arg) => {
    if (what === 'encrypt') return nip44.encrypt(arg, who.key);
    if (what === 'decrypt') return nip44.decrypt(arg, who.key);
    if (arg.kind === 30078) await t.onAsk(++t.asks);
    return finalizeEvent(arg, who.secret);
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
  }, who.pubkey);
  await context.route('**/api/**', (route) => route.fulfill({ status: 503, json: {} }));
  await context.routeWebSocket(/.*/, (ws) => {
    if (t.offline) return void ws.close();
    t.sockets.add(ws);
    ws.onMessage((raw) => {
      if (t.offline) return;
      const [type, id, ...filters] = JSON.parse(String(raw));
      if (type === 'EVENT') {
        const plan = id.kind === 30078;
        if (plan && !relays.refuses) relays.take(id);
        return ws.send(JSON.stringify(['OK', id.id, !(plan && relays.refuses), '']));
      }
      if (type !== 'REQ') return;
      for (const f of filters) {
        if (!f.kinds?.includes(30078)) continue;
        for (const d of f['#d'] ?? []) {
          const found = f.authors?.length === 1 && relays.newest(d, f.authors[0]);
          if (found) ws.send(JSON.stringify(['EVENT', id, found]));
        }
      }
      ws.send(JSON.stringify(['EOSE', id]));
    });
  });
  t.context = context;
  t.page = await context.newPage();
  t.page.on('dialog', (d) => {
    t.dialogs += 1;
    return d.dismiss();
  });
  await t.page.goto(`${BASE}/my-kitchen/planner`);
  await t.page
    .getByRole('button', { name: /^Monday Dinner/ })
    .first()
    .waitFor({ timeout: 45000 });

  t.goOffline = async () => {
    t.offline = true;
    for (const ws of t.sockets) ws.close();
    t.sockets.clear();
    await context.setOffline(true);
  };
  t.goOnline = async () => {
    t.offline = false;
    await context.setOffline(false);
  };
  t.meal = async (day, text) => {
    await t.page
      .getByRole('button', { name: new RegExp(`^${day} Dinner`) })
      .first()
      .click();
    await t.page.getByPlaceholder('e.g. Leftovers, Eating out…').fill(text);
    await t.page.getByRole('button', { name: 'Save', exact: true }).click();
  };
  t.weekNote = async (text) => {
    await t.page.getByRole('button', { name: 'Week notes…' }).click();
    await t.page.getByPlaceholder('Notes for this week…').fill(text);
    await t.page.getByRole('button', { name: 'Save', exact: true }).click();
  };
  const seen = (text) => t.page.getByText(text).filter({ visible: true }).first();
  t.shows = (text) => seen(text).waitFor({ timeout: 45000 });
  t.gone = (text) => seen(text).waitFor({ state: 'hidden', timeout: 45000 });
  t.tap = (name) => t.page.getByRole('button', { name, exact: true }).click();
  return t;
}

/** The dinners and week note relays hold for the one week that was saved. */
function held(relays, who = alice) {
  const weeks = new Set(relays.events.filter((e) => e.pubkey === who.pubkey).map(dTag));
  check(weeks.size <= 1, `more than one week was saved: ${[...weeks]}`);
  const [d] = weeks;
  if (!d) return {};
  const plan = JSON.parse(nip44.decrypt(relays.newest(d, who.pubkey).content, who.key));
  const meals = {};
  for (const [day, { slots }] of Object.entries(plan.days)) {
    if (slots?.dinner) meals[day] = slots.dinner.text;
  }
  if (plan.notes) meals.notes = plan.notes;
  return meals;
}
const sorted = (meals) => JSON.stringify(Object.entries(meals).sort());
async function holds(relays, meals) {
  const end = Date.now() + 60000;
  while (sorted(held(relays)) !== sorted(meals)) {
    check(Date.now() < end, `relays hold ${sorted(held(relays))}, expected ${sorted(meals)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const step = (name, run) => ({ name, run });
async function runStep({ name, run }) {
  const relays = newRelays();
  const devices = [];
  const open = async (who) => {
    const d = await device(relays, who);
    devices.push(d);
    return d;
  };
  const shot = (d, label) =>
    process.env.SHOTS &&
    d.page.screenshot({ path: `${process.env.SHOTS}/${label.replace(/\W+/g, '-')}.png` });
  try {
    await run({ relays, open, shot });
    console.log(`PASS ${name}`);
  } catch (e) {
    failed += 1;
    for (const [i, d] of devices.entries()) await shot(d, `FAILED ${name} ${i}`);
    console.log(`FAIL ${name}\n     ${String(e.message).split('\n').slice(0, 3).join(' ')}`);
  } finally {
    await Promise.all(devices.map((d) => d.context.close()));
  }
}

/** Two devices have Monday's Cod. One changes Monday to Curry, and adds Thursday. */
async function bothChanged({ relays, open }) {
  const first = await open();
  await first.meal('Monday', 'Cod');
  await holds(relays, { mon: 'Cod' });
  const mine = await open();
  await mine.shows('Cod');
  await first.meal('Monday', 'Curry');
  await first.meal('Thursday', 'Pizza');
  await holds(relays, { mon: 'Curry', thu: 'Pizza' });
  await mine.meal('Monday', 'Pie');
  await mine.meal('Tuesday', 'Soup');
  await mine.shows('Monday dinner was changed here and somewhere else');
  return { first, mine };
}

const steps = [
  step('two devices: every change is kept', async ({ relays, open }) => {
    const [a, b] = [await open(), await open()];
    await a.meal('Monday', 'Cod');
    await holds(relays, { mon: 'Cod' });
    await b.meal('Tuesday', 'Soup');
    await holds(relays, { mon: 'Cod', tue: 'Soup' });
    await b.shows('Cod');
    await a.weekNote('Guests on Friday');
    await holds(relays, { mon: 'Cod', tue: 'Soup', notes: 'Guests on Friday' });
    await a.shows('Soup');
  }),
  step('the same meal on both: nothing is saved until Keep mine', async (s) => {
    const { mine } = await bothChanged(s);
    await holds(s.relays, { mon: 'Curry', thu: 'Pizza' });
    await s.shot(mine, 'choice');
    await mine.tap('See the other version');
    await mine.shows('Showing the other version');
    await mine.shows('Curry');
    await s.shot(mine, 'choice other');
    await mine.tap('See mine');
    await mine.tap('Keep mine');
    await holds(s.relays, { mon: 'Pie', tue: 'Soup', thu: 'Pizza' });
    await mine.gone('changed here and somewhere else');
  }),
  step('the same meal on both: Use the other version keeps the rest', async (s) => {
    const { mine } = await bothChanged(s);
    await mine.tap('Use the other version');
    await holds(s.relays, { mon: 'Curry', tue: 'Soup', thu: 'Pizza' });
    await mine.gone('changed here and somewhere else');
    await mine.shows('Curry');
  }),
  step('offline: says so, asks before leaving, and sends it once back', async (s) => {
    const a = await s.open();
    await a.meal('Monday', 'Cod');
    await holds(s.relays, { mon: 'Cod' });
    const b = await s.open();
    await b.shows('Cod');
    await a.goOffline();
    await a.meal('Tuesday', 'Soup');
    await a.shows("Your changes to this week aren't saved yet");
    await s.shot(a, 'unsaved');
    await b.meal('Wednesday', 'Rice');
    await holds(s.relays, { mon: 'Cod', wed: 'Rice' });
    await a.page.close({ runBeforeUnload: true });
    await new Promise((r) => setTimeout(r, 500));
    check(a.dialogs === 1 && !a.page.isClosed(), `it asked ${a.dialogs} times`);
    await a.goOnline();
    await holds(s.relays, { mon: 'Cod', tue: 'Soup', wed: 'Rice' });
    await a.gone("Your changes to this week aren't saved yet");
    await a.shows('Rice');
  }),
  step('every relay refuses: not saved, and the signer is asked only once', async (s) => {
    const a = await s.open();
    s.relays.refuses = true;
    await a.meal('Tuesday', 'Soup');
    await a.shows("Your changes to this week aren't saved yet");
    await a.tap('Retry');
    await a.page.waitForTimeout(3000);
    await a.shows("Your changes to this week aren't saved yet");
    s.relays.refuses = false;
    await holds(s.relays, { tue: 'Soup' });
    check(a.asks === 1, `the signer was asked ${a.asks} times`);
  }),
  step('saved somewhere else while the signer asks: both are kept', async (s) => {
    const a = await s.open();
    const b = await s.open();
    let approve;
    a.onAsk = (ask) => (ask === 1 ? new Promise((r) => (approve = r)) : undefined);
    await a.meal('Tuesday', 'Soup');
    while (!approve) await a.page.waitForTimeout(50);
    await b.meal('Thursday', 'Pizza');
    await holds(s.relays, { thu: 'Pizza' });
    approve();
    await holds(s.relays, { tue: 'Soup', thu: 'Pizza' });
    check(a.asks === 2, `the signer was asked ${a.asks} times`);
  }),
  step('the signer says no: says so, and asks again only on Retry', async (s) => {
    const a = await s.open();
    a.onAsk = async (ask) => {
      if (ask === 1) throw new Error('User rejected the request');
    };
    await a.meal('Tuesday', 'Soup');
    await a.shows("Your signer didn't approve this save");
    await a.page.waitForTimeout(7000);
    check(a.asks === 1, `the signer was asked ${a.asks} times`);
    await a.tap('Retry');
    await holds(s.relays, { tue: 'Soup' });
  }),
  step("another account's week is never touched", async (s) => {
    const a = await s.open();
    await a.meal('Monday', 'Cod');
    await holds(s.relays, { mon: 'Cod' });
    const b = await s.open(bob);
    await b.meal('Tuesday', 'Soup');
    const end = Date.now() + 30000;
    while (held(s.relays, bob).tue !== 'Soup') {
      check(Date.now() < end, "Bob's was not saved");
      await b.page.waitForTimeout(50);
    }
    check(sorted(held(s.relays)) === sorted({ mon: 'Cod' }), "Alice's week changed");
  })
];
// A few at a time: every step opens up to two browsers, and a busy computer makes them slow.
const waiting = steps.filter((s) => s.name.includes(process.env.ONLY || ''));
const worker = async () => {
  for (let next; (next = waiting.shift());) await runStep(next);
};
await Promise.all(Array.from({ length: Number(process.env.AT_ONCE) || 3 }, worker));
await browser.close();
console.log(failed ? `${failed} failed` : 'All passed');
process.exit(failed ? 1 : 0);
