// Browser check (#1171): a planner change says it's saving from the edit until a relay
// has it, wherever the cook has scrolled, and says so when it isn't saved.
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/planner-status/demo.mjs
//   # another host: QA_URL=https://…   screenshots: SHOTS=/some/folder   Safari's engine: BROWSER=webkit
//   # one step: ONLY='refuse'
//
// Every step runs at phone and desktop size. Signs in with a key made for each, held by a
// pretend extension. Every relay is faked in the browser, so nothing is published.
import { finalizeEvent, generateSecretKey, getPublicKey, nip44 } from 'nostr-tools';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const SIZES = { phone: { width: 390, height: 844 }, desktop: { width: 1280, height: 800 } };
const SAVING = 'Saving… Keep Zap Cooking open.';
const SAVING_ELSEWHERE = 'Saving meal plan… Keep Zap Cooking open.';
const FAILED_ELSEWHERE = 'Meal plan not saved yet.';
const SAVED = 'Saved';
const SAVED_ELSEWHERE = 'Meal plan saved';
const dTag = (event) => event.tags.find((t) => t[0] === 'd')?.[1];
const check = (ok, message) => {
  if (!ok) throw new Error(message);
};
const browser = await playwright[process.env.BROWSER || 'chromium'].launch({
  executablePath: process.env.CHROME_PATH || undefined
});
let failed = 0;

async function open(size) {
  const secret = generateSecretKey();
  const pubkey = getPublicKey(secret);
  const key = nip44.getConversationKey(secret, pubkey);
  // reads / writes: 'ok', 'silent' or (writes) 'refuse'. ms: how long each answer takes.
  const t = { reads: 'ok', writes: 'ok', ms: 0, held: [], errors: [] };
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: SIZES[size] });
  t.close = () => context.close();
  await context.exposeFunction('__qa', (what, arg) =>
    what === 'encrypt'
      ? nip44.encrypt(arg, key)
      : what === 'decrypt'
        ? nip44.decrypt(arg, key)
        : finalizeEvent(arg, secret)
  );
  await context.addInitScript((me) => {
    localStorage.setItem('nostrcooking_loggedInPublicKey', me);
    localStorage.setItem('nostrcooking_authMethod', 'nip07');
    window.nostr = {
      getPublicKey: async () => me,
      signEvent: async ({ kind, created_at, tags, content }) =>
        window.__qa('sign', { kind, created_at, tags, content }),
      nip44: {
        encrypt: async (_peer, text) => window.__qa('encrypt', text),
        decrypt: async (_peer, text) => window.__qa('decrypt', text)
      }
    };
    // Every line the status reads out, and every line it shows, in order.
    window.__read = [];
    window.__shown = [];
    let wasRead = '';
    let wasShown = '';
    const look = () => {
      const all = [...document.querySelectorAll('p[role=status].sr-only')];
      const read = all.map((e) => e.textContent.trim()).join('');
      if (read !== wasRead && read) window.__read.push(read);
      wasRead = read;
      const el = document.querySelector('.status');
      const shown = el ? el.textContent.trim().replace(/\s+/g, ' ') : '';
      if (shown !== wasShown) window.__shown.push([performance.now(), shown]);
      wasShown = shown;
    };
    new MutationObserver(look).observe(document, {
      subtree: true,
      childList: true,
      characterData: true
    });
  }, pubkey);
  await context.route('**/api/**', (route) => route.fulfill({ status: 503, json: {} }));
  await context.routeWebSocket(/.*/, (ws) => {
    const send = (message, ms) =>
      setTimeout(() => {
        try {
          ws.send(JSON.stringify(message));
        } catch {
          /* closed */
        }
      }, ms);
    ws.onMessage((raw) => {
      const [type, id, ...filters] = JSON.parse(String(raw));
      const plan = type === 'EVENT' && id.kind === 30078;
      const { ms } = t;
      if (type === 'EVENT') {
        if (plan && t.writes === 'silent') return;
        const ok = !(plan && t.writes === 'refuse');
        // The same save goes to several relays.
        const take = () => t.held.some((e) => e.id === id.id) || t.held.push(id);
        if (plan && ok) setTimeout(take, ms);
        return send(['OK', id.id, ok, ''], ms);
      }
      if (type !== 'REQ' || t.reads === 'silent') return;
      for (const f of filters) {
        if (!f.kinds?.includes(30078)) continue;
        for (const d of f['#d'] ?? []) {
          const [newest] = t.held
            .filter((e) => dTag(e) === d)
            .sort((a, b) => b.created_at - a.created_at);
          if (newest) send(['EVENT', id, newest], ms);
        }
      }
      send(['EOSE', id], ms);
    });
  });
  const page = (t.page = await context.newPage());
  page.setDefaultTimeout(45000);
  page.on('pageerror', (e) => t.errors.push(e.message));
  await page.goto(`${BASE}/my-kitchen/planner`);
  await page
    .getByRole('button', { name: /^Monday Dinner/ })
    .first()
    .waitFor();
  await page.waitForTimeout(500);

  t.meal = async (day, text) => {
    await page
      .getByRole('button', { name: new RegExp(`^${day} Dinner`) })
      .first()
      .click();
    await page.getByPlaceholder('e.g. Leftovers, Eating out…').fill(text);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
  };
  t.line = () =>
    page.evaluate(
      () => document.querySelector('.status')?.textContent.trim().replace(/\s+/g, ' ') ?? ''
    );
  t.waitLine = (text) =>
    page.waitForFunction(
      (want) =>
        (document.querySelector('.status')?.textContent.trim().replace(/\s+/g, ' ') ?? '') === want,
      text,
      { polling: 20 }
    );
  t.read = () => page.evaluate(() => window.__read);
  t.notice = () => page.locator('#planner-save-notice');
  t.texts = () =>
    t.held.map((e) =>
      Object.values(JSON.parse(nip44.decrypt(e.content, key)).days).map(
        (d) => d.slots?.dinner?.text
      )
    );
  /** In view, on top, and clear of the menu, the + button and Back to top, at both ends of the page. */
  t.clear = async () => {
    for (const where of ['top', 'middle', 'bottom']) {
      await page.evaluate((to) => {
        const s = document.getElementById('app-scroll');
        s.scrollTop = to === 'top' ? 0 : to === 'middle' ? s.scrollHeight / 2 : s.scrollHeight;
      }, where);
      await page.waitForTimeout(250);
      const bad = await page.evaluate(() => {
        const el = document.querySelector('.status');
        if (!el) return 'no status';
        const a = el.getBoundingClientRect();
        if (a.left < 0 || a.top < 0 || a.right > innerWidth || a.bottom > innerHeight) {
          return `outside the screen: ${JSON.stringify(a)}`;
        }
        const others =
          '.bottom-nav-ios, .create-trigger, .scroll-to-top-btn, .app-banner, .promo-bar';
        for (const other of document.querySelectorAll(others)) {
          const b = other.getBoundingClientRect();
          if (!b.width || !b.height) continue;
          if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) {
            return `covers ${other.className}`;
          }
        }
        return '';
      });
      check(!bad, `at the ${where}: ${bad}`);
    }
  };
  t.tab = (name) =>
    page.locator(`a[href="/my-kitchen/${name}"]`).filter({ visible: true }).first().click();
  return t;
}
const same = (got, want, what) =>
  check(
    JSON.stringify(got) === JSON.stringify(want),
    `${what}: ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`
  );

const steps = {
  'slow relays: saving from the edit until one has it, then saved for 2 seconds': async (
    t,
    shot
  ) => {
    t.ms = 1000;
    await t.meal('Sunday', 'Curry');
    await t.page.waitForTimeout(100);
    check((await t.line()) === SAVING, `just after the edit: "${await t.line()}"`);
    await t.page.waitForTimeout(500); // the editor closing
    await shot('saving');
    await t.clear();
    while (!t.held.length) {
      check((await t.line()) === SAVING, `before a relay had it: "${await t.line()}"`);
      await t.page.waitForTimeout(50);
    }
    await t.waitLine(SAVED);
    await shot('saved');
    await t.waitLine('');
    const shown = await t.page.evaluate(() => window.__shown);
    const ms = shown.at(-1)[0] - shown.at(-2)[0];
    check(ms > 1800 && ms < 3000, `"Saved" showed for ${ms | 0} ms`);
    same(await t.read(), [SAVING, SAVED], 'read out');
  },
  'silent relays: saving, then only the full notice, then Retry': async (t, shot) => {
    t.reads = 'silent';
    await t.meal('Sunday', 'Curry');
    await t.waitLine(SAVING);
    await t.notice().waitFor();
    for (const top of [0, 1e6]) {
      await t.page.evaluate((y) => (document.getElementById('app-scroll').scrollTop = y), top);
      await t.page.waitForTimeout(250);
      same(await t.line(), '', 'the status, with the notice on screen');
    }
    await shot('full notice');
    t.reads = 'ok';
    t.ms = 300;
    await t.page.getByRole('button', { name: 'Retry', exact: true }).click();
    await t.waitLine(SAVING);
    await t.waitLine(SAVED);
    check(t.held.length === 1, `${t.held.length} saves`);
    same(await t.read(), [SAVING, SAVING, SAVED], 'read out');
  },
  'relays refuse: another week and Grocery say so, and View goes back to the notice': async (
    t,
    shot
  ) => {
    t.writes = 'refuse';
    await t.meal('Sunday', 'Curry');
    await t.notice().waitFor();
    await t.page.getByRole('button', { name: 'Next week' }).click();
    await t.waitLine(`${FAILED_ELSEWHERE} View`);
    await t.clear();
    await shot('another week');
    const view = t.page.getByRole('button', { name: `${FAILED_ELSEWHERE} View` });
    await view.click();
    await t.notice().waitFor();
    check(
      await t.notice().evaluate((e) => e === document.activeElement),
      'the notice is not focused'
    );
    same(await t.line(), '', 'the status, back on the week');
    await t.tab('grocery');
    await t.waitLine(`${FAILED_ELSEWHERE} View`);
    await t.clear();
    await shot('grocery');
    // Long enough for it to be sent again by itself: that isn't read out.
    const before = (await t.read()).length;
    await t.page.waitForTimeout(12000);
    check((await t.read()).length === before, `read out again: ${await t.read()}`);
    await view.click();
    await t.page.waitForURL('**/my-kitchen/planner');
    await t.notice().waitFor();
    check(
      await t.notice().evaluate((e) => {
        const r = e.getBoundingClientRect();
        return r.top >= 0 && r.bottom <= innerHeight;
      }),
      'the notice is out of view'
    );
    t.writes = 'ok';
    await t.page.getByRole('button', { name: 'Retry', exact: true }).click();
    await t.waitLine(SAVED);
  },
  'an edit during a save: never "Saved" until both are on a relay': async (t) => {
    t.ms = 500;
    await t.meal('Saturday', 'Rice');
    await t.page.waitForTimeout(3000);
    await t.meal('Sunday', 'Curry');
    await t.waitLine(SAVED);
    const last = t.texts().at(-1);
    check(last.includes('Rice') && last.includes('Curry'), `relays hold ${last}`);
    same(await t.read(), [SAVING, SAVED], 'read out');
  },
  'to Grocery during a save: saving, then saved': async (t, shot) => {
    t.ms = 700;
    await t.meal('Sunday', 'Curry');
    await t.tab('grocery');
    await t.waitLine(SAVING_ELSEWHERE);
    await t.clear();
    await shot('grocery saving');
    await t.waitLine(SAVED_ELSEWHERE);
    check(t.held.length === 1, `${t.held.length} saves`);
  }
};

const waiting = Object.entries(steps)
  .filter(([name]) => name.includes(process.env.ONLY || ''))
  .flatMap(([name, run]) => Object.keys(SIZES).map((size) => ({ name, run, size })));
const worker = async () => {
  for (let next; (next = waiting.shift());) {
    const { name, run, size } = next;
    let t;
    const shot = (label) =>
      process.env.SHOTS &&
      t.page.screenshot({
        path: `${process.env.SHOTS}/${`${size} ${label}`.replace(/\W+/g, '-')}.png`
      });
    try {
      t = await open(size);
      await run(t, shot);
      check(!t.errors.length, `page errors: ${t.errors}`);
      console.log(`PASS ${size}: ${name}`);
    } catch (e) {
      failed += 1;
      if (t) await shot(`FAILED ${name.slice(0, 20)}`);
      console.log(
        `FAIL ${size}: ${name}\n     ${String(e.message).split('\n').slice(0, 3).join(' ')}`
      );
    } finally {
      await t?.close();
    }
  }
};
await Promise.all(Array.from({ length: Number(process.env.AT_ONCE) || 3 }, worker));
await browser.close();
console.log(failed ? `${failed} failed` : 'All passed');
process.exit(failed ? 1 : 0);
