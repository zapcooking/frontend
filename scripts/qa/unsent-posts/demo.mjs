// Browser check: posts, votes and pack deletions that couldn't be sent (#1118).
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/unsent-posts/demo.mjs
//   # another host: QA_URL=https://…   Safari's engine: BROWSER=webkit
//   # one step: ONLY=vote   screenshots: SHOTS=/some/folder
//
// Two accounts made for the run. Every relay and API is faked, so nothing is
// published. "25 hours later" is the stored item made 25 hours older.
import { finalizeEvent, generateSecretKey, getPublicKey, nip19, nip44 } from 'nostr-tools';
import { goTo } from '../lib/goTo.mjs';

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

const browser = await playwright[process.env.BROWSER || 'chromium'].launch({
  executablePath: process.env.CHROME_PATH || undefined
});
let failed = 0;

const matches = (f, e) =>
  (!f.ids || f.ids.includes(e.id)) &&
  (!f.kinds || f.kinds.includes(e.kind)) &&
  (!f.authors || f.authors.includes(e.pubkey)) &&
  (!f.since || e.created_at >= f.since) &&
  Object.entries(f).every(
    ([k, v]) => k[0] !== '#' || e.tags.some((t) => t[0] === k[1] && v.includes(t[1]))
  );

async function device() {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 1280, height: 900 }
  });
  context.setDefaultTimeout(15000);
  // A link to a note makes the preview server look for it first, which can be slow.
  context.setDefaultNavigationTimeout(45000);
  const d = {
    context,
    notes: [],
    offered: [],
    bunkerSubs: [],
    // Kinds the relays refuse, or take without answering.
    refused: new Set(),
    silent: new Set(),
    // Nothing gets an answer.
    down: false,
    events: []
  };
  await context.exposeFunction('__sign', (pubkey, event) => {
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
  await context.route(/\/api\/schedule/, (route) => route.fulfill({ json: { items: [] } }));
  await context.routeWebSocket(/.*/, (ws) => {
    if (d.down) return ws.close();
    ws.onMessage((raw) => {
      if (d.down) return;
      const [type, body, ...filters] = JSON.parse(String(raw));
      if (type === 'REQ') {
        for (const e of d.events)
          if (filters.some((f) => matches(f, e))) ws.send(JSON.stringify(['EVENT', body, e]));
        ws.send(JSON.stringify(['EOSE', body]));
        if (filters.some((f) => f.kinds?.includes(24133))) d.bunkerSubs.push([ws, body]);
      }
      if (type !== 'EVENT') return;
      if (body.kind === 24133) bunkerAsked(d, body);
      d.offered.push(body);
      if (d.refused.has(body.kind))
        return ws.send(JSON.stringify(['OK', body.id, false, 'error: try later']));
      if (!d.events.some((e) => e.id === body.id)) d.events.push(body);
      if (!d.silent.has(body.kind)) ws.send(JSON.stringify(['OK', body.id, true, '']));
    });
  });
  d.page = await context.newPage();
  // A page on this site to set things up from, without the app running.
  await context.route('**/qa-blank', (route) =>
    route.fulfill({ contentType: 'text/html', body: 'blank' })
  );
  return d;
}

/** Close the app. */
const leaveApp = (d) => goTo(d.page, `${BASE}/qa-blank`);

/** Open the app signed in as `who`, with whatever the last account left in the queue. */
async function openAs(d, who, path = '/feed') {
  await leaveApp(d);
  await d.page.evaluate((pubkey) => {
    localStorage.setItem('qa_account', pubkey);
    localStorage.setItem('nostrcooking_loggedInPublicKey', pubkey);
    localStorage.setItem('nostrcooking_authMethod', 'nip07');
  }, who.pubkey);
  await goTo(d.page, `${BASE}${path}`);
}

/** The same, with a remote signer that only starts answering after `wait` ms. */
async function openWithBunker(d, who, path, wait = 0) {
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
  await goTo(d.page, `${BASE}${path}`);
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

/** Change everything in the queue, from a page where the app isn't running. */
async function editQueue(d, change) {
  await leaveApp(d);
  await d.page.evaluate(
    (body) =>
      new Promise((resolve) => {
        const change = new Function('item', body);
        const open = indexedDB.open('zapcooking-publish-queue');
        open.onsuccess = () => {
          const tx = open.result.transaction('pendingPublishes', 'readwrite');
          const store = tx.objectStore('pendingPublishes');
          store.getAll().onsuccess = (e) => {
            for (const item of e.target.result) {
              change(item);
              store.put(item);
            }
          };
          tx.oncomplete = () => {
            open.result.close();
            resolve();
          };
        };
      }),
    change
  );
}
const hoursLater = (d, hours) =>
  editQueue(
    d,
    `item.createdAt -= ${hours} * 3600000; item.eventData.created_at -= ${hours} * 3600;`
  );

const composer = (page) => page.locator('[data-placeholder][contenteditable=true]').first();
async function openComposer(page) {
  // The button is on the page before the app is running, so one press may do nothing.
  await until(async () => {
    if (await composer(page).isVisible()) return true;
    const soon = { timeout: 1000 };
    const create = page.locator('button.create-trigger');
    try {
      if ((await create.getAttribute('aria-expanded', soon)) !== 'true') await create.click(soon);
      await page.getByRole('button', { name: 'New post' }).click(soon);
      await composer(page).waitFor(soon);
      return true;
    } catch {
      return false;
    }
  }, 'the composer opening');
}
const pressPost = (page) => page.getByRole('button', { name: 'Post', exact: true }).click();

/** Write a post that can't be sent, and wait until it's in the queue. */
async function postUnsent(d, text, { offline = false } = {}) {
  // Offline doesn't cut the pretend relays off, so they refuse as well.
  d.refused.add(1);
  await openComposer(d.page);
  await composer(d.page).click();
  await d.page.keyboard.type(text);
  if (offline) await d.context.setOffline(true);
  await pressPost(d.page);
  await until(
    async () => (await queued(d)).some((p) => p.eventData.content === text && p.lastAttempt),
    `${text} queued`
  );
}
/** Posts an unsent one, then comes back once it has been given up on. */
async function stopped(d, who, path = '/my-kitchen/scheduled', change = '') {
  await openAs(d, who);
  await postUnsent(d, 'soup');
  await hoursLater(d, 25);
  if (change) await editQueue(d, change);
  d.refused.clear();
  d.offered = [];
  await openAs(d, who, path);
  await until(async () => (await queued(d))[0]?.status === 'stopped', 'it stopping');
}

const toast = (d, text) => d.page.locator('.toast-container').getByText(text).waitFor();
const rows = (d) => d.page.locator('article[data-unsent]');
const empty = (d) => until(async () => (await queued(d)).length === 0, 'the queue emptied');
const notes = (d) => d.events.filter((e) => e.kind === 1 && e.pubkey === alice.pubkey);
function expect(ok, what) {
  if (!ok) throw new Error(what);
}
async function shot(d, name, locator = d.page) {
  if (!process.env.SHOTS) return;
  // Let it finish sliding in.
  await pause(600);
  await locator.screenshot({
    path: `${process.env.SHOTS}/${process.env.BROWSER || 'chromium'}-${name}.png`
  });
}

/** Check until it's so. A page that changes during a check can't answer, so that's a "not yet". */
async function until(done, what, ms = 40000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    try {
      if (await done()) return;
    } catch (error) {
      if (!/execution context was destroyed/i.test(error.message)) throw error;
      if (process.env.VERBOSE) console.log(`     the page changed, checking again: ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`never happened: ${what}`);
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function step(name, run) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  const d = await device();
  try {
    await run(d);
    console.log(`PASS ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${String(e.message).split('\n').slice(0, 3).join(' ')}`);
    if (process.env.SHOTS)
      await d.page.screenshot({ path: `${process.env.SHOTS}/${name.replace(/\W+/g, '-')}.png` });
  } finally {
    await d.context.close();
  }
}

const IMAGE = 'https://example.com/soup.png';
const PICTURE = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72"><rect width="72" height="72" fill="#c2410c"/></svg>'
);

/** Write a post and press Post while the relays don't answer at all. */
async function postUnanswered(d, text) {
  await openComposer(d.page);
  await composer(d.page).click();
  await d.page.keyboard.type(text);
  // Let the draft save too, so its being cleared is seen.
  await pause(600);
  d.down = true;
  await pressPost(d.page);
  await until(async () => (await queued(d)).length === 1, 'it being saved');
}
const savedDraft = (d) =>
  d.page.evaluate(() =>
    JSON.stringify(Object.entries(localStorage).filter(([k]) => k.includes('note_draft')))
  );
async function logOut(d) {
  await d.page.getByRole('button', { name: 'Open user menu' }).first().click();
  await d.page.getByRole('button', { name: 'Log out' }).click();
}

const steps = [
  () =>
    step('the page is closed during the first try: sent next time, once', async (d) => {
      await openAs(d, alice);
      await postUnanswered(d, 'soup');
      expect(!(await queued(d))[0].lastAttempt, 'the first try was already over');
      const [{ eventData }] = await queued(d);
      await leaveApp(d);
      expect(!(await savedDraft(d)).includes('soup'), 'the draft is still there as well');
      d.down = false;
      await openAs(d, alice);
      await empty(d);
      await pause(3000);
      expect(notes(d).length === 1, `${notes(d).length} posts`);
      expect(notes(d)[0].created_at === eventData.created_at, 'the date changed');
    }),
  () =>
    step(
      'signing out during the first try warns; until then nothing says it is late',
      async (d) => {
        await openAs(d, alice, '/my-kitchen/scheduled');
        await postUnanswered(d, 'soup');
        expect((await rows(d).count()) === 0, 'listed as not sent already');
        await logOut(d);
        await d.page.getByText('You have 1 unsent item.').waitFor({ timeout: 5000 });
        expect(!(await queued(d))[0].lastAttempt, 'the first try was already over');
        await d.page.getByRole('button', { name: 'Stay signed in' }).click();
        await rows(d).getByText('Waiting to send').waitFor();
      }
    ),
  () =>
    step("a browser that can't save it: the composer keeps the text until it's sent", async (d) => {
      await d.context.addInitScript(() => {
        // On the prototype: WebKit forgets a change made to indexedDB itself.
        const { open } = IDBFactory.prototype;
        IDBFactory.prototype.open = function (name, ...rest) {
          if (name === 'zapcooking-publish-queue') throw new Error('blocked');
          return open.call(this, name, ...rest);
        };
      });
      await openAs(d, alice);
      d.refused.add(1);
      await openComposer(d.page);
      await composer(d.page).click();
      await d.page.keyboard.type('soup');
      const told = async () =>
        (await d.page.locator('.toast-container, .mono-foot').allInnerTexts()).join(' ');
      await pressPost(d.page);
      await until(
        async () => /not enough relays/i.test(await told()),
        'being told'
      );
      const said = await told();
      expect(!said.includes('try again while'), `promised a retry: ${said}`);
      expect((await composer(d.page).innerText()).trim() === 'soup', 'the text is gone');
      await shot(d, '13-could-not-save');
      d.refused.clear();
      await pressPost(d.page);
      await until(() => notes(d).length === 1, 'it being sent');
      await until(async () => !(await composer(d.page).isVisible()), 'the composer closing');
      expect(!(await savedDraft(d)).includes('soup'), 'the draft is still there');
    }),
  () =>
    step('written offline, back an hour later: sent once, with its original date', async (d) => {
      await openAs(d, alice);
      await postUnsent(d, 'soup', { offline: true });
      await toast(d, "Not sent yet. We'll try again while zap.cooking is open.");
      await shot(d, '01-queued');
      await d.context.setOffline(false);
      // It may go out right now; hold it until an hour has passed.
      d.refused.add(1);
      await hoursLater(d, 1);
      const [{ eventData }] = await queued(d);
      d.refused.clear();
      d.offered = [];
      await openAs(d, alice);
      await empty(d);
      await pause(3000);
      expect(notes(d).length === 1, `${notes(d).length} posts`);
      expect(notes(d)[0].created_at === eventData.created_at, 'the date changed');
    }),
  () =>
    step('back 25 hours later: kept in Not sent with its picture, and said once', async (d) => {
      await d.context.route(IMAGE, (r) =>
        r.fulfill({ contentType: 'image/svg+xml', body: PICTURE })
      );
      await stopped(
        d,
        alice,
        '/feed',
        `item.eventData.content = 'Tomato soup tonight\\n\\n${IMAGE}'`
      );
      await toast(d, "We couldn't confirm that your post was sent. It's saved in Scheduled.");
      await shot(d, '02-stopped-message');
      await d.page.locator('.toast-container').getByRole('link', { name: 'View' }).click();
      await rows(d).getByText("We couldn't confirm that this post was sent.").waitFor();
      await d.page.getByText('On this device only').waitFor();
      await rows(d).getByText('Tomato soup tonight').waitFor();
      await rows(d).locator(`img[src="${IMAGE}"]`).waitFor();
      await shot(d, '03-not-sent-list');
      await d.page.getByRole('button', { name: 'Calendar' }).click();
      await rows(d).waitFor();
      await shot(d, '04-not-sent-calendar');
      await openAs(d, alice, '/my-kitchen/scheduled');
      await rows(d).waitFor();
      await pause(4000);
      expect((await d.page.locator('.toast-container').innerText()) === '', 'said again');
      expect(!d.offered.some((e) => e.kind === 1), 'it was sent');
    }),
  () =>
    step('three failed tries: the same, without a reload', async (d) => {
      await openAs(d, alice);
      await postUnsent(d, 'soup');
      await toast(d, "We couldn't confirm that your post was sent.");
      expect((await queued(d))[0].retryCount === 3, 'not after three tries');
      await openComposer(d.page);
      const link = d.page.getByRole('link', { name: '1 not sent' });
      await link.waitFor();
      await shot(d, '05-composer');
      await link.click();
      await rows(d).waitFor();
      await until(async () => !(await composer(d.page).isVisible()), 'the composer closing');
    }),
  () =>
    step('edit and post again: the old one goes only once the new one is sent', async (d) => {
      await stopped(d, alice);
      d.page.on('dialog', (dialog) => dialog.accept());
      const again = rows(d).getByRole('button', { name: 'Edit and post again' });
      await again.click();
      await until(
        async () =>
          (await composer(d.page)
            .innerText()
            .catch(() => '')) === 'soup',
        'the text back'
      );
      await composer(d.page).click();
      await d.page.keyboard.press('End');
      await d.page.keyboard.type(' with bread');
      await d.page.keyboard.press('Escape');
      await until(async () => !(await composer(d.page).isVisible()), 'the composer closing');
      expect((await queued(d)).length === 1, 'closing the composer lost it');
      // Opened again from its saved draft, it still takes the old one's place.
      await openComposer(d.page);
      await until(
        async () => (await composer(d.page).innerText()).trim() === 'soup with bread',
        'the draft back'
      );
      await pressPost(d.page);
      await empty(d);
      await rows(d).waitFor({ state: 'detached' });
      const got = notes(d).map((e) => e.content);
      expect(got.length === 1 && got[0] === 'soup with bread', `relays got ${got}`);
    }),
  () =>
    step('a poll comes back with its options', async (d) => {
      await stopped(
        d,
        alice,
        '/my-kitchen/scheduled',
        `item.eventData.kind = 1068; item.eventData.content = 'Lunch?';
       item.eventData.tags = [['option', 'a', 'Ramen'], ['option', 'b', 'Salad'], ['polltype', 'singlechoice']];`
      );
      d.page.on('dialog', (dialog) => dialog.accept());
      await rows(d).getByText('Ramen').waitFor();
      await rows(d).getByRole('button', { name: 'Edit and post again' }).click();
      await composer(d.page).waitFor();
      // Closed without posting: the draft holds no poll, so the row must outlive it.
      await d.page.keyboard.press('Escape');
      await until(async () => !(await composer(d.page).isVisible()), 'the composer closing');
      await rows(d).getByRole('button', { name: 'Edit and post again' }).click();
      await composer(d.page).waitFor();
      await pressPost(d.page);
      await empty(d);
      const polls = d.events.filter((e) => e.kind === 1068);
      const options = polls[0]?.tags.filter((t) => t[0] === 'option').map((t) => t[2]);
      expect(polls.length === 1 && String(options) === 'Ramen,Salad', `relays got ${options}`);
    }),
  () =>
    step('a relay took it without answering: not listed, and never twice', async (d) => {
      await openAs(d, alice);
      d.silent.add(1);
      await openComposer(d.page);
      await composer(d.page).click();
      await d.page.keyboard.type('soup #dinner');
      await pressPost(d.page);
      await until(async () => !!(await queued(d))[0]?.lastAttempt, 'the first try failing');
      await hoursLater(d, 25);
      // The date is part of the id, so put it back.
      await editQueue(d, 'item.eventData.created_at += 25 * 3600');
      await openAs(d, alice);
      await toast(d, 'This post was already sent');
      await shot(d, '06-already-sent');
      await empty(d);
      expect(notes(d).length === 1, `${notes(d).length} posts`);
    }),
  () =>
    step('it turns up after being listed: tapping Edit says so', async (d) => {
      await openAs(d, alice);
      d.silent.add(1);
      await postUnsentSilently(d);
      const note = notes(d)[0];
      d.events = [];
      await hoursLater(d, 25);
      await editQueue(d, 'item.eventData.created_at += 25 * 3600');
      await openAs(d, alice, '/my-kitchen/scheduled');
      await rows(d).getByText("We couldn't confirm").waitFor();
      d.events = [note];
      await rows(d).getByRole('button', { name: 'Edit and post again' }).click();
      await toast(d, 'This post was already sent');
      await empty(d);
      expect(!(await composer(d.page).isVisible()), 'the composer opened');
    }),
  () =>
    step('vote: waiting, stopped, then cast again and counted once', async (d) => {
      const poll = finalizeEvent(
        {
          kind: 1068,
          created_at: Math.floor(Date.now() / 1000) - 60,
          content: 'What should I cook?',
          tags: [
            ['option', 'a', 'Ramen'],
            ['option', 'b', 'Salad'],
            ['polltype', 'singlechoice']
          ]
        },
        bob.secret
      );
      d.events.push(poll);
      const path = `/${nip19.neventEncode({ id: poll.id, author: bob.pubkey })}`;
      await openAs(d, alice, path);
      d.refused.add(1018);
      const option = (name) => d.page.locator('.poll-row').filter({ hasText: name });
      await option('Ramen').click();
      await d.page.getByRole('button', { name: 'Vote', exact: true }).click();
      const waiting = d.page.getByText('Your vote is waiting to send');
      await waiting.waitFor();
      await d.page.getByText(/^1 vote\b/).waitFor();
      await shot(d, '07-vote-waiting');
      await openAs(d, alice, path);
      await waiting.waitFor();
      await toast(d, "We couldn't confirm that your vote was sent.");
      await waiting.waitFor({ state: 'detached' });
      await d.page.getByText(/^0 votes\b/).waitFor();
      await shot(d, '08-vote-stopped');
      await d.page.locator('.toast-container').getByRole('link', { name: 'View' }).click();
      await rows(d).getByText("We couldn't confirm that your vote was sent.").waitFor();
      await shot(d, '09-vote-row', rows(d));
      await rows(d).getByRole('link', { name: 'Open poll' }).click();
      d.refused.clear();
      await option('Salad').click();
      await d.page.getByRole('button', { name: 'Vote', exact: true }).click();
      await d.page.getByText(/^1 vote\b/).waitFor();
      await empty(d);
      const votes = d.events.filter((e) => e.kind === 1018);
      expect(votes.length === 1 && votes[0].tags.some((t) => t[1] === 'b'), 'the wrong vote');
    }),
  () =>
    step('vote: one that goes out later stays counted', async (d) => {
      const poll = finalizeEvent(
        {
          kind: 1068,
          created_at: Math.floor(Date.now() / 1000) - 60,
          content: 'What should I cook?',
          tags: [
            ['option', 'a', 'Ramen'],
            ['option', 'b', 'Salad'],
            ['polltype', 'singlechoice']
          ]
        },
        bob.secret
      );
      d.events.push(poll);
      await openAs(d, alice, `/${nip19.neventEncode({ id: poll.id, author: bob.pubkey })}`);
      d.refused.add(1018);
      await d.page.locator('.poll-row').filter({ hasText: 'Ramen' }).click();
      await d.page.getByRole('button', { name: 'Vote', exact: true }).click();
      const waiting = d.page.getByText('Your vote is waiting to send');
      await waiting.waitFor();
      d.refused.clear();
      await waiting.waitFor({ state: 'detached' });
      await pause(500);
      await d.page.getByText(/^1 vote\b/).waitFor({ timeout: 1000 });
    }),
  () =>
    step('a pack that was not deleted, and one still waiting; removing both', async (d) => {
      await openAs(d, alice);
      await postUnsent(d, 'soup');
      await hoursLater(d, 25);
      await editQueue(
        d,
        `item.eventData.kind = 5; item.eventData.content = 'Deleted by author';
       item.eventData.tags = [['e', '${'c'.repeat(64)}'], ['a', '30004:${alice.pubkey}:weeknight'], ['k', '30004']];`
      );
      await openAs(d, alice, '/my-kitchen/scheduled');
      await rows(d).getByText("We couldn't confirm that this pack was deleted.").waitFor();
      const link = await rows(d).getByRole('link', { name: 'Open pack' }).getAttribute('href');
      expect(link.startsWith('/pack/naddr1'), link);
      await postUnsent(d, 'salad', { offline: true });
      await rows(d).getByText('Waiting to send').waitFor();
      await shot(d, '10-pack-and-waiting');
      let answer = false;
      const asked = [];
      d.page.on('dialog', (dialog) => {
        asked.push(dialog.message());
        return answer ? dialog.accept() : dialog.dismiss();
      });
      await rows(d).first().getByRole('button', { name: 'Remove' }).click();
      expect((await queued(d)).length === 2, 'removed without a yes');
      answer = true;
      await rows(d).first().getByRole('button', { name: 'Remove' }).click();
      await until(async () => (await rows(d).count()) === 1, 'the first row going');
      await rows(d).first().getByRole('button', { name: 'Remove' }).click();
      await empty(d);
      expect(asked[1].includes('stop trying') && !asked[2].includes('stop trying'), `${asked}`);
    }),
  () =>
    step('signing out from the menu warns, and staying keeps everything', async (d) => {
      await stopped(d, alice);
      await logOut(d);
      await d.page
        .getByText('You have 1 unsent item. Signing out deletes it from this device.')
        .waitFor();
      await shot(d, '11-sign-out');
      await d.page.getByRole('button', { name: 'Stay signed in' }).click();
      await pause(1000);
      expect((await queued(d)).length === 1, 'it was deleted');
      expect(
        await d.page.evaluate(() => !!localStorage.getItem('nostrcooking_loggedInPublicKey')),
        'signed out'
      );
      await d.page.keyboard.press('Escape');
      await d.page.reload();
      await rows(d).waitFor();
      await logOut(d);
      await d.page.getByRole('button', { name: 'Sign out', exact: true }).click();
      await empty(d);
      await until(
        () => d.page.evaluate(() => !localStorage.getItem('nostrcooking_loggedInPublicKey')),
        'signing out'
      );
    }),
  () =>
    step('disconnecting in Settings warns, and not when nothing is unsent', async (d) => {
      await stopped(d, alice, '/settings#security');
      await disconnect(d.page);
      await d.page.getByText('You have 1 unsent item.').waitFor();
      await d.page.getByRole('button', { name: 'Stay signed in' }).click();
      expect(new URL(d.page.url()).pathname === '/settings', 'signed out');
      await disconnect(d.page);
      await d.page.getByRole('button', { name: 'Sign out', exact: true }).click();
      await d.page.waitForURL((url) => url.pathname === '/login');
      await empty(d);
      await openAs(d, bob, '/settings#security');
      await disconnect(d.page);
      await d.page.waitForURL((url) => url.pathname === '/login');
    }),
  () =>
    step('disconnecting a remote signer warns', async (d) => {
      await stopped(d, alice);
      await openWithBunker(d, alice, '/feed');
      const button = d.page.getByRole('button', { name: 'Disconnect Bunker' });
      // Settings only offers it if the signer was back before the page opened, so
      // go there from inside the app, and again if that was too soon.
      await until(async () => {
        for (const path of ['/about', '/settings#security']) {
          // Clicked while the page is still starting, WebKit can drop the link.
          await until(async () => {
            if (new URL(d.page.url()).pathname === path.split('#')[0]) return true;
            await d.page
              .evaluate((href) => {
                const link = document.createElement('a');
                link.href = href;
                document.body.append(link);
                link.click();
                link.remove();
              }, path)
              .catch(() => {});
            await pause(1000);
          }, `${path} opening`);
        }
        return button.waitFor({ timeout: 2000 }).then(
          () => true,
          () => false
        );
      }, 'the signer coming back');

      await button.click();
      await d.page.getByRole('button', { name: 'Disconnect', exact: true }).last().click();
      await d.page.getByText('You have 1 unsent item.').waitFor();
      await d.page.getByRole('button', { name: 'Stay signed in' }).click();
      expect((await queued(d)).length === 1, 'it was deleted');
    }),
  () =>
    step('the account changes: deleted, said, and never shown to the next one', async (d) => {
      await stopped(d, alice);
      await openAs(d, bob, '/my-kitchen/scheduled');
      await toast(
        d,
        'The account changed, so 1 unsent item from the other account was deleted from this device.'
      );
      await shot(d, '12-account-changed');
      await empty(d);
      expect((await rows(d).count()) === 0, "Bob sees Alice's");
    }),
  () =>
    step('two tabs: removing in one removes the row in the other', async (d) => {
      await stopped(d, alice);
      await rows(d).waitFor();
      const other = await d.context.newPage();
      await goTo(other, `${BASE}/my-kitchen/scheduled`);
      const row = other.locator('article[data-unsent]');
      await row.waitFor();
      d.page.on('dialog', (dialog) => dialog.accept());
      await rows(d).getByRole('button', { name: 'Remove' }).click();
      await row.waitFor({ state: 'detached' });
    })
];

async function postUnsentSilently(d) {
  await openComposer(d.page);
  await composer(d.page).click();
  await d.page.keyboard.type('soup');
  await pressPost(d.page);
  await until(async () => !!(await queued(d))[0]?.lastAttempt, 'the first try failing');
}

async function disconnect(page) {
  const buttons = page.getByRole('button', { name: 'Disconnect', exact: true });
  await until(async () => {
    if ((await buttons.count()) < 2) await buttons.first().click({ timeout: 5000 });
    return (await buttons.count()) > 1;
  }, 'being asked to confirm');
  await buttons.last().click();
}

// A few at a time, so a busy machine doesn't slow them into failing.
const left = [...steps];
await Promise.all(
  Array.from({ length: 4 }, async () => {
    while (left.length) await left.shift()();
  })
);

await browser.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
