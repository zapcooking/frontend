// Browser check: a tab left open as one account, after another tab signed in as someone else.
//   - a message in either format isn't sent when the extension switches accounts, and stays typed
//   - a message that arrives while the tab is stopped shows once it carries on
//   - the planner, a grocery list and the pantry take no changes there
//   - a wallet backup that may have been deleted is connected only if the person says so, and
//     one under an old key is saved again only once it's connected
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/left-behind/demo.mjs
//   # another host: QA_URL=https://…   Safari's engine: BROWSER=webkit   Screenshots: SHOTS=<folder>
//
// Accounts made for the run, held by one pretend extension that all tabs share, as in a real
// browser. Relays, the wallet and every API are faked, so nothing is published or paid.
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  matchFilter,
  nip04,
  nip44,
  nip59
} from 'nostr-tools';
import { goTo } from '../lib/goTo.mjs';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const engine = process.env.BROWSER || 'chromium';
const browser = await playwright[engine].launch({
  executablePath: process.env.CHROME_PATH || undefined
});
const SIGNED_IN = 'nostrcooking_loggedInPublicKey';
const NOTICE = "You're now signed in as";
const NOT_SENT = "Your message wasn't sent because the signed-in account changed.";
const seconds = () => Math.floor(Date.now() / 1000);
const hex = (bytes) => Buffer.from(bytes).toString('hex');
const ensure = (ok, what) => {
  if (!ok) throw new Error(what);
};
async function until(done, what, ms = 20000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`never happened: ${what}`);
}
function account() {
  const secret = generateSecretKey();
  return { secret, pubkey: getPublicKey(secret) };
}

async function setUp({ size = [1280, 900] }) {
  const anna = account();
  const ben = account();
  const cook = account();
  const wallet = account();
  const people = [anna, ben, cook];
  const t = {
    ...{ anna, ben, cook, wallet },
    /** Who the extension holds now. */
    holds: anna,
    /** Run once, when the extension has encrypted something next. */
    onEncrypt: null,
    /** What relays have, what the app sent them, and a relay that won't answer. */
    events: [],
    sent: [],
    refuses: '',
    walletAsked: 0,
    errors: []
  };
  const context = (t.context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: size[0], height: size[1] }
  }));
  context.setDefaultTimeout(20000);
  await context.exposeFunction('__extension', async (what, peer, value) => {
    const { secret, pubkey } = t.holds;
    if (what === 'who') return pubkey;
    if (what === 'sign') return finalizeEvent(value, secret);
    const [format, how] = what.split(' ');
    const result =
      format === 'nip04'
        ? await nip04[how](hex(secret), peer, value)
        : nip44[how](value, nip44.getConversationKey(secret, peer));
    if (how === 'encrypt') {
      const then = t.onEncrypt;
      t.onEncrypt = null;
      await then?.();
    }
    return result;
  });
  await context.addInitScript(() => {
    const ask = window.__extension;
    const format = (name) => ({
      encrypt: (peer, text) => ask(`${name} encrypt`, peer, text),
      decrypt: (peer, text) => ask(`${name} decrypt`, peer, text)
    });
    window.nostr = {
      getPublicKey: () => ask('who'),
      signEvent: ({ kind, created_at, tags, content }) =>
        ask('sign', '', { kind, created_at, tags, content }),
      nip04: format('nip04'),
      nip44: format('nip44')
    };
  });
  await context.route('**/api/**', (route) => route.fulfill({ status: 503, json: {} }));
  await context.route('**/qa-blank', (route) =>
    route.fulfill({ contentType: 'text/html', body: 'blank' })
  );

  const subs = new Set();
  await context.routeWebSocket(/.*/, (ws) => {
    const send = (message) => {
      try {
        ws.send(JSON.stringify(message));
      } catch {
        // That page has closed.
      }
    };
    ws.onMessage(async (raw) => {
      const [type, body, ...filters] = JSON.parse(String(raw));
      if (type === 'REQ') {
        if (t.refuses && ws.url().includes(t.refuses)) return send(['CLOSED', body, 'error: busy']);
        subs.add({ send, id: body, filters });
        for (const e of t.events)
          if (filters.some((f) => matchFilter(f, e))) send(['EVENT', body, e]);
        send(['EOSE', body]);
      }
      if (type !== 'EVENT') return;
      send(['OK', body.id, true, '']);
      if (!t.sent.some((e) => e.id === body.id)) t.sent.push(body);
      if (body.kind !== 23194) return;
      // The pretend wallet answers whatever it's asked.
      t.walletAsked++;
      const request = JSON.parse(
        await nip04.decrypt(hex(wallet.secret), body.pubkey, body.content)
      );
      const result = { balance: 21000, methods: [] };
      const reply = { result_type: request.method, result };
      t.deliver(
        finalizeEvent(
          {
            ...{ kind: 23195, created_at: seconds() },
            tags: [
              ['p', body.pubkey],
              ['e', body.id]
            ],
            content: await nip04.encrypt(hex(wallet.secret), body.pubkey, JSON.stringify(reply))
          },
          wallet.secret
        )
      );
    });
  });
  /** To everything that's listening for it now, and to whoever asks later. */
  t.deliver = (event) => {
    t.events.push(event);
    for (const { send, id, filters } of subs)
      if (filters.some((f) => matchFilter(f, event))) send(['EVENT', id, event]);
  };
  for (const { secret, pubkey } of people) {
    const inbox = [['relay', 'wss://inbox.test']];
    t.events.push(finalizeEvent({ kind: 10050, created_at: 1, tags: inbox, content: '' }, secret));
    const relays = [
      ['r', 'wss://nos.lol'],
      ['r', 'wss://mine.test', 'write']
    ];
    const list = { kind: 10002, created_at: 1, tags: relays, content: '' };
    t.events.push(finalizeEvent(list, secret));
    const name = pubkey === anna.pubkey ? 'Anna' : pubkey === ben.pubkey ? 'Ben' : 'Cook';
    const profile = JSON.stringify({ name, display_name: name });
    t.events.push(finalizeEvent({ kind: 0, created_at: 1, tags: [], content: profile }, secret));
  }

  const newPage = async () => {
    const page = await context.newPage();
    page.on('pageerror', (e) => t.errors.push(e.message));
    return page;
  };
  /** Anna's tab, on `path`. */
  t.open = async (path) => {
    t.other = await newPage();
    await goTo(t.other, `${BASE}/qa-blank`);
    await t.other.evaluate(
      ([key, pubkey]) => {
        localStorage.setItem(key, pubkey);
        localStorage.setItem('nostrcooking_authMethod', 'nip07');
      },
      [SIGNED_IN, anna.pubkey]
    );
    t.page = await newPage();
    await goTo(t.page, `${BASE}${path}`);
  };
  /** Another tab signs in: the extension holds that account, and this site's storage says so. */
  t.otherTabIs = async (who) => {
    t.holds = who;
    // With a real sign-out first: that removes the account, then the next one is stored.
    await t.other.evaluate(
      ([key, pubkey]) => {
        localStorage.removeItem(key);
        localStorage.setItem(key, pubkey);
      },
      [SIGNED_IN, who.pubkey]
    );
  };
  t.notice = () => t.page.getByText(NOTICE);
  t.stop = async () => {
    await t.otherTabIs(ben);
    await t.notice().waitFor();
  };
  t.carryOn = async () => {
    await t.otherTabIs(anna);
    await t.notice().waitFor({ state: 'detached' });
  };
  return t;
}

/** Steps run three at a time, each in its own browser session. */
const steps = [];
const step = (name, options, run) => steps.push({ name, options, run });

for (const [format, button] of [
  ['nip17', 'More private (less compatible)'],
  ['nip04', 'More compatible (less private)']
])
  for (const [how, change] of [
    ['the extension switches, and the app is not told', (t) => (t.holds = t.ben)],
    ['another tab signs in as someone else', (t) => t.otherTabIs(t.ben)]
  ])
    step(`${format}: ${how} while encrypting: nothing is sent`, {}, async (t, shot) => {
      await t.open(`/messages?pubkey=${t.cook.pubkey}`);
      const box = t.page.getByPlaceholder('Type a message...');
      await box.waitFor();
      const chosen = t.page.getByTitle(button);
      const toggle = t.page.locator('button[title^="More "]');
      // It settles on the private one by itself, once it has looked up the cook's inbox.
      await t.page.getByTitle('More private (less compatible)').waitFor();
      if (!(await chosen.count())) await toggle.click();
      await chosen.waitFor();
      await box.fill('See you at eight');
      let encrypted = false;
      t.onEncrypt = async () => {
        encrypted = true;
        await change(t);
      };
      await box.press('Enter');
      await t.page.getByText(NOT_SENT).waitFor();
      ensure(encrypted, 'the extension was never asked');
      ensure((await box.inputValue()) === 'See you at eight', 'the text is gone');
      const messages = t.sent.filter((e) => [4, 13, 14, 1059].includes(e.kind));
      ensure(!messages.length, `sent ${messages.map((e) => e.kind)}`);
      await shot(`${format} not sent`);
      // Nothing is wrong with the message: it goes once Anna is back.
      await t.otherTabIs(t.anna);
      await t.notice().waitFor({ state: 'detached' });
      await box.press('Enter');
      await until(async () => (await box.inputValue()) === '', 'the message being sent');
      ensure(
        t.sent.some((e) => e.kind === (format === 'nip04' ? 4 : 1059)),
        'not sent after coming back'
      );
    });

for (const format of ['nip17', 'nip04'])
  step(
    `${format}: a message that arrives while stopped shows once it carries on`,
    {},
    async (t) => {
      await t.open(`/messages?pubkey=${t.cook.pubkey}`);
      const message = async (text) => {
        if (format === 'nip17')
          return nip59.wrapEvent(
            { kind: 14, created_at: seconds(), tags: [['p', t.anna.pubkey]], content: text },
            t.cook.secret,
            t.anna.pubkey
          );
        const content = await nip04.encrypt(hex(t.cook.secret), t.anna.pubkey, text);
        const tags = [['p', t.anna.pubkey]];
        return finalizeEvent({ kind: 4, created_at: seconds(), tags, content }, t.cook.secret);
      };
      const sees = (text) =>
        t.page.getByText(text, { exact: true }).filter({ visible: true }).first().waitFor();
      t.deliver(await message('Before'));
      await sees('Before');
      await t.stop();
      t.deliver(await message('Meanwhile'));
      await t.page.waitForTimeout(1500);
      ensure(!(await t.page.getByText('Meanwhile').count()), 'opened while stopped');
      await t.carryOn();
      await sees('Meanwhile');
    }
  );

for (const [name, path, placeholder] of [
  ['the pantry', '/my-kitchen/pantry', /^Add ingredient/],
  ['a grocery list', '/my-kitchen/grocery/shop', 'Add an item...']
])
  step(`${name}: what's typed stays, and nothing looks saved`, {}, async (t) => {
    const items = [
      { id: 'Milk', name: 'Milk', normalizedName: 'milk', createdAt: 1, updatedAt: 1 }
    ];
    const list = {
      ...{ id: 'shop', title: 'Shop', recipeLinks: [], createdAt: 1, updatedAt: 1 },
      items: [
        {
          ...{ id: 'Milk', name: 'Milk', quantity: '', category: 'other', checked: false },
          ...{ addedAt: 1, origin: 'manual' }
        }
      ]
    };
    for (const [d, body] of [
      ['pantry', { schemaVersion: 1, items, createdAt: 1, updatedAt: 1 }],
      ['grocery-shop', list]
    ]) {
      const key = nip44.getConversationKey(t.anna.secret, t.anna.pubkey);
      const content = nip44.encrypt(JSON.stringify(body), key);
      const event = { kind: 30078, created_at: seconds() - 1000, tags: [['d', d]], content };
      t.events.push(finalizeEvent(event, t.anna.secret));
    }
    await t.open(path);
    await t.page.getByText('Milk', { exact: true }).first().waitFor();
    const box = t.page.getByPlaceholder(placeholder);
    await box.fill('Tea');
    await t.stop();
    // Straight to the page, past anything that keeps a pointer or key from reaching it.
    await box.evaluate((input) => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    const pressed = await box.click({ timeout: 1500 }).then(
      () => true,
      () => false
    );
    ensure(!pressed, 'the box can still be pressed');
    ensure((await box.inputValue()) === 'Tea', 'the text is gone');
    ensure(!t.sent.some((e) => e.kind === 30078), 'a save was sent');
    await t.carryOn();
    ensure((await box.inputValue()) === 'Tea', 'the text is gone after carrying on');
    await box.press('Enter');
    await until(() => t.sent.some((e) => e.kind === 30078), 'the save after carrying on');
  });

step('the planner: the open editor keeps what was typed', {}, async (t) => {
  await t.open('/my-kitchen/planner');
  await t.page
    .getByRole('button', { name: /^Tuesday Dinner/ })
    .first()
    .click();
  const box = t.page.getByPlaceholder('e.g. Leftovers, Eating out…');
  await box.fill('Tea');
  await t.stop();
  const save = t.page.getByRole('button', { name: 'Save', exact: true });
  await save.evaluate((button) => button.click());
  await t.page.waitForTimeout(500);
  ensure((await box.inputValue()) === 'Tea', 'the editor closed');
  ensure(!t.sent.some((e) => e.kind === 30078), 'a save was sent');
  await t.carryOn();
  await save.click();
  await until(() => t.sent.some((e) => e.kind === 30078), 'the save after carrying on');
});

for (const [width, height] of [
  [360, 740],
  [1280, 900]
])
  step(`the notice fits at ${width} pixels`, { size: [width, height] }, async (t, shot) => {
    await t.open(`/messages?pubkey=${t.cook.pubkey}`);
    await t.page.getByPlaceholder('Type a message...').waitFor();
    await t.stop();
    const box = await t.page.getByRole('alert').filter({ hasText: NOTICE }).boundingBox();
    ensure(box.x >= 0 && box.x + box.width <= width, `sticks out: ${JSON.stringify(box)}`);
    await shot(`notice ${width}`);
    ensure(box.height < height / 2, `covers ${Math.round(box.height)} of ${height} pixels`);
  });

for (const [saved, app] of [
  ['Sidecar', 'Sidecar'],
  ['us under an old key', 'zap.cooking']
])
  for (const choice of ['Cancel', 'Connect', 'every relay answers'])
    step(`a wallet backup from ${saved}, and ${choice}`, { size: [390, 844] }, async (t, shot) => {
      const relay = encodeURIComponent('wss://wallet.test');
      const client = hex(generateSecretKey());
      const url = `nostr+walletconnect://${t.wallet.pubkey}?relay=${relay}&secret=${client}`;
      const key = nip44.getConversationKey(t.anna.secret, t.anna.pubkey);
      const oldSecret = generateSecretKey();
      const old = app === 'zap.cooking';
      const oldKey = nip44.getConversationKey(oldSecret, t.anna.pubkey);
      const content = nip44.encrypt(url, old ? oldKey : key);
      const tags = [
        ['d', old ? 'zapcooking-nwc-backup' : 'sidecar:nwc-backup'],
        ['encryption', 'nip44']
      ];
      const backup = { kind: 30078, created_at: seconds() - 1000, tags, content };
      t.events.push(finalizeEvent(backup, t.anna.secret));
      if (choice !== 'every relay answers') t.refuses = 'mine.test';
      // Any move to another page closes the wallet, and /wallet and / both move on to /explore.
      await t.open('/explore');
      // Until it opens: a tap before the page has started up does nothing.
      const opened = t.page.locator('.wallet-modal-body');
      await until(async () => {
        await t.page.getByRole('button', { name: 'Wallet', exact: true }).click();
        const shows = opened.waitFor({ timeout: 2000 });
        return shows.then(
          () => true,
          () => false
        );
      }, 'the wallet opening');
      await t.page.getByRole('button', { name: /^NWC \(Nostr Wallet Connect\)/ }).click();
      // Left in the browser by an earlier sign-in. Stored only now, so it doesn't sign in itself.
      if (old)
        await t.page.evaluate(
          (secret) => localStorage.setItem('nostrcooking_privateKey', secret),
          hex(oldSecret)
        );
      await t.page.getByRole('button', { name: 'Restore from Nostr Backup' }).click();
      const question = t.page.getByRole('dialog', { name: 'Connect this wallet?' });
      const saves = () => t.sent.filter((e) => e.kind === 30078);
      const isConnected = async () => {
        await t.page.getByText(`NWC wallet restored from your ${app} backup!`).waitFor();
        if (!old) return;
        await until(() => saves().length, 'the backup being saved again');
        ensure(nip44.decrypt(saves()[0].content, key) === url, 'saved something else');
      };
      if (choice === 'every relay answers') {
        await isConnected();
        ensure(!(await question.count()), 'asked though every relay answered');
        return;
      }
      await question.waitFor();
      ensure(!t.walletAsked, 'the wallet was connected before the answer');
      ensure(!saves().length, 'the backup was saved again before the answer');
      if (!old) await shot(`backup question ${choice}`);
      await question.getByRole('button', { name: choice, exact: true }).click();
      if (choice === 'Connect') return isConnected();
      await question.waitFor({ state: 'detached' });
      await t.page.waitForTimeout(1500);
      ensure(!t.walletAsked, 'the wallet was connected anyway');
      ensure(!saves().length, 'the backup was saved again anyway');
      const stored = await t.page.evaluate(() => JSON.stringify({ ...localStorage }));
      ensure(!stored.includes(client), 'the connection was stored');
    });

let failed = 0;
const waiting = steps.filter(({ name }) => name.includes(process.env.ONLY || ''));
async function worker() {
  for (let next; (next = waiting.shift());) {
    const { name, options, run } = next;
    let t;
    const shot = (label) =>
      process.env.SHOTS &&
      t.page.screenshot({
        path: `${process.env.SHOTS}/${`${engine} ${label}`.replace(/\W+/g, '-')}.png`
      });
    try {
      t = await setUp(options);
      await run(t, shot);
      ensure(!t.errors.length, `page errors: ${t.errors}`);
      console.log(`PASS ${name}`);
    } catch (error) {
      failed++;
      if (t?.page) await shot(`FAILED ${name}`)?.catch(() => {});
      console.log(`FAIL ${name}\n     ${String(error.message).split('\n').slice(0, 3).join(' ')}`);
    } finally {
      await t?.context.close();
    }
  }
}
await Promise.all(Array.from({ length: Number(process.env.AT_ONCE) || 3 }, worker));
await browser.close();
console.log(failed ? `${failed} failed` : 'All passed');
process.exit(failed ? 1 : 0);
