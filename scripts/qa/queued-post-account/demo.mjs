// Browser check: a post waiting to be retried only ever goes out under the
// account that wrote it, and goes out by itself once the internet is back or the
// page is opened again.
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/queued-post-account/demo.mjs
//   # another host: QA_URL=https://…   Safari's engine: BROWSER=webkit
//
// Two accounts made for the run, held by a pretend extension, or a pretend remote signer. Every relay and API
// is faked, so nothing is published.
//
// "With a retry on its way" fails without the fix: the next account publishes the post.
//
// The queue is sent oldest first, so once a newer post has arrived, an older one
// that was going to be sent already has been.
import { finalizeEvent, generateSecretKey, getPublicKey, nip44, verifyEvent } from 'nostr-tools';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const account = () => {
  const secret = generateSecretKey();
  return { secret, pubkey: getPublicKey(secret) };
};
const alice = account();
// A remote signer has its own key, separate from the cook's.
const bunker = account();
const bob = account();
const nameOf = (pubkey) =>
  pubkey === alice.pubkey ? 'Alice' : pubkey === bob.pubkey ? 'Bob' : pubkey;

const browser = await playwright[process.env.BROWSER || 'chromium'].launch({
  executablePath: process.env.CHROME_PATH || undefined
});
let failed = 0;

async function device() {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 1280, height: 900 }
  });
  context.setDefaultTimeout(15000);
  const d = {
    context,
    notes: [],
    offered: [],
    signed: [],
    bunkerSubs: [],
    refusing: false,
    silent: false
  };
  await context.exposeFunction('__sign', (pubkey, event) => {
    if (event.kind === 1) d.signed.push(event.content);
    return finalizeEvent(event, (pubkey === alice.pubkey ? alice : bob).secret);
  });
  await context.addInitScript(() => {
    // The extension holds whichever account this page was opened as.
    window.__account = localStorage.getItem('qa_account');
    if (!window.__account) return;
    window.nostr = {
      getPublicKey: async () => window.__account,
      signEvent: async ({ kind, created_at, tags, content }) =>
        window.__sign(window.__account, { kind, created_at, tags, content })
    };
  });
  await context.route('**/api/**', (route) => route.fulfill({ status: 503, json: {} }));
  await context.routeWebSocket(/.*/, (ws) => {
    ws.onMessage((raw) => {
      const [type, body, ...filters] = JSON.parse(String(raw));
      if (type === 'REQ') {
        ws.send(JSON.stringify(['EOSE', body]));
        if (filters.some((f) => f.kinds?.includes(24133))) d.bunkerSubs.push([ws, body]);
      }
      if (type !== 'EVENT') return;
      if (body.kind === 24133) bunkerAsked(d, body);
      if (body.kind !== 1) return ws.send(JSON.stringify(['OK', body.id, true, '']));
      d.offered.push(body);
      if (d.silent) return;
      if (d.refusing) return ws.send(JSON.stringify(['OK', body.id, false, 'error: try later']));
      if (!d.notes.some((e) => e.id === body.id)) d.notes.push(body);
      ws.send(JSON.stringify(['OK', body.id, true, '']));
    });
  });
  d.page = await context.newPage();
  // A page on this site to set things up from, without the app running.
  await context.route('**/qa-blank', (route) =>
    route.fulfill({ contentType: 'text/html', body: 'blank' })
  );
  return d;
}

/** Close the app. One of its own page loads can get in the way, so that's tried again. */
async function leaveApp(d) {
  await until(
    () =>
      d.page.goto(`${BASE}/qa-blank`).then(
        () => true,
        (e) => {
          if (!/interrupted by another navigation/.test(e.message)) throw e;
        }
      ),
    'the app closing'
  );
}

/** Open the app signed in as `who`, with whatever the last account left in the queue. */
async function openAs(d, who) {
  await leaveApp(d);
  await d.page.evaluate((pubkey) => {
    localStorage.setItem('qa_account', pubkey);
    localStorage.setItem('nostrcooking_loggedInPublicKey', pubkey);
    localStorage.setItem('nostrcooking_authMethod', 'nip07');
  }, who.pubkey);
  await d.page.goto(`${BASE}/feed`);
}

/** The same, with a remote signer that only starts answering after `wait` ms. */
async function openWithBunker(d, who, wait) {
  await leaveApp(d);
  await d.page.evaluate(
    ([pubkey, info]) => {
      localStorage.removeItem('qa_account');
      localStorage.setItem('nostrcooking_loggedInPublicKey', pubkey);
      localStorage.setItem('nostrcooking_authMethod', 'nip46');
      localStorage.setItem('nostrcooking_nip46', JSON.stringify(info));
    },
    [
      who.pubkey,
      {
        signerPubkey: bunker.pubkey,
        userPubkey: who.pubkey,
        relays: ['wss://bunker.example'],
        connectionString: `bunker://${bunker.pubkey}`,
        localPrivateKey: Buffer.from(generateSecretKey()).toString('hex')
      }
    ]
  );
  d.bunkerAwake = Date.now() + wait;
  await d.page.goto(`${BASE}/feed`);
}

const seen = new Set();
async function bunkerAsked(d, request) {
  if (seen.has(request.id)) return;
  seen.add(request.id);
  const key = nip44.getConversationKey(bunker.secret, request.pubkey);
  const { id, method, params } = JSON.parse(nip44.decrypt(request.content, key));
  await pause(d.bunkerAwake - Date.now());
  let result = 'ack';
  if (method === 'get_public_key') result = alice.pubkey;
  if (method === 'sign_event') {
    const { kind, created_at, tags, content } = JSON.parse(params[0]);
    if (kind === 1) d.signed.push(content);
    result = JSON.stringify(finalizeEvent({ kind, created_at, tags, content }, alice.secret));
  }
  const answer = finalizeEvent(
    {
      kind: 24133,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['p', request.pubkey]],
      content: nip44.encrypt(JSON.stringify({ id, result }), key)
    },
    bunker.secret
  );
  for (const [ws, sub] of d.bunkerSubs) {
    try {
      ws.send(JSON.stringify(['EVENT', sub, answer]));
    } catch {
      // That page has closed.
    }
  }
}

const queued = (d) =>
  d.page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open('zapcooking-publish-queue');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const all = open.result
            .transaction('pendingPublishes')
            .objectStore('pendingPublishes')
            .getAll();
          all.onsuccess = () => {
            open.result.close();
            resolve(all.result);
          };
        };
      })
  );

/** Write a post the relays refuse, and wait until the first try has failed. */
async function postRefused(d, text, { offline = false } = {}) {
  d.refusing = true;
  const { page } = d;
  const box = page.locator('[data-placeholder][contenteditable=true]').first();
  // The button is on the page before the app is running, so one press may do nothing.
  await until(async () => {
    if (await box.isVisible()) return true;
    const soon = { timeout: 1000 };
    const create = page.locator('button.create-trigger');
    try {
      if ((await create.getAttribute('aria-expanded', soon)) !== 'true') await create.click(soon);
      await page.getByRole('button', { name: 'New post' }).click(soon);
      await box.waitFor(soon);
      return true;
    } catch {
      return false;
    }
  }, 'the composer opening');
  await box.click();
  await page.keyboard.type(text);
  if (offline) await d.context.setOffline(true);
  await page.getByRole('button', { name: 'Post', exact: true }).click();
  await until(
    async () => (await queued(d)).some((p) => p.eventData.content === text && p.lastAttempt),
    `${text} queued`
  );
}

async function until(done, what, ms = 40000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`never happened: ${what}`);
}
const arrived = (d, text) =>
  until(() => d.notes.some((e) => e.content === text), `${text} reaching a relay`);
function expectNotes(d, wanted) {
  // Every post sent to a relay, refused ones too.
  for (const e of d.offered) {
    const by = e.content === 'salad' ? 'Bob' : 'Alice';
    if (nameOf(e.pubkey) !== by)
      throw new Error(`${by}'s ${e.content} was sent as ${nameOf(e.pubkey)}`);
  }
  const got = d.notes.map((e) => `${e.content} by ${nameOf(e.pubkey)}`).sort();
  if (JSON.stringify(got) !== JSON.stringify([...wanted].sort()))
    throw new Error(`relays got [${got.join(', ')}], not [${wanted.join(', ')}]`);
  if (!d.notes.every((e) => verifyEvent(e))) throw new Error('a signature is wrong');
}

/** The relays have `text`, it has left the queue, and nobody was asked to sign it again. */
async function sentOnce(d, text) {
  await arrived(d, text);
  await until(async () => (await queued(d)).length === 0, 'the queue emptied');
  await pause(5000);
  const asked = d.signed.filter((content) => content === text).length;
  if (asked !== 1) throw new Error(`the signer was asked ${asked} times`);
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function step(name, run) {
  const d = await device();
  try {
    await run(d);
    console.log(`PASS ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${String(e.message).split('\n')[0]}`);
    if (process.env.SHOTS)
      await d.page.screenshot({ path: `${process.env.SHOTS}/${name.replace(/\W+/g, '-')}.png` });
  } finally {
    await d.context.close();
  }
}

await Promise.all([
  step('the same account: the retry goes out', async (d) => {
    await openAs(d, alice);
    await postRefused(d, 'soup');
    d.refusing = false;
    await arrived(d, 'soup');
    expectNotes(d, ['soup by Alice']);
  }),
  step('another account signs in: only its own post goes out', async (d) => {
    await openAs(d, alice);
    await postRefused(d, 'soup');
    await openAs(d, bob);
    await postRefused(d, 'salad');
    d.refusing = false;
    await arrived(d, 'salad');
    expectNotes(d, ['salad by Bob']);
  }),
  step('its author signs in again: it only goes out as theirs', async (d) => {
    await openAs(d, alice);
    await postRefused(d, 'soup');
    await openAs(d, bob);
    await leaveApp(d);
    // Each change of account empties the queue, so the post is only still there
    // if this left before Bob was signed in.
    const changed = await d.page.evaluate(
      (pubkey) => localStorage.getItem('nostrcooking_lastUserPubkey') === pubkey,
      bob.pubkey
    );
    if (process.env.VERBOSE) console.log(`     Bob got signed in: ${changed}`);
    await openAs(d, alice);
    await postRefused(d, 'bread');
    d.refusing = false;
    await arrived(d, 'bread');
    expectNotes(d, changed ? ['bread by Alice'] : ['soup by Alice', 'bread by Alice']);
  }),
  step('signing out: the post goes with the account', async (d) => {
    await openAs(d, alice);
    await postRefused(d, 'soup');
    await d.page.goto(`${BASE}/settings#security`);
    await signOut(d.page);
    await until(async () => (await queued(d)).length === 0, 'the queue emptied');
    await openAs(d, bob);
    await postRefused(d, 'salad');
    d.refusing = false;
    await arrived(d, 'salad');
    expectNotes(d, ['salad by Bob']);
  }),
  step('signing out and in as someone else, with a retry on its way', async (d) => {
    await openAs(d, alice);
    await postRefused(d, 'soup');
    // The retry goes out and no relay answers, so it's still going when Alice leaves.
    d.silent = true;
    const before = d.offered.length;
    await until(() => d.offered.length > before, 'the retry starting');
    // All in one page: a reload would stop the retry.
    await d.page.evaluate(() => {
      const link = document.createElement('a');
      link.href = '/settings#security';
      document.body.append(link);
      link.click();
      link.remove();
    });
    await signOut(d.page);
    await d.page.evaluate((pubkey) => (window.__account = pubkey), bob.pubkey);
    await d.page.getByRole('button', { name: 'Use a Nostr extension' }).click();
    await d.page.waitForURL((url) => url.pathname !== '/login');
    d.silent = false;
    await postRefused(d, 'salad');
    d.refusing = false;
    await arrived(d, 'salad');
    expectNotes(d, ['salad by Bob']);
  }),
  step('a post queued before authors were saved is not sent', async (d) => {
    await openAs(d, alice);
    await postRefused(d, 'soup');
    await leaveApp(d);
    await d.page.evaluate(
      () =>
        new Promise((resolve) => {
          const open = indexedDB.open('zapcooking-publish-queue');
          open.onsuccess = () => {
            const tx = open.result.transaction('pendingPublishes', 'readwrite');
            const store = tx.objectStore('pendingPublishes');
            store.getAll().onsuccess = (e) => {
              for (const { pubkey: _, ...old } of e.target.result) store.put(old);
            };
            tx.oncomplete = () => {
              open.result.close();
              resolve();
            };
          };
        })
    );
    await openAs(d, alice);
    await postRefused(d, 'bread');
    d.refusing = false;
    await arrived(d, 'bread');
    expectNotes(d, ['bread by Alice']);
  }),
  step('the internet comes back: the post goes out once', async (d) => {
    await openAs(d, alice);
    await postRefused(d, 'soup', { offline: true });
    await pause(6000);
    const [{ retryCount }] = await queued(d);
    if (retryCount) throw new Error(`being offline used ${retryCount} of its tries`);
    d.signed = [];
    d.refusing = false;
    await d.context.setOffline(false);
    await sentOnce(d, 'soup');
    expectNotes(d, ['soup by Alice']);
  }),
  step('the page is opened again: the post goes out once', async (d) => {
    await openAs(d, alice);
    await postRefused(d, 'soup');
    await leaveApp(d);
    d.signed = [];
    d.refusing = false;
    await openAs(d, alice);
    await sentOnce(d, 'soup');
    expectNotes(d, ['soup by Alice']);
  }),
  step('the page is opened again in two tabs: the post still goes out once', async (d) => {
    await openAs(d, alice);
    await postRefused(d, 'soup');
    await leaveApp(d);
    d.signed = [];
    d.refusing = false;
    const other = await d.context.newPage();
    await Promise.all([openAs(d, alice), other.goto(`${BASE}/feed`)]);
    await sentOnce(d, 'soup');
    expectNotes(d, ['soup by Alice']);
  }),
  step('opened again with a remote signer that takes 20 seconds: it goes out once', async (d) => {
    await openAs(d, alice);
    await postRefused(d, 'soup');
    await leaveApp(d);
    d.signed = [];
    d.refusing = false;
    await openWithBunker(d, alice, 20000);
    await sentOnce(d, 'soup');
    expectNotes(d, ['soup by Alice']);
  }),
  step('the page is opened again as someone else: the post is not sent', async (d) => {
    await openAs(d, alice);
    await postRefused(d, 'soup');
    await leaveApp(d);
    d.signed = [];
    d.refusing = false;
    await openAs(d, bob);
    // Another account's queue is emptied once someone new signs in.
    await until(async () => (await queued(d)).length === 0, 'the queue emptied');
    await pause(5000);
    if (d.signed.length) throw new Error(`the signer was asked for ${d.signed}`);
    expectNotes(d, []);
  })
]);

async function signOut(page) {
  const buttons = page.getByRole('button', { name: 'Disconnect', exact: true });
  await until(async () => {
    if ((await buttons.count()) < 2) await buttons.first().click({ timeout: 5000 });
    return (await buttons.count()) > 1;
  }, 'being asked to confirm');
  await buttons.last().click();
  // Something is unsent, so it asks once more.
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await page.waitForURL((url) => url.pathname === '/login');
}

await browser.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
