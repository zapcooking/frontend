// Browser check: a post's reaction counts, and "you reacted", when the page shows saved numbers
// or the account changes on it.
//   - reacting to a post that shows its saved counts doesn't count everyone else twice later on
//   - locking and unlocking keeps the counts, and "you reacted" comes back (Chromium only)
//   - signing in as someone else there shows their own reactions, and new ones keep coming in
//     (Chromium only)
//
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs QA_URL=https://<preview>.pages.dev \
//     node scripts/qa/counts-account/demo.mjs
//   # Safari's engine: BROWSER=webkit   Screenshots: SHOTS=<folder>
//
// Accounts made for the run. Relays, every API and the passkey device are pretend, so nothing is
// published. The last two show the build as zap.cooking, because passkeys only work there.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { finalizeEvent, generateSecretKey, getPublicKey, matchFilter, nip19 } from 'nostr-tools';
import { goTo } from '../lib/goTo.mjs';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = (process.env.QA_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
const SITE = 'https://zap.cooking';
const { SHOTS, BROWSER: engine = 'chromium' } = process.env;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const browser = await playwright[engine].launch({
  executablePath: process.env.CHROME_PATH || undefined
});
const seconds = () => Math.floor(Date.now() / 1000);
const ensure = (ok, what) => {
  if (!ok) throw new Error(what);
};
async function until(read, wanted, what) {
  let got;
  for (const end = Date.now() + 20000; Date.now() < end;) {
    got = await read();
    if (JSON.stringify(got) === JSON.stringify(wanted)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(wanted)}`);
}
function account() {
  const secret = generateSecretKey();
  return { secret, pubkey: getPublicKey(secret) };
}
const make = (who, kind, content, tags = [], ago = 1000) =>
  finalizeEvent({ kind, created_at: seconds() - ago, content, tags }, who.secret);

/** A post with three reactions: 🔥 from two people and 🍜 from Ben. */
async function setUp({ passkeys = false } = {}) {
  const [cook, ben, one, two, late] = Array.from({ length: 5 }, account);
  const post = make(cook, 1, 'Tomato soup with basil', [], 5000);
  const react = (who, emoji) =>
    make(who, 7, emoji, [
      ['e', post.id],
      ['p', cook.pubkey]
    ]);
  const events = [
    post,
    make(cook, 0, '{"name":"Cook"}'),
    ...[react(one, '🔥'), react(two, '🔥'), react(ben, '🍜')]
  ];
  const t = { ben, post, sent: [], asked: 0, errors: [] };
  const context = (t.context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 1000, height: 900 }
  }));
  context.setDefaultTimeout(20000);
  const subs = new Set();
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
      if (type === 'REQ') {
        // Only the counts ask for reactions and zaps of this post at once.
        if (
          filters.some(
            (f) => f.kinds?.includes(7) && f.kinds.includes(9735) && f['#e']?.includes(post.id)
          )
        )
          t.asked++;
        subs.add({ send, id: body, filters });
        for (const e of events)
          if (filters.some((f) => matchFilter(f, e))) send(['EVENT', body, e]);
        send(['EOSE', body]);
      }
      if (type !== 'EVENT') return;
      send(['OK', body.id, true, '']);
      if (t.sent.some((e) => e.id === body.id)) return;
      t.sent.push(body);
      t.deliver(body);
    });
  });
  /** To everything that's listening for it now, and to whoever asks later. */
  t.deliver = (event) => {
    events.push(event);
    for (const { send, id, filters } of subs)
      if (filters.some((f) => matchFilter(f, event))) send(['EVENT', id, event]);
  };
  t.lateReaction = () => t.deliver(react(late, '🔥'));
  if (passkeys) {
    await context.grantPermissions(['notifications'], { origin: SITE });
    await context.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== SITE) return route.abort();
      try {
        const from = BASE + url.pathname + url.search;
        await route.fulfill({ response: await route.fetch({ url: from, maxRedirects: 0 }) });
      } catch {
        await route.abort().catch(() => {}); // the page closed
      }
    });
  }
  await context.route('**/api/**', (route) => route.fulfill({ status: 503, json: {} }));
  // Lets a step make saved numbers look older than they are.
  await context.addInitScript(() => {
    const now = Date.now.bind(Date);
    window.__later = Number(sessionStorage.getItem('qa-later'));
    Date.now = () => now() + window.__later;
  });
  const page = (t.page = await context.newPage());
  page.on('pageerror', (e) => t.errors.push(e.message));
  t.open = (path) => goTo(page, (passkeys ? SITE : BASE) + path);
  t.openPost = () => t.open(`/${nip19.noteEncode(post.id)}`);
  /** The post again, with the saved numbers old enough to be counted again straight away. */
  t.openLater = async () => {
    await page.evaluate(() => sessionStorage.setItem('qa-later', '60000'));
    const { asked } = t;
    await t.openPost();
    await until(() => t.asked > asked, true, 'counted again');
    await page.waitForTimeout(1000);
  };
  t.pill = (emoji) => page.locator('.focused-note .reaction-pill').filter({ hasText: emoji });
  /** The post's reactions must become this: [emoji, count, whether it says you reacted]. */
  t.shows = (wanted, when) =>
    until(
      () =>
        page
          .locator('.focused-note .reaction-pill')
          .evaluateAll((pills) =>
            pills
              .map((pill) => [
                pill.querySelector('.reaction-emoji').textContent,
                Number(pill.querySelector('.reaction-count').textContent),
                pill.title.startsWith('You reacted')
              ])
              .sort((a, b) => b[1] - a[1])
          ),
      wanted,
      when
    );
  /** What this browser keeps for the post: whose it is, and how many reactions. */
  t.saved = (who, count, when) =>
    until(
      () =>
        page.evaluate((id) => {
          const copy = JSON.parse(localStorage.getItem(`engagement_${id}`) ?? '{}');
          return [copy.account, copy.reactions?.count];
        }, post.id),
      [who, count],
      `saved ${when}`
    );
  t.myReaction = () => until(() => t.sent.filter((e) => e.kind === 7).length, 1, 'reactions sent');
  return t;
}

/** Signs up as Alice with a passkey, so that every page load starts with her account locked. */
async function signUpLocked(t) {
  const { page } = t;
  const cdp = await t.context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      ...{ protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal' },
      ...{ hasResidentKey: true, hasUserVerification: true, isUserVerified: true },
      ...{ hasPrf: true, automaticPresenceSimulation: true }
    }
  });
  await t.open('/login?join=1');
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
  const chip = page.getByRole('button', { name: /^Continue( |$)/ }).first();
  t.locked = () => chip.waitFor();
  t.cancelUnlock = async () => {
    await page.evaluate(() => {
      const { credentials } = navigator;
      const get = credentials.get.bind(credentials);
      credentials.get = async () => {
        credentials.get = get;
        throw new DOMException('cancelled', 'NotAllowedError');
      };
    });
    await chip.click();
    await page.getByText("Passkey sign-in didn't finish").waitFor();
  };
  t.unlock = async () => {
    await chip.click();
    await chip.waitFor({ state: 'detached' });
  };
  // The first unlock leaves the passkey as the only way to open the key.
  await t.openPost();
  await t.unlock();
  await page.waitForFunction(() => !localStorage.getItem('nostrcooking_privateKey'));
  return page.evaluate(() => localStorage.getItem('nostrcooking_loggedInPublicKey'));
}

const steps = [];
const step = (name, options, run) => steps.push({ name, options, run });

step('reacting to a post that shows its saved counts', {}, async (t, shot) => {
  const { page } = t;
  const anna = account();
  await page.addInitScript(
    ([pubkey, key]) => {
      localStorage.setItem('nostrcooking_loggedInPublicKey', pubkey);
      localStorage.setItem('nostrcooking_privateKey', key);
    },
    [anna.pubkey, Buffer.from(anna.secret).toString('hex')]
  );
  const before = [
    ['🔥', 2, false],
    ['🍜', 1, false]
  ];
  const after = [
    ['🔥', 3, true],
    ['🍜', 1, false]
  ];
  await t.openPost();
  await t.shows(before, 'first visit');
  await t.saved(anna.pubkey, 3, 'on the first visit');
  let { asked } = t;
  await t.openPost();
  await t.shows(before, 'second visit');
  await t.pill('🔥').click();
  await t.shows(after, 'after reacting');
  await t.myReaction();
  await page.waitForTimeout(1000);
  ensure(t.asked === asked, 'the second visit asked relays: these were not saved counts');
  await shot('reacted on saved counts');
  // To another page and back, with the saved numbers now old enough to be counted again.
  await page.evaluate(() => (window.__later = 60_000));
  ({ asked } = t);
  await page.locator('.focused-note a.username-link').first().click();
  await page.waitForURL('**/user/**');
  await page.goBack();
  await until(() => t.asked > asked, true, 'counted again');
  await t.saved(anna.pubkey, 4, 'after counting again');
  await page.waitForTimeout(1000);
  await t.shows(after, 'counted again');
  await shot('counted again');
});

if (engine === 'chromium') {
  step('locking and unlocking', { passkeys: true }, async (t, shot) => {
    await signUpLocked(t);
    await t.pill('🔥').click();
    await t.shows(
      [
        ['🔥', 3, true],
        ['🍜', 1, false]
      ],
      'after reacting'
    );
    await t.myReaction();
    // A locked account still counts as the one signed in, until an unlock is cancelled.
    await t.openLater();
    await t.locked();
    await t.cancelUnlock();
    await t.shows(
      [
        ['🔥', 3, false],
        ['🍜', 1, false]
      ],
      'locked'
    );
    await shot('locked');
    await t.unlock();
    await t.shows(
      [
        ['🔥', 3, true],
        ['🍜', 1, false]
      ],
      'unlocked'
    );
    await shot('unlocked');
  });

  step('signing in as someone else on the open page', { passkeys: true }, async (t, shot) => {
    const { page } = t;
    await signUpLocked(t);
    await t.pill('🔥').click();
    await t.myReaction();
    await t.openLater();
    await t.locked();
    await page.locator('.focused-note').getByTitle('Add reaction').click();
    // By class: the post's own menu is called "More options" too.
    await page.locator('.signin-more-toggle').click();
    await page.getByRole('button', { name: 'Sign in by importing a private key' }).click();
    await page.locator('[data-nsec-field]').fill(nip19.nsecEncode(t.ben.secret));
    await page.getByRole('button', { name: 'Login', exact: true }).click();
    // Alice's locked key is still kept here: it asks before letting it go.
    await page.getByRole('button', { name: 'Replace saved login' }).click();
    await t.shows(
      [
        ['🔥', 3, false],
        ['🍜', 1, true]
      ],
      'as Ben'
    );
    await shot('as Ben');
    t.lateReaction();
    await t.shows(
      [
        ['🔥', 4, false],
        ['🍜', 1, true]
      ],
      'a reaction that comes in later'
    );
    await t.saved(t.ben.pubkey, 5, 'for Ben');
  });
}

let failed = 0;
const waiting = steps.filter(({ name }) => name.includes(process.env.ONLY || ''));
async function worker() {
  for (let next; (next = waiting.shift());) {
    const { name, options, run } = next;
    let t;
    const shot = (label) =>
      SHOTS &&
      t.page.screenshot({
        path: join(SHOTS, `${`${engine} ${label}`.replace(/\W+/g, '-')}.png`)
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
