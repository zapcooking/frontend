// Browser check (#1171): a pantry change that wasn't sent before the page closed is
// back on the next visit and is sent once. It saves when the tab is hidden, tries again
// by itself, says what it's doing, and signing out leaves nothing of it in storage.
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/pantry-kept/demo.mjs
//   # another host: QA_URL=https://…   Safari's engine: BROWSER=webkit
//   # screenshots: SHOTS=/some/folder   one step: ONLY='two tabs'
import { finalizeEvent, nip44 } from 'nostr-tools';
import { goTo } from '../lib/goTo.mjs';
import { BASE, check, pause, runSteps, same, tag, until } from '../lib/kept.mjs';

const PANTRY = '/my-kitchen/pantry';
const SAVING = 'Saving… Keep Zap Cooking open.';
const ASK =
  "Some changes to your pantry aren't saved yet. Signing out now deletes them from this device.";

function pantry(t) {
  const { anna } = t;
  const at = Math.floor(Date.now() / 1000) - 1000;
  t.save = (items, createdAt, { by = anna, schemaVersion = 1 } = {}) => {
    const dates = { createdAt: 1, updatedAt: 1 };
    const body = {
      ...{ schemaVersion, ...dates },
      items: items.map((name) => ({ id: name, name, normalizedName: name.toLowerCase(), ...dates }))
    };
    const content = nip44.encrypt(JSON.stringify(body), by.key);
    const event = { kind: 30078, created_at: createdAt, tags: [['d', 'pantry']], content };
    t.held.push(finalizeEvent(event, by.secret));
  };
  t.save(['Milk'], at);
  t.at = at;
  t.ready = (page) => t.sees('Milk', page);
  t.add = async (name, page = t.page) => {
    const input = page.getByPlaceholder(/^Add ingredient/);
    await input.fill(name);
    await input.press('Enter');
    await t.sees(name, page);
  };
  /** What relays have. */
  t.items = () => {
    const [newest] = t.held
      .filter((e) => e.kind === 30078 && tag(e, 'd') === 'pantry' && e.pubkey === anna.pubkey)
      .sort((a, b) => b.created_at - a.created_at);
    return newest && JSON.parse(nip44.decrypt(newest.content, anna.key)).items.map((i) => i.name);
  };
  t.everSent = (text) =>
    t.held.some((e) => e.kind === 30078 && nip44.decrypt(e.content, anna.key).includes(text));
  t.savedAll = async (items) => {
    await until(() => JSON.stringify(t.items()) === JSON.stringify(items), JSON.stringify(items));
    await t.keeps(0);
  };
}

const closings = {
  'just after the edit': async () => {},
  'while the signer is asked': async (t) => {
    t.holdSigner = true;
    await until(() => t.asked.some((a) => a.what === 'sign' && /"pantry"/.test(a.arg)), 'signer');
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
  'a newer app changed it meanwhile: the cook decides, and nothing is sent': async (t, shot) => {
    await t.visit();
    await t.add('Tea');
    await t.keeps(1);
    t.save(['Milk', 'Eggs'], t.at + 1, { schemaVersion: 2 });
    await t.visit();
    await t.notice().waitFor();
    await t.sees('Tea');
    await shot('newer app');
    await t.button('Use the newer one').click();
    await t.sees('Eggs');
    await t.keeps(0);
    same(t.held.length, 2, 'saves');
  },
  'from another section of My Kitchen: sent from there': async (t) => {
    await t.visit();
    await t.add('Tea');
    await t.keeps(1);
    t.ms = 300;
    await t.visit(t.anna, '/my-kitchen/planner');
    await t.waitLine('Saving pantry… Keep Zap Cooking open.');
    await t.waitLine('Pantry saved');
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
    await t.waitLine('Pantry not saved yet. View');
    await shot('planner page');
    await t.page.getByRole('button', { name: 'Pantry not saved yet. View' }).click();
    await t.page.waitForURL(`**${PANTRY}`);
    await t.notice().waitFor();
    await until(
      () => t.notice().evaluate((e) => e === document.activeElement),
      'the notice getting the focus'
    );
    t.writes = 'ok';
    await until(() => t.items().includes('Tea'), 'trying again by itself');
    await t.keeps(0);
    const signs = t.asked.filter((a) => a.what === 'sign' && /"pantry"/.test(a.arg));
    same(signs.length, 1, 'signatures');
  },
  'a meal and an item at once: one line for both, and one question': async (t, shot) => {
    await t.visit(t.anna, '/my-kitchen/planner');
    const monday = t.page.getByRole('button', { name: /^Monday Dinner/ }).first();
    await monday.waitFor();
    t.writes = 'refuse';
    await monday.click();
    await t.page.getByPlaceholder('e.g. Leftovers, Eating out…').fill('Cod');
    await t.button('Save').click();
    await t.tab('pantry');
    await t.ready(t.page);
    await t.add('Tea');
    await t.waitLine('Saving changes… Keep Zap Cooking open.');
    await shot('both saving');
    await t.notice().waitFor();
    await t.logOut();
    await t.asks(
      "Some changes to your meal plan and pantry aren't saved yet. Signing out now deletes them from this device."
    );
    await shot('both unsaved');
    t.writes = 'ok';
    await t.button('Save and sign out').click();
    await t.nothingLeft('Cod', 'Tea');
    same(t.items(), ['Milk', 'Tea'], 'on relays');
    check(t.everSent('Cod'), 'the meal was not sent');
  },
  'what is stored: no pantry text': async (t) => {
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
    t.save(['Milk'], t.at, { by: t.ben });
    await t.visit(t.ben);
    await pause(2500);
    check((await t.page.getByText('Tea', { exact: true }).count()) === 0, "Ben sees Anna's item");
    check(
      t.asked.slice(asked).every((a) => a.pubkey === t.ben.pubkey && !/Tea/.test(a.arg)),
      "Ben's signer got Anna's pantry"
    );
    same(t.items(), ['Milk'], "Anna's pantry on relays");
    await t.visit(t.anna);
    await t.savedAll(['Milk', 'Tea']);
  },
  'two tabs change the pantry, and both close: both are sent': async (t) => {
    await t.visit();
    const other = await t.newPage();
    await goTo(other, `${BASE}${PANTRY}`);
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
    await goTo(other, `${BASE}${PANTRY}`);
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

await runSteps(steps, PANTRY, pantry);
