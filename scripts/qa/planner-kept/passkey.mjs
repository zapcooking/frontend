// Browser check (#1171): a planner change left unsent by a passkey account. While the passkey
// is locked nothing of it is shown or sent. Unlocking brings it back and sends it once.
// "Forget this login" warns about it, then deletes it with the login.
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/planner-kept/passkey.mjs
//   # another host: QA_URL=https://…   screenshots: SHOTS=/some/folder   one step: ONLY=forget
//
// The app is served at zap.cooking, because passkeys only work there. Throwaway accounts, a
// pretend passkey device (Chromium only), and every relay and API faked, so nothing is published.
import { damageKept } from '../lib/damageKept.mjs';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const SITE = 'https://zap.cooking';
const SIZES = { phone: { width: 390, height: 844 }, desktop: { width: 1280, height: 800 } };
const KEPT = 'zapcooking-kept-changes';
const UNSAVED =
  "Some changes to your meal plan aren't saved yet. Forgetting this login deletes them from this device. To save them, cancel and sign in first.";
const UNOPENED =
  "Some unsaved changes on this device couldn't be opened. Forgetting this login deletes them.";
const browser = await playwright.chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined
});
const check = (ok, message) => {
  if (!ok) throw new Error(message);
};
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(test, what, ms = 20000) {
  const end = Date.now() + ms;
  while (!(await test())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await pause(50);
  }
}

async function device(size) {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    acceptDownloads: true,
    viewport: SIZES[size]
  });
  context.setDefaultTimeout(20000);
  await context.grantPermissions(['notifications'], { origin: SITE });
  /** Meal plans relays hold, and whether they take more. */
  const d = { context, plans: [], takes: true };
  await context.routeWebSocket(/.*/, (ws) => {
    const send = (message) => {
      try {
        ws.send(JSON.stringify(message));
      } catch {
        // That page has closed.
      }
    };
    ws.onMessage((raw) => {
      const [type, body, ...filters] = JSON.parse(String(raw));
      if (type === 'EVENT') {
        const plan =
          body.kind === 30078 && /^mealplan-/.test(body.tags.find((t) => t[0] === 'd')?.[1]);
        if (plan && !d.takes) return send(['OK', body.id, false, 'blocked']);
        if (plan && !d.plans.some((e) => e.id === body.id)) d.plans.push(body);
        send(['OK', body.id, true, '']);
      }
      if (type !== 'REQ') return;
      for (const filter of filters)
        for (const e of d.plans)
          if (
            filter.kinds?.includes(30078) &&
            (!filter['#d'] || filter['#d'].includes(e.tags.find((t) => t[0] === 'd')[1]))
          )
            send(['EVENT', body, e]);
      send(['EOSE', body]);
    });
  });
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== SITE) return route.abort();
    if (url.pathname === '/qa-blank')
      return route.fulfill({ contentType: 'text/html', body: 'blank' });
    if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 503, json: {} });
    try {
      const response = await route.fetch({
        url: BASE + url.pathname + url.search,
        maxRedirects: 0
      });
      await route.fulfill({ response });
    } catch {
      await route.abort().catch(() => {}); // the page closed
    }
  });
  const page = (d.page = await context.newPage());
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      ctap2Version: 'ctap2_1',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      hasPrf: true,
      automaticPresenceSimulation: true
    }
  });
  d.open = (path) => page.goto(SITE + path, { waitUntil: 'domcontentloaded' });
  d.unlock = () =>
    page
      .getByRole('button', { name: /^Continue( |$)/ })
      .first()
      .click();
  /** How many kept copies and keys there are. */
  d.kept = () =>
    page.evaluate(async (KEPT) => {
      const names = (await indexedDB.databases()).map((db) => db.name);
      if (!names.includes(KEPT)) return '0 0';
      return new Promise((ok, no) => {
        const open = indexedDB.open(KEPT);
        open.onerror = () => no(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction(['copies', 'keys']);
          const [copies, keys] = ['copies', 'keys'].map((name) => tx.objectStore(name).count());
          tx.oncomplete = () => (open.result.close(), ok(`${copies.result} ${keys.result}`));
        };
      });
    }, KEPT);
  d.keeps = (want) => until(async () => (await d.kept()) === want, `${want} copies and keys`);
  d.vault = () => page.evaluate(() => !!localStorage.getItem('nostrcooking_vault_v1'));
  return d;
}

/** Signs up with a passkey, unlocks once, and leaves an unsent dinner. Then the page reloads. */
async function leaveUnsent(d) {
  const { page } = d;
  await d.open('/login?join=1');
  await page.locator('#signup-name').fill('Alice');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('button', { name: /^Protect with/ }).click();
  const finish = page.getByRole('button', { name: 'Finish', exact: true });
  await finish.waitFor();
  // The copy of the key couldn't be uploaded, so it asks for a backup key.
  await page
    .getByRole('button', { name: /reveal/i })
    .first()
    .click({ timeout: 3000 })
    .catch(() => {});
  const download = page.getByRole('button', { name: /download/i }).first();
  if (await download.isVisible()) await download.click();
  await finish.click();
  await page.waitForFunction(() => localStorage.getItem('nostrcooking_loggedInPublicKey'));
  await d.open('/my-kitchen/planner');
  await d.unlock();
  await page.waitForFunction(() => !localStorage.getItem('nostrcooking_privateKey'));
  d.takes = false;
  const dinner = page.getByRole('button', { name: /^Tuesday Dinner/ }).first();
  await dinner.click();
  await page.getByPlaceholder('e.g. Leftovers, Eating out…').fill('Zucchinisoup');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await d.keeps('1 1');
  await d.open('/qa-blank');
}

const soup = (d) => d.page.getByText('Zucchinisoup', { exact: true });

/** Opens the "Forget this login" confirmation, with the backup key saved. */
async function askForget(d) {
  const { page } = d;
  await d.open('/login');
  await page.getByRole('button', { name: 'Forget this login on this device' }).click();
  await page.getByRole('button', { name: /show the backup key/ }).click();
  await page
    .getByRole('button', { name: /reveal/i })
    .first()
    .click({ timeout: 3000 })
    .catch(() => {});
  await page
    .getByRole('button', { name: /download/i })
    .first()
    .click();
  await until(() => forget(d).isEnabled(), 'the Forget button');
}
const forget = (d) => d.page.getByRole('button', { name: 'Forget', exact: true });
const says = (d, text) => d.page.getByText(text, { exact: true });

async function forgotten(d) {
  await until(async () => !(await d.vault()), 'the login going');
  await d.keeps('0 0');
  check(!(await soup(d).count()), 'the plan is shown');
}

const steps = {
  'locked: nothing shown or sent, then unlocking sends it once': async (d, shot) => {
    await leaveUnsent(d);
    d.takes = true;
    await d.open('/my-kitchen/planner');
    await d.page
      .getByRole('button', { name: /^Continue( |$)/ })
      .first()
      .waitFor();
    // Longer than the planner waits for what's kept before it loads.
    for (const end = Date.now() + 5000; Date.now() < end; await pause(100))
      check(!(await soup(d).count()), 'the plan is shown while locked');
    await shot('10 locked');
    check(!d.plans.length, 'sent while locked');
    check((await d.kept()) === '1 1', 'the copy is gone');
    await d.unlock();
    await soup(d).first().waitFor();
    await d.keeps('0 1');
    await pause(1500);
    check(d.plans.length === 1, `sent ${d.plans.length} times`);
  },
  'forget: warns, then deletes the change with the login': async (d, shot) => {
    await leaveUnsent(d);
    await askForget(d);
    await says(d, UNSAVED).waitFor();
    check(!(await soup(d).count()), 'the plan is shown');
    await says(d, UNSAVED).scrollIntoViewIfNeeded();
    await shot('11 forget, unsaved changes');
    await d.page.getByRole('button', { name: 'Cancel', exact: true }).click();
    check((await d.kept()) === '1 1', 'cancelling deleted it');
    await askForget(d);
    await forget(d).click();
    await forgotten(d);
    check(!d.plans.length, 'it was sent');
  },
  "forget: a copy that can't be opened": async (d, shot) => {
    await leaveUnsent(d);
    await d.page.evaluate(damageKept, KEPT);
    await askForget(d);
    await says(d, UNOPENED).waitFor();
    check(!(await says(d, UNSAVED).count()), 'both lines');
    await says(d, UNOPENED).scrollIntoViewIfNeeded();
    await shot("12 forget, can't be opened");
    await forget(d).click();
    await forgotten(d);
  },
  'forget: a change left after the question needs another tap': async (d) => {
    await leaveUnsent(d);
    // Set aside, and put back once the question is open, as another tab would leave it.
    const move = (back) =>
      d.page.evaluate(
        ([KEPT, back]) =>
          new Promise((ok, no) => {
            const open = indexedDB.open(KEPT);
            open.onerror = () => no(open.error);
            open.onsuccess = () => {
              const tx = open.result.transaction('copies', 'readwrite');
              const store = tx.objectStore('copies');
              const all = store.getAll();
              all.onsuccess = () =>
                all.result.forEach((row) => {
                  const away = row.pubkey.startsWith('away:');
                  if (away !== back) return;
                  store.put({ ...row, pubkey: back ? row.pubkey.slice(5) : `away:${row.pubkey}` });
                });
              tx.oncomplete = () => (open.result.close(), ok());
            };
          }),
        [KEPT, back]
      );
    await move(false);
    await askForget(d);
    check(!(await says(d, UNSAVED).count()), 'warned about nothing');
    await move(true);
    const box = await forget(d).boundingBox();
    await forget(d).click();
    await says(d, UNSAVED).waitFor();
    // A double tap, where the button was and where it is now.
    await d.page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await forget(d)
      .click({ force: true, timeout: 300 })
      .catch(() => {});
    await pause(300);
    check(await d.vault(), 'forgotten without another tap');
    check((await d.kept()) === '1 1', 'deleted without another tap');
    await forget(d).click();
    await forgotten(d);
  },
  'forget: nothing unsent, nothing added': async (d, shot) => {
    await leaveUnsent(d);
    d.takes = true;
    await d.open('/my-kitchen/planner');
    await d.unlock();
    await d.keeps('0 1');
    await askForget(d);
    check(!(await d.page.getByText(/unsaved changes|aren't saved yet/).count()), 'a warning');
    await shot('13 forget, nothing unsent');
    await forget(d).click();
    await forgotten(d);
  }
};

let failed = 0;
const waiting = Object.entries(steps)
  .filter(([name]) => name.includes(process.env.ONLY || ''))
  .flatMap(([name, run]) => Object.keys(SIZES).map((size) => ({ name, run, size })));
const worker = async () => {
  for (let next; (next = waiting.shift());) {
    const { name, run, size } = next;
    const d = await device(size);
    const shot = (label) =>
      process.env.SHOTS &&
      d.page.screenshot({
        path: `${process.env.SHOTS}/${`${size} ${label}`.replace(/\W+/g, '-')}.png`,
        // The backup key: only a throwaway, but a picture of one shouldn't be passed around.
        mask: [d.page.locator('textarea')],
        maskColor: '#ccc'
      });
    try {
      await run(d, shot);
      console.log(`PASS ${size}: ${name}`);
    } catch (e) {
      failed += 1;
      await shot(`FAILED ${name}`)?.catch(() => {});
      console.log(`FAIL ${size}: ${name}\n     ${String(e.message).slice(0, 400)}`);
    } finally {
      await d.context.close();
    }
  }
};
await Promise.all(Array.from({ length: Number(process.env.AT_ONCE) || 3 }, worker));
await browser.close();
console.log(failed ? `${failed} failed` : 'All passed');
process.exit(failed ? 1 : 0);
