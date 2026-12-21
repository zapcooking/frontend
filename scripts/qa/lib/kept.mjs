// What the kept-changes checks (#1171) share. Nothing is published: every relay is faked
// in the browser, and each step signs in with keys made for it, held by a pretend extension.
import { finalizeEvent, generateSecretKey, getPublicKey, nip44 } from 'nostr-tools';
import { goTo } from './goTo.mjs';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
export const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const SIZES = { phone: { width: 390, height: 844 }, desktop: { width: 1280, height: 800 } };
export const KEPT = 'zapcooking-kept-changes';
export const check = (ok, message) => {
  if (!ok) throw new Error(message);
};
export const same = (got, want, what) =>
  check(
    JSON.stringify(got) === JSON.stringify(want),
    `${what}: ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`
  );
export const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function until(test, what, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await test()) return;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await pause(50);
  }
}
export const UNOPENED =
  "Some unsaved changes on this device couldn't be opened. Signing out deletes them.";
export const tag = (event, name) => event.tags.find((t) => t[0] === name)?.[1];
const browser = await playwright[process.env.BROWSER || 'chromium'].launch({
  executablePath: process.env.CHROME_PATH || undefined
});

function account() {
  const secret = generateSecretKey();
  const pubkey = getPublicKey(secret);
  return { secret, pubkey, key: nip44.getConversationKey(secret, pubkey) };
}

/**
 * A browser with two accounts, a pretend extension and pretend relays. `home`: the page
 * a visit opens. `more(t)` adds what's needed for that page, with at least `t.ready(page)`.
 */
async function setUp(size, home, more) {
  const anna = account();
  const ben = account();
  const who = { [anna.pubkey]: anna, [ben.pubkey]: ben };
  const t = {
    anna,
    ben,
    /** What relays do with a save: 'ok', 'refuse', or 'quiet' (takes it and never says so). */
    writes: 'ok',
    reads: 'ok',
    ms: 20,
    /** Saves that relays have, and don't return yet. */
    hides: () => false,
    /** The signer doesn't answer until this is false. */
    holdSigner: false,
    held: [],
    deletions: [],
    /** Every request a signer got, with the account it was for. */
    asked: [],
    errors: []
  };
  const context = (t.context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: SIZES[size]
  }));
  await context.exposeFunction('__qa', async (what, pubkey, arg) => {
    t.asked.push({ what, pubkey, arg: typeof arg === 'string' ? arg : JSON.stringify(arg) });
    const { secret, key } = who[pubkey];
    if (what === 'decrypt') return nip44.decrypt(arg, key);
    if (what === 'encrypt') return nip44.encrypt(arg, key);
    while (t.holdSigner && arg.kind === 30078) await pause(20);
    return finalizeEvent(arg, secret);
  });
  await context.addInitScript(() => {
    const me = localStorage.getItem('qa_account');
    if (!me) return;
    window.nostr = {
      getPublicKey: async () => me,
      signEvent: ({ kind, created_at, tags, content }) =>
        window.__qa('sign', me, { kind, created_at, tags, content }),
      nip44: {
        encrypt: (_peer, text) => window.__qa('encrypt', me, text),
        decrypt: (_peer, text) => window.__qa('decrypt', me, text)
      }
    };
  });
  await context.route('**/api/**', (route) => route.fulfill({ status: 503, json: {} }));
  await context.route('**/qa-blank', (route) =>
    route.fulfill({ contentType: 'text/html', body: 'blank' })
  );
  await context.routeWebSocket(/.*/, (ws) => {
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
        const plan = id.kind === 30078;
        if (id.kind === 5) t.deletions.push(id);
        if (plan && t.writes === 'refuse') return send(['OK', id.id, false, 'blocked']);
        if (plan && !t.held.some((e) => e.id === id.id)) t.held.push(id);
        if (!plan || t.writes === 'ok') send(['OK', id.id, true, '']);
        return;
      }
      if (type !== 'REQ' || t.reads === 'silent') return;
      const held = t.held.filter((e) => !t.hides(e));
      for (const f of filters) {
        for (const e of held) {
          if (f.kinds && !f.kinds.includes(e.kind)) continue;
          if (f.authors && !f.authors.includes(e.pubkey)) continue;
          if (f['#d'] && !f['#d'].includes(tag(e, 'd'))) continue;
          if (f['#a'] && !f['#a'].includes(tag(e, 'a'))) continue;
          const newer = (o) =>
            o.kind === e.kind && o.pubkey === e.pubkey && tag(o, 'd') === tag(e, 'd');
          if (e.kind === 30078 && held.some((o) => newer(o) && o.created_at > e.created_at))
            continue;
          send(['EVENT', id, e]);
        }
      }
      send(['EOSE', id]);
    });
  });

  t.newPage = async () => {
    const page = await context.newPage();
    page.setDefaultTimeout(30000);
    page.on('pageerror', (e) => t.errors.push(e.message));
    page.on('dialog', (d) => void d.accept().catch(() => {}));
    return page;
  };
  /** Closes every page at once, as when the browser is closed, and opens `path` as `who`. */
  t.visit = async (as = anna, path = home) => {
    const before = context.pages();
    const page = await t.newPage();
    await Promise.all(before.map((p) => p.close()));
    await goTo(page, `${BASE}/qa-blank`);
    await page.evaluate((pubkey) => {
      localStorage.setItem('qa_account', pubkey);
      localStorage.setItem('nostrcooking_loggedInPublicKey', pubkey);
      localStorage.setItem('nostrcooking_authMethod', 'nip07');
    }, as.pubkey);
    t.page = page;
    await goTo(page, `${BASE}${path}`);
    if (path === home) await t.ready(page);
    return page;
  };
  t.sees = (text, page = t.page) =>
    page.getByText(text, { exact: true }).filter({ visible: true }).first().waitFor();
  /** Everything in this site's storage, as text, and how many kept copies and keys there are. */
  t.storage = () =>
    t.page.evaluate(async (KEPT) => {
      const all = [JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage })];
      const count = { copies: 0, keys: 0 };
      const ask = (request) =>
        new Promise((ok, no) => {
          request.onsuccess = () => ok(request.result);
          request.onerror = () => no(request.error);
        });
      const names = (await indexedDB.databases()).map((d) => d.name);
      for (const name of names) {
        const db = await ask(indexedDB.open(name));
        for (const store of db.objectStoreNames) {
          const rows = await ask(db.transaction(store).objectStore(store).getAll());
          if (name === KEPT) count[store] = rows.length;
          for (const row of rows) {
            all.push(
              JSON.stringify(row, (_k, v) =>
                v instanceof ArrayBuffer || ArrayBuffer.isView(v)
                  ? new TextDecoder('latin1').decode(v)
                  : v instanceof CryptoKey
                    ? `CryptoKey extractable=${v.extractable}`
                    : v
              )
            );
          }
        }
        db.close();
      }
      return { text: all.join('\n'), ...count };
    }, KEPT);
  t.kept = async () => {
    const { copies, keys } = await t.storage();
    return { copies, keys };
  };
  t.keeps = (copies) =>
    until(async () => (await t.storage()).copies === copies, `${copies} kept copies`);
  t.logOut = async (page = t.page) => {
    const out = page.getByRole('button', { name: 'Log out' });
    // The menu is still open after "Stay signed in".
    if (!(await out.isVisible())) {
      await page.getByRole('button', { name: 'Open user menu' }).first().click();
    }
    await out.click();
  };
  t.button = (name) => t.page.getByRole('button', { name, exact: true });
  t.question = () => t.page.locator('dialog [role=status]');
  t.asks = (text) =>
    until(
      async () =>
        (await t
          .question()
          .textContent({ timeout: 500 })
          .catch(() => '')) === text,
      `the question: ${text}`
    );
  t.signedOut = () =>
    until(
      () =>
        t.page
          .evaluate(() => !localStorage.getItem('nostrcooking_loggedInPublicKey'))
          .catch(() => false),
      'signing out'
    );
  /** The last step of signing out reloads the page. */
  t.nothingLeft = async (...texts) => {
    await t.signedOut();
    await until(async () => {
      const left = await t.storage().catch(() => null);
      return left && !left.copies && !left.keys;
    }, 'the copies and key going');
    await pause(1500);
    const left = await t.storage();
    same([left.copies, left.keys], [0, 0], 'kept copies and keys after signing out');
    for (const text of texts) check(!left.text.includes(text), `"${text}" is still in storage`);
  };
  /** An unsent post that has been given up on. */
  t.unsentPosts = (count) =>
    t.page.evaluate(
      ([pubkey, count]) =>
        new Promise((ok, no) => {
          const open = indexedDB.open('zapcooking-publish-queue');
          open.onerror = () => no(open.error);
          open.onsuccess = () => {
            const tx = open.result.transaction('pendingPublishes', 'readwrite');
            for (let i = 0; i < count; i++) {
              tx.objectStore('pendingPublishes').put({
                id: `qa-${i}`,
                pubkey,
                eventData: {
                  kind: 1,
                  content: `post ${i}`,
                  tags: [],
                  created_at: Math.floor(Date.now() / 1000)
                },
                relayMode: 'all',
                createdAt: Date.now(),
                retryCount: 3,
                lastAttempt: Date.now(),
                lastError: 'refused',
                status: 'stopped',
                checked: true
              });
            }
            tx.oncomplete = () => (open.result.close(), ok());
            tx.onerror = () => no(tx.error);
          };
        }),
      [anna.pubkey, count]
    );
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
  more(t);
  return t;
}

/** Runs each step at phone and desktop size, then ends the process. */
export async function runSteps(steps, home, more) {
  const waiting = Object.entries(steps)
    .filter(([name]) => name.includes(process.env.ONLY || ''))
    .flatMap(([name, run]) => Object.keys(SIZES).map((size) => ({ name, run, size })));
  let failed = 0;
  const worker = async () => {
    for (let next; (next = waiting.shift());) {
      const { name, run, size } = next;
      let t;
      const shot = async (label) => {
        if (!process.env.SHOTS) return;
        // The question fades in.
        await t.page.evaluate(() =>
          Promise.allSettled(
            [...document.querySelectorAll('dialog')]
              .flatMap((dialog) => [dialog, ...dialog.querySelectorAll('*'), dialog.parentElement])
              .flatMap((node) => node.getAnimations())
              .filter((a) => Number.isFinite(a.effect.getComputedTiming().endTime))
              .map((a) => a.finished)
          )
        );
        await t.page.screenshot({
          path: `${process.env.SHOTS}/${`${size} ${label}`.replace(/\W+/g, '-')}.png`
        });
      };
      try {
        t = await setUp(size, home, more);
        await run(t, shot);
        check(!t.errors.length, `page errors: ${t.errors}`);
        console.log(`PASS ${size}: ${name}`);
      } catch (e) {
        failed += 1;
        if (t?.page) await shot(`FAILED ${name}`)?.catch(() => {});
        console.log(
          `FAIL ${size}: ${name}\n     ${String(e.message).split('\n').slice(0, 4).join(' ')}`
        );
      } finally {
        await t?.context.close();
      }
    }
  };
  await Promise.all(Array.from({ length: Number(process.env.AT_ONCE) || 3 }, worker));
  await browser.close();
  console.log(failed ? `${failed} failed` : 'All passed');
  process.exit(failed ? 1 : 0);
}
