// Browser check (#1171): a grocery change that wasn't sent before the page closed is
// back on the next visit and is sent once. It saves when the tab is hidden, tries again
// by itself, says what it's doing, and signing out leaves nothing of it in storage.
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/grocery-kept/demo.mjs
//   # another host: QA_URL=https://…   Safari's engine: BROWSER=webkit
//   # screenshots: SHOTS=/some/folder   one step: ONLY='two tabs'
import { finalizeEvent, nip44 } from 'nostr-tools';
import { goTo } from '../lib/goTo.mjs';
import { BASE, check, pause, runSteps, same, tag, until } from '../lib/kept.mjs';

const LISTS = '/my-kitchen/grocery';
const SHOP = `${LISTS}/shop`;
const SAVING = 'Saving… Keep Zap Cooking open.';
const ASK =
  "Some changes to your grocery lists aren't saved yet. Signing out now deletes them from this device.";

function grocery(t) {
  const { anna } = t;
  const at = Math.floor(Date.now() / 1000) - 1000;
  t.save = (items, createdAt, by = anna) => {
    const body = {
      id: 'shop',
      title: 'Shop',
      recipeLinks: [],
      items: items.map((name) => ({
        ...{ id: name, name, quantity: '', category: 'other', checked: false, addedAt: 1 },
        origin: 'manual'
      }))
    };
    const content = nip44.encrypt(JSON.stringify(body), by.key);
    const event = { kind: 30078, created_at: createdAt, tags: [['d', 'grocery-shop']], content };
    t.held.push(finalizeEvent(event, by.secret));
  };
  t.save(['Milk'], at);
  t.at = at;
  t.ready = (page) => t.sees('Milk', page);
  t.add = async (name, page = t.page) => {
    await page.getByPlaceholder('Add an item...').fill(name);
    await page.getByPlaceholder('Add an item...').press('Enter');
    await t.sees(name, page);
  };
  const saves = (d) =>
    t.held
      .filter((e) => e.kind === 30078 && tag(e, 'd') === d && e.pubkey === anna.pubkey)
      .sort((a, b) => b.created_at - a.created_at);
  /** What relays have on a list. */
  t.items = (d = 'grocery-shop') => {
    const [newest] = saves(d);
    return newest && JSON.parse(nip44.decrypt(newest.content, anna.key)).items.map((i) => i.name);
  };
  t.everSent = (text) =>
    t.held.some((e) => e.kind === 30078 && nip44.decrypt(e.content, anna.key).includes(text));
  t.savedAll = async (items) => {
    await until(() => JSON.stringify(t.items()) === JSON.stringify(items), JSON.stringify(items));
    await t.keeps(0);
  };
  t.line = (page = t.page) =>
    page.evaluate(
      () => document.querySelector('.status')?.textContent.trim().replace(/\s+/g, ' ') ?? ''
    );
  t.waitLine = async (text) => {
    let last;
    await until(async () => (last = await t.line()) === text, `the line "${text}"`).catch((e) => {
      throw new Error(`${e.message}, last "${last}"`);
    });
  };
  t.notice = () => t.page.locator('#kitchen-save-notice');
  t.tab = (name) =>
    t.page.locator(`a[href="/my-kitchen/${name}"]`).filter({ visible: true }).first().click();
  /** As when the cook switches to another tab or locks the phone. */
  t.hide = (page = t.page) =>
    page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
}

const closings = {
  'just after the edit': async () => {},
  'while the signer is asked': async (t) => {
    t.holdSigner = true;
    await until(() => t.asked.some((a) => a.what === 'sign' && /grocery/.test(a.arg)), 'signer');
  },
  'after relays refused it': async (t) => {
    t.writes = 'refuse';
    await t.notice().waitFor();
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
        await t.visit();
        await t.add('Tea');
        await getThere(t);
        await t.keeps(1);
        Object.assign(t, { writes: 'ok', holdSigner: false, ms: 300 });
        const before = t.held.length;
        await t.visit();
        await t.sees('Tea');
        if (before === 1) await t.waitLine(SAVING);
        await t.savedAll(['Milk', 'Tea']);
        same(t.held.length, 2, 'saves');
        t.ms = 20;
        await t.visit();
        await t.sees('Tea');
        await pause(3000);
        same(t.held.length, 2, 'saves after another visit');
      }
    ])
  ),
  'a new list that no relay took is back too': async (t) => {
    await t.visit(t.anna, LISTS);
    await t.sees('Shop');
    t.writes = 'refuse';
    await t.button('Create new grocery list').click();
    await t.page.waitForURL(/grocery\/(?!shop)\w/);
    await t.add('Balloons');
    await t.keeps(1);
    t.writes = 'ok';
    await t.visit(t.anna, LISTS);
    await t.sees('Shopping List');
    await t.sees('Shop');
    await t.keeps(0);
    check(t.everSent('Balloons'), 'not sent');
  },
  'from another section of My Kitchen: sent from there': async (t) => {
    await t.visit();
    await t.add('Tea');
    await t.keeps(1);
    t.ms = 300;
    await t.visit(t.anna, '/my-kitchen/pantry');
    await t.waitLine('Saving grocery list… Keep Zap Cooking open.');
    await t.waitLine('Grocery list saved');
    await t.savedAll(['Milk', 'Tea']);
  },
  'changed elsewhere meanwhile: both changes are kept': async (t) => {
    await t.visit();
    await t.add('Tea');
    await t.keeps(1);
    t.save(['Milk', 'Eggs'], t.at + 1);
    await t.visit();
    await t.savedAll(['Milk', 'Eggs', 'Tea']);
  },
  'the tab is hidden: saves at once': async (t) => {
    await t.visit();
    await t.add('Tea');
    const from = Date.now();
    await t.hide();
    await until(() => t.items().includes('Tea'), 'the save', 1500);
    check(Date.now() - from < 1500, 'waited for the 2 seconds');
  },
  'relays refuse, then take it: sent by itself, and signed once': async (t, shot) => {
    await t.visit();
    t.writes = 'refuse';
    await t.add('Tea');
    await t.waitLine(SAVING);
    await shot('saving');
    await t.notice().waitFor();
    await until(async () => (await t.line()) === '', 'only the full notice');
    await shot('full notice');
    await t.tab('planner');
    await t.waitLine('Grocery list not saved yet. View');
    await shot('planner page');
    await t.page.getByRole('button', { name: 'Grocery list not saved yet. View' }).click();
    await t.page.waitForURL(`**${SHOP}`);
    await t.notice().waitFor();
    await until(
      () => t.notice().evaluate((e) => e === document.activeElement),
      'the notice getting the focus'
    );
    await t.tab('grocery');
    await t.page.getByText("aren't saved. Open it to see why.").waitFor();
    await until(async () => (await t.line()) === '', 'one message on the page with every list');
    await shot('every list');
    t.writes = 'ok';
    await until(() => t.items().includes('Tea'), 'trying again by itself');
    await t.keeps(0);
    const signs = t.asked.filter((a) => a.what === 'sign' && /grocery/.test(a.arg));
    same(signs.length, 1, 'signatures');
  },
  'a meal and an item at once: one line for both': async (t, shot) => {
    await t.visit(t.anna, '/my-kitchen/planner');
    const monday = t.page.getByRole('button', { name: /^Monday Dinner/ }).first();
    await monday.waitFor();
    t.holdSigner = true;
    await monday.click();
    await t.page.getByPlaceholder('e.g. Leftovers, Eating out…').fill('Cod');
    await t.button('Save').click();
    await t.tab('grocery');
    await t.sees('Shop');
    await t.page.getByText('Shop', { exact: true }).filter({ visible: true }).first().click();
    await t.add('Tea');
    await t.waitLine('Saving changes… Keep Zap Cooking open.');
    await shot('both saving');
    t.holdSigner = false;
    await t.waitLine('Changes saved');
    await shot('both saved');
    await t.savedAll(['Milk', 'Tea']);
  },
  'what is stored: no list text': async (t) => {
    await t.visit();
    await t.add('Zucchini');
    await t.keeps(1);
    const { text } = await t.storage();
    check(!text.includes('Zucchini'), 'the item is readable in storage');
  },
  'the account changes without a logout: kept for the first, unseen by the second': async (t) => {
    await t.visit();
    await t.add('Tea');
    await t.keeps(1);
    const asked = t.asked.length;
    t.save(['Milk'], t.at, t.ben);
    await t.visit(t.ben);
    await pause(2500);
    check((await t.page.getByText('Tea', { exact: true }).count()) === 0, "Ben sees Anna's item");
    check(
      t.asked.slice(asked).every((a) => a.pubkey === t.ben.pubkey && !/Tea/.test(a.arg)),
      "Ben's signer got Anna's list"
    );
    same(t.items(), ['Milk'], "Anna's list on relays");
    await t.visit(t.anna);
    await t.savedAll(['Milk', 'Tea']);
  },
  'two tabs change the same list, and both close: both are sent': async (t) => {
    await t.visit();
    const other = await t.newPage();
    await goTo(other, `${BASE}${SHOP}`);
    await t.ready(other);
    t.reads = 'silent';
    await t.add('Tea');
    await t.add('Oil', other);
    await t.keeps(2);
    t.reads = 'ok';
    await t.visit();
    await until(() => `${t.items().sort()}` === 'Milk,Oil,Tea', 'both changes');
    await t.keeps(0);
  },
  'sign out: save and sign out': async (t, shot) => {
    await t.visit();
    t.reads = 'silent';
    await t.add('Zucchini');
    await t.keeps(1);
    await t.logOut();
    await t.asks(ASK);
    await shot('sign out');
    t.reads = 'ok';
    await t.button('Save and sign out').click();
    await t.nothingLeft('Zucchini');
    same(t.items(), ['Milk', 'Zucchini'], 'on relays');
  },
  'sign out: deleting, with another open tab': async (t) => {
    await t.visit();
    const other = await t.newPage();
    await goTo(other, `${BASE}${SHOP}`);
    await t.ready(other);
    t.writes = 'refuse';
    await t.add('Zucchini', other);
    await t.keeps(1);
    await t.page.bringToFront();
    await t.logOut();
    await t.asks(ASK);
    await pause(700);
    await t.button('Delete and sign out').click();
    await t.signedOut();
    t.writes = 'ok';
    await pause(8000);
    await t.nothingLeft('Zucchini');
    check(!t.everSent('Zucchini'), 'the deleted change was sent');
  }
};

await runSteps(steps, SHOP, grocery);
