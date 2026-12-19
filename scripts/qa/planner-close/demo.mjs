// Browser check (#555): a planner change must not be lost when the page closes
// before the 2 second save. It's saved as the page is hidden, and the browser
// asks before leaving while a change still isn't saved. Refreshing or tapping
// Retry during a save doesn't ask the signer for the same change again.
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/planner-close/demo.mjs
//   # another host: QA_URL=https://…   Safari's engine: BROWSER=webkit
//
// Signs in with a key made for the run, in a stand-in browser extension whose
// approvals can be held back. Every relay is faked, so nothing is published.
import { finalizeEvent, generateSecretKey, getPublicKey, nip44 } from 'nostr-tools';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const secret = generateSecretKey();
const me = getPublicKey(secret);
const key = nip44.getConversationKey(secret, me);
const dTag = (event) => event.tags.find((t) => t[0] === 'd')?.[1];
const EMPTY = 'Nothing planned this week';

const browser = await playwright[process.env.BROWSER || 'chromium'].launch({
  executablePath: process.env.CHROME_PATH || undefined
});
const check = (ok, message) => {
  if (!ok) throw new Error(message);
};
let failed = 0;

async function step(name, run) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  // `held`: the signer is asked but doesn't answer until `approve` is called.
  const t = { held: false, refuse: false, waiting: [], asked: 0, events: [], dialogs: [] };
  t.approve = () => {
    t.held = false;
    t.waiting.splice(0).forEach((go) => go());
  };
  t.decline = () => {
    t.held = false;
    t.waiting.splice(0).forEach((go) => go('declined'));
  };
  await context.exposeFunction('__sign', async (event) => {
    if (event.kind === 30078) {
      t.asked += 1;
      if (t.refuse) return null;
      if (t.held && (await new Promise((go) => t.waiting.push(go)))) return null;
    }
    return finalizeEvent(event, secret);
  });
  await context.exposeFunction('__encrypt', (text) => nip44.encrypt(text, key));
  await context.exposeFunction('__decrypt', (text) => nip44.decrypt(text, key));
  await context.addInitScript((pubkey) => {
    localStorage.setItem('nostrcooking_loggedInPublicKey', pubkey);
    localStorage.setItem('nostrcooking_authMethod', 'nip07');
    window.nostr = {
      getPublicKey: async () => pubkey,
      signEvent: async (event) => {
        const signed = await window.__sign(event);
        if (!signed) throw new Error('User rejected');
        return signed;
      },
      nip44: {
        encrypt: (_to, text) => window.__encrypt(text),
        decrypt: (_from, text) => window.__decrypt(text)
      }
    };
  }, me);
  await context.route('**/api/**', (route) => route.fulfill({ status: 503, json: {} }));
  await context.routeWebSocket(/.*/, (ws) => {
    ws.onMessage((raw) => {
      const [type, id, ...filters] = JSON.parse(String(raw));
      if (type === 'EVENT') {
        if (id.kind === 30078 && !t.events.some((e) => e.id === id.id)) t.events.push(id);
        return ws.send(JSON.stringify(['OK', id.id, true, '']));
      }
      if (type !== 'REQ') return;
      if (t.down && filters.some((f) => f.kinds?.includes(30078))) return;
      for (const f of filters) {
        t.events
          .filter((e) => f.kinds?.includes(e.kind) && f.authors?.includes(e.pubkey))
          .filter((e) => !f['#d'] || f['#d'].includes(dTag(e)))
          .forEach((e) => ws.send(JSON.stringify(['EVENT', id, e])));
      }
      ws.send(JSON.stringify(['EOSE', id]));
    });
  });
  t.lunches = () =>
    t.events
      .filter((e) => dTag(e)?.startsWith('mealplan-'))
      .map((e) => JSON.parse(nip44.decrypt(e.content, key)).days.wed?.slots.lunch?.text);
  t.page = await context.newPage();
  t.leave = false;
  t.page.on('dialog', (d) => {
    t.dialogs.push(d.type());
    return t.leave ? d.accept() : d.dismiss();
  });
  t.open = async () => {
    await t.page.goto(`${BASE}/my-kitchen/planner`);
    await t.page.getByText(EMPTY).first().waitFor({ timeout: 30000 });
  };
  t.lunch = async (text) => {
    await t.page
      .getByRole('button', { name: /^Wednesday Lunch/ })
      .first()
      .click();
    await t.page.getByPlaceholder('e.g. Leftovers, Eating out…').fill(text);
    await t.page.getByRole('button', { name: 'Save', exact: true }).click();
  };
  t.until = async (what, test) => {
    for (let i = 0; i < 100; i += 1) {
      if (test()) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`${what}; saved: ${JSON.stringify(t.lunches())}`);
  };
  // Pulling the page down, as on a phone.
  t.pull = () =>
    t.page.evaluate(() => {
      const el = document.querySelector('[aria-label="Next week"]');
      // The planner scrolls to today, and only a page at its top can be pulled.
      for (let up = el; up; up = up.parentElement) up.scrollTo({ top: 0, behavior: 'instant' });
      const touch = (type, clientY) => {
        const touches = [{ clientX: 100, clientY }];
        el.dispatchEvent(
          Object.assign(new Event(type, { bubbles: true, cancelable: true }), { touches })
        );
      };
      touch('touchstart', 100);
      touch('touchmove', 400);
      touch('touchend', 400);
    });
  // Closing a tab the way a person does, so the browser may ask.
  t.close = () => t.page.close({ runBeforeUnload: true });
  try {
    await run(t);
    console.log(`PASS ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${String(e.message).split('\n').slice(0, 3).join(' ')}`);
  } finally {
    await context.close();
  }
}

await Promise.all([
  step('closing straight after a change: asks, and the change is saved', async (t) => {
    await t.open();
    await t.lunch('Tacos');
    check(t.lunches().length === 0, 'saved before the page closed, so this proves nothing');
    await t.close();
    await t.until('not asked', () => t.dialogs.length);
    check(t.dialogs[0] === 'beforeunload', `asked: ${t.dialogs}`);
    await t.until('not saved', () => t.lunches().join() === 'Tacos');
  }),
  step('hiding the page saves at once', async (t) => {
    await t.open();
    await t.lunch('Tacos');
    const at = Date.now();
    await t.page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await t.until('not saved', () => t.lunches().join() === 'Tacos');
    check(Date.now() - at < 1500, 'it waited for the usual 2 seconds');
  }),
  step('no question with nothing unsaved', async (t) => {
    await t.open();
    await t.lunch('Tacos');
    await t.until('not saved', () => t.lunches().length === 1);
    await t.page.waitForTimeout(500);
    await t.page.reload();
    await t.page.getByText('Tacos').first().waitFor({ timeout: 30000 });
    check(!t.dialogs.length, 'it asked');
  }),
  step('a signer that has not answered: asks, and staying keeps the change', async (t) => {
    await t.open();
    t.held = true;
    await t.lunch('Tacos');
    await t.until('the signer was not asked', () => t.asked === 1);
    await t.close();
    await t.until('not asked', () => t.dialogs.length);
    check(!t.page.isClosed(), 'it closed anyway');
    t.approve();
    await t.until('not saved', () => t.lunches().join() === 'Tacos');
    check(t.asked === 1, `the signer was asked ${t.asked} times`);
  }),
  step('a change made while the signer waits is saved too', async (t) => {
    await t.open();
    t.held = true;
    await t.lunch('Tacos');
    await t.until('the signer was not asked', () => t.asked === 1);
    await t.lunch('Soup');
    await t.page.waitForTimeout(2500);
    t.approve();
    await t.until('the second change was lost', () => t.lunches().join() === 'Tacos,Soup');
    const [first, second] = t.events.map((e) => e.created_at);
    check(second > first, 'the second save is not dated after the first');
  }),
  step('several changes while the signer waits: the last one is asked for once', async (t) => {
    await t.open();
    t.held = true;
    await t.lunch('Tacos');
    await t.until('the signer was not asked', () => t.asked === 1);
    await t.lunch('Soup');
    await t.page.waitForTimeout(2500);
    await t.lunch('Curry');
    t.approve();
    await t.until('the last change was lost', () => t.lunches().includes('Curry'));
    await t.page.waitForTimeout(3000);
    check(t.lunches().join() === 'Tacos,Curry', `saved: ${t.lunches()}`);
    check(t.asked === 2, `the signer was asked ${t.asked} times`);
  }),
  step('a declined save keeps asking, and the signer is not asked again', async (t) => {
    await t.open();
    t.refuse = true;
    await t.lunch('Tacos');
    await t.until('the signer was not asked', () => t.asked === 1);
    await t.page.waitForTimeout(3000);
    await t.close();
    await t.until('not asked', () => t.dialogs.length);
    check(t.asked === 1, `the signer was asked ${t.asked} times`);
  }),
  step('refreshing during a save asks the signer once', async (t) => {
    await t.open();
    t.held = true;
    await t.lunch('Tacos');
    await t.until('the signer was not asked', () => t.asked === 1);
    await t.pull();
    await t.page.waitForTimeout(1000);
    t.approve();
    await t.page.waitForTimeout(3000);
    check(t.lunches().join() === 'Tacos', `saved: ${t.lunches()}`);
    check(t.asked === 1, `the signer was asked ${t.asked} times`);
  }),
  step('Retry on another week during a save asks the signer once', async (t) => {
    await t.open();
    t.held = true;
    await t.lunch('Tacos');
    await t.until('the signer was not asked', () => t.asked === 1);
    t.down = true;
    const next = t.page.getByRole('button', { name: 'Next week' });
    const retry = t.page.getByRole('button', { name: 'Retry' });
    for (let i = 0; i < 4 && !(await retry.isVisible()); i += 1) {
      await next.click();
      await retry.waitFor({ timeout: 20000 }).catch(() => {});
    }
    t.down = false;
    await retry.click();
    await t.page.getByText(EMPTY).first().waitFor({ timeout: 30000 });
    t.approve();
    await t.page.waitForTimeout(3000);
    check(t.lunches().join() === 'Tacos', `saved: ${t.lunches()}`);
    check(t.asked === 1, `the signer was asked ${t.asked} times`);
  }),
  step('refreshing during a save that is then declined: the next refresh saves it', async (t) => {
    await t.open();
    t.held = true;
    await t.lunch('Tacos');
    await t.until('the signer was not asked', () => t.asked === 1);
    await t.pull();
    t.decline();
    await t.page.waitForTimeout(3000);
    check(t.asked === 1, `the signer was asked ${t.asked} times before the second refresh`);
    await t.pull();
    await t.until('the second refresh did not save it', () => t.lunches().join() === 'Tacos');
    check(t.asked === 2, `the signer was asked ${t.asked} times`);
  })
]);

await browser.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
