// Browser acceptance run: Keepers (Make again, Find a dinner, My Kitchen → Keepers).
//
//   pnpm build && PUBLIC_KEEPERS_ENABLED=true PUBLIC_SOUS_CHEF_COOK_ENABLED=true \
//     PUBLIC_KITCHEN_PROFILE_ENABLED=true pnpm preview --port 4173 --host 127.0.0.1
//   KEEPERS_PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/keepers/demo.mjs /tmp/keepers-shots
//   # flag off: serve without PUBLIC_KEEPERS_ENABLED (or 'false' / 'TRUE') and run with KEEPERS_FLAG=off
//   # another host: KEEPERS_QA_URL=https://… (relays and account APIs are still answered here)
//
// Synthetic keys and recipes; relays are answered by an in-page fixture. Step names carry the
// acceptance-test number from the Keepers spec.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.KEEPERS_PLAYWRIGHT_MODULE || 'playwright');

const require = createRequire(process.cwd() + '/package.json');
const { generateSecretKey, getPublicKey, finalizeEvent } = require('nostr-tools/pure');
const nip44 = require('nostr-tools/nip44');
const { getISOWeek, getISOWeekYear } = require('date-fns');
const hex = (b) => Buffer.from(b).toString('hex');
const sha = (s) => createHash('sha256').update(s).digest('hex');

const OUT = process.argv[2] ?? '.';
mkdirSync(OUT, { recursive: true });
const BASE = process.env.KEEPERS_QA_URL || 'http://127.0.0.1:4173';
const FLAG_OFF = process.env.KEEPERS_FLAG === 'off';
const R = 'What can I make for two in 25 minutes tonight?';

const one = generateSecretKey();
const two = generateSecretKey();
const onePk = getPublicKey(one);
const twoPk = getPublicKey(two);
const author = generateSecretKey();
const authorPk = getPublicKey(author);
const now = Math.floor(Date.now() / 1000);

function content({ prep, cook, note = '' }) {
  return [
    '## Details',
    ...(prep ? [`- ⏲️ Prep time: ${prep}`] : []),
    ...(cook ? [`- 🍳 Cook time: ${cook}`] : []),
    '- 🍽️ Servings: 4',
    '',
    '## Ingredients',
    '- 2 lb chicken thighs, cubed',
    '- 1 cup jasmine rice',
    '- 2 tbsp soy sauce',
    '',
    '## Directions',
    '1. Simmer the rice in a saucepan.',
    `2. Brown the chicken in a skillet${note}.`,
    '3. Stir in the soy sauce and serve.',
    ''
  ].join('\n');
}
let clock = now - 9000;
function recipe(d, title, opts) {
  return finalizeEvent(
    {
      kind: 30023,
      created_at: clock++,
      tags: [
        ['d', d],
        ['title', title],
        ['t', 'zapcooking'],
        ['t', 'zapcooking-dinner']
      ],
      content: content(opts)
    },
    author
  );
}
const addr = (d) => `30023:${authorPk}:${d}`;
const A = recipe('soy-chicken-rice', 'A Soy Chicken Rice', { prep: '5 min', cook: '15 min' });
const B = recipe('soy-chicken-bowls', 'B Soy Chicken Bowls', { prep: '10 min', cook: '15 min' });
const C = recipe('slow-soy-chicken', 'C Slow Soy Chicken', { prep: '15 min', cook: '30 min' });
const PREP_ONLY = recipe('prep-only', 'D Prep Only Chicken', { prep: '5 min' });
const NO_TIME = recipe('no-time', 'E Untimed Chicken', {});

const today = new Date();
const week = `${getISOWeekYear(today)}-W${String(getISOWeek(today)).padStart(2, '0')}`;
const planEvent = finalizeEvent(
  {
    kind: 30078,
    created_at: now - 600,
    tags: [['d', `mealplan-${week}`]],
    content: nip44.encrypt(
      JSON.stringify({
        schemaVersion: 1,
        week,
        days: {
          wed: {
            slots: {
              dinner: { type: 'recipe', a: addr('soy-chicken-rice'), title: 'A Soy Chicken Rice' }
            },
            notes:
              'Keto adaptation for A Soy Chicken Rice: swap the rice for cauliflower rice. Carbs not estimated for this version.'
          }
        },
        createdAt: now - 600,
        updatedAt: now - 600
      }),
      nip44.getConversationKey(one, onePk)
    )
  },
  one
);

const START = [A, B, C, PREP_ONLY, NO_TIME, planEvent];
let events = [...START];
let lateRelay = null; // 'pick', then the one relay that has recipe A, and sends it late
let silent = false; // relays accept the request but never answer it

function matches(ev, f) {
  if (f.kinds && !f.kinds.includes(ev.kind)) return false;
  if (f.authors && !f.authors.includes(ev.pubkey)) return false;
  if (f.ids && !f.ids.includes(ev.id)) return false;
  for (const [k, v] of Object.entries(f)) {
    if (k.startsWith('#') && !ev.tags.some((t) => t[0] === k.slice(1) && v.includes(t[1])))
      return false;
  }
  return true;
}

const published = [];
const apiCalls = [];
const pageErrors = [];
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROME_PATH || undefined
});
const ctx = await browser.newContext({
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true
});
await ctx.routeWebSocket(/^wss?:\/\//, (ws) => {
  const url = ws.url();
  ws.onMessage((raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (msg[0] === 'REQ') {
      const [, sub, ...filters] = msg;
      if (silent && filters.some((f) => f.kinds?.includes(30023))) return;
      const byAddress = filters.some(
        (f) => f.kinds?.includes(30023) && f['#d']?.includes('soy-chicken-rice')
      );
      if (lateRelay && byAddress) {
        if (lateRelay === 'pick') lateRelay = url;
        if (lateRelay === url) {
          setTimeout(() => {
            ws.send(JSON.stringify(['EVENT', sub, A]));
            ws.send(JSON.stringify(['EOSE', sub]));
          }, 1500);
        } else ws.send(JSON.stringify(['EOSE', sub]));
        return;
      }
      for (const ev of events) {
        if (filters.some((f) => matches(ev, f))) ws.send(JSON.stringify(['EVENT', sub, ev]));
      }
      ws.send(JSON.stringify(['EOSE', sub]));
    } else if (msg[0] === 'EVENT') {
      published.push(msg[1]);
      ws.send(JSON.stringify(['OK', msg[1].id, true, '']));
    }
  });
});
const member = {
  active: true,
  tier: 'cook_plus',
  state: 'active',
  expiresAt: '2027-12-31T00:00:00Z'
};
ctx.on('request', (req) => {
  const path = new URL(req.url()).pathname;
  if (path.startsWith('/api/')) apiCalls.push(path);
});
await ctx.route('**/api/**', (route) =>
  route.request().url().includes('/api/membership')
    ? route.fulfill({ json: { [onePk]: member, [twoPk]: member } })
    : route.fulfill({ status: 503, json: { ok: false, error: 'blocked in QA' } })
);

const PROFILE = JSON.stringify({ v: 1, profile: { householdServings: 4 } });
const nourish = (hash) => ({
  scores: { overall: { score: 7, label: 'Good', reason: '' }, summary: '' },
  macros: {
    perServing: { kcal: 520, protein_g: 42, carbs_g: 48, fat_g: 14 },
    servingsUsed: 4,
    servingsParsed: true,
    confidence: 'estimate',
    method: 'llm-per100g-v1'
  },
  contentHash: hash,
  timestamp: Date.now(),
  cacheVersion: '2.0',
  promptVersion: '4',
  createdAt: now
});
await ctx.addInitScript(
  ({ pk, sk, profile, nourishKey, entry }) => {
    if (localStorage.getItem('__seeded')) return;
    localStorage.setItem('__seeded', '1');
    localStorage.setItem('nostrcooking_loggedInPublicKey', pk);
    localStorage.setItem('nostrcooking_privateKey', sk);
    localStorage.setItem(`zc.kitchenProfile.v1:${pk}`, profile);
    localStorage.setItem(nourishKey, JSON.stringify(entry));
  },
  {
    pk: onePk,
    sk: hex(one),
    profile: PROFILE,
    nourishKey: `nourish_v2_${authorPk}:soy-chicken-rice:4`,
    entry: nourish(sha(A.content))
  }
);

let page = await ctx.newPage();
page.on('pageerror', (e) => pageErrors.push(e.message));
const log = [];
let failed = 0;
async function step(name, fn) {
  try {
    await fn();
    log.push('OK   ' + name);
  } catch (e) {
    failed++;
    log.push('FAIL ' + name + ': ' + e.message.split('\n').slice(0, 3).join(' '));
    await page.screenshot({ path: `${OUT}/fail-${failed}.png`, fullPage: true }).catch(() => {});
  }
}
const check = (ok, msg) => {
  if (!ok) throw new Error(msg);
};
const id = (t, p = page) => p.getByTestId(t);
async function text(locator) {
  return (await locator.first().innerText({ timeout: 15000 })).replace(/\s+/g, ' ').trim();
}
async function expectText(t, re, p = page) {
  const got = await text(id(t, p));
  check(re.test(got), `${t}: "${got}" !~ ${re}`);
}
const shot = (n) => page.screenshot({ path: `${OUT}/${n}.png`, fullPage: true });
const stored = (pk = onePk, p = page) =>
  p.evaluate((k) => localStorage.getItem(k), `zc.keepers.v1:${pk}`);
const profile = () =>
  page.evaluate((k) => localStorage.getItem(k), `zc.kitchenProfile.v1:${onePk}`);

async function ask(request, { typed = false } = {}) {
  await page.goto(`${BASE}/cheffy`);
  const box = page.locator('#cheffy-input');
  await box.waitFor({ timeout: 20000 });
  await page.waitForTimeout(400); // let the session restore settle: it clears the composer
  await box.fill(request);
  const before = { api: apiCalls.length, pub: published.length };
  await page
    .getByRole('button', { name: typed ? 'Ask Cheffy' : 'Find a dinner', exact: true })
    .click();
  const results = id('keeper-results');
  await results.waitFor({ timeout: 5000 });
  await page.waitForFunction(
    () =>
      !/Checking your Keepers|Looking through community/.test(
        document.querySelector('[data-testid=keeper-results]')?.textContent ??
          'Checking your Keepers'
      ),
    null,
    { timeout: 40000 }
  );
  return {
    keepers: await text(id('keeper-matches')),
    others: await text(id('keeper-others')),
    all: await text(results),
    api: apiCalls.slice(before.api),
    pub: published.length - before.pub
  };
}
async function openCook(d, p = page) {
  await p.goto(`${BASE}/souschef/cook?recipe=${encodeURIComponent(addr(d))}`);
  await id('cook-title', p).waitFor({ timeout: 20000 });
}
async function toLastStep(p = page) {
  await id('cook-tab-cook', p).click();
  while (await id('cook-next', p).count()) await id('cook-next', p).click();
}
async function makeAgain(d) {
  await openCook(d);
  await toLastStep();
  await id('keeper-make-again').click();
  await id('keeper-undo').waitFor();
}
/** The app's own Log out, from the side panel, without leaving the page first. */
async function signOutInPage() {
  await page.getByRole('button', { name: 'Open user menu' }).click();
  // Log out reloads the page itself: wait for that, or the next navigation collides with it.
  const reloaded = page.waitForEvent('load', { timeout: 30000 });
  await page.getByRole('button', { name: 'Log out' }).click();
  await id('keeper-card').waitFor({ state: 'detached', timeout: 15000 });
  await reloaded;
  await page.waitForFunction(() => !localStorage.getItem('nostrcooking_privateKey'));
}
async function removeInKitchen() {
  await page.goto(`${BASE}/my-kitchen/keepers`);
  await page
    .getByRole('button', { name: /^Remove (?!all)/ })
    .first()
    .click({ timeout: 20000 });
  await id('keepers-empty').waitFor();
}
const isBefore = (r) =>
  check(
    /haven’t saved any Keepers yet/.test(r.keepers) &&
      !/You marked this/.test(r.all) &&
      /A Soy Chicken Rice/.test(r.others) &&
      /B Soy Chicken Bowls/.test(r.others) &&
      !/C Slow|D Prep|E Untimed/.test(r.all),
    r.all
  );

if (FLAG_OFF) {
  await step('14 flag off: Cook ends with Done and the original Nourish lines', async () => {
    await openCook('soy-chicken-rice');
    await expectText('cook-nutrition', /Per serving of the original: 520 kcal .*\(estimate\)/);
    check(!(await id('cook-meal-total').count()), 'meal total shown');
    await toLastStep();
    await id('cook-done').waitFor();
    check(!(await id('keeper-card').count()), 'keeper card shown');
    await expectText(
      'cook-local-note',
      /^Changes here stay in this tab\. Your recipe, meal plan, grocery list and preferences aren’t changed\.$/
    );
  });
  await step('14 flag off: Cheffy has no button, and the typed question goes to chat', async () => {
    await page.goto(`${BASE}/cheffy`);
    await page.locator('#cheffy-input').waitFor({ timeout: 20000 });
    await page.waitForTimeout(400);
    check(!(await page.getByRole('button', { name: 'Find a dinner' }).count()), 'button shown');
    await page.locator('#cheffy-input').fill('What’s a quick dinner we liked?');
    const before = apiCalls.length;
    const sent = page.waitForRequest(/\/api\/zappy/, { timeout: 15000 });
    await page.getByRole('button', { name: 'Ask Cheffy', exact: true }).click();
    await sent;
    check(apiCalls.length > before && !(await id('keeper-results').count()), 'answered on device');
  });
  await step('14 flag off: My Kitchen has no Keepers tab', async () => {
    await page.goto(`${BASE}/my-kitchen/preferences`);
    await id('what-cheffy-remembers').waitFor({ timeout: 20000 });
    check(!(await page.locator('a[href="/my-kitchen/keepers"]').count()), 'tab shown');
    check(!(await id('forget-includes-keepers').count()), 'forget note shown');
    check((await stored()) === null, 'storage written');
  });
} else {
  await step('1 before saving: A and B only under Other recipes', async () => {
    isBefore(await ask(R));
    await expectText('keeper-limits', /Dinner · 25 minutes or less · 2 servings/);
    await expectText(
      'keeper-unchecked',
      /^I checked time and meal only, not ingredients, allergies or diet\.$/
    );
    await shot('01-before');
  });

  await step('4 Skip, closing the tab and leaving mid-cook save nothing', async () => {
    await openCook('soy-chicken-rice');
    await toLastStep();
    await expectText(
      'keeper-card',
      /Would you make this again\?.*Make again saves a private link to the original recipe on this device, without any changes you made\. It isn’t posted\./
    );
    await shot('02-end-card');
    await id('keeper-skip').click();
    await page.waitForURL(/\/recipe\//);
    check((await stored()) === null, 'Skip saved');
    const other = await ctx.newPage();
    await openCook('soy-chicken-rice', other);
    await toLastStep(other);
    await id('keeper-card', other).waitFor();
    await other.close();
    await openCook('soy-chicken-rice');
    await id('cook-start').click();
    await page.goto(`${BASE}/cheffy`);
    check((await stored()) === null, 'leaving saved');
  });

  await step('5, 13 Make again saves one minimal entry, with no API call or event', async () => {
    await openCook('soy-chicken-rice');
    await toLastStep();
    await page.waitForTimeout(1500);
    const before = { api: apiCalls.length, pub: published.length };
    const tab2 = await ctx.newPage();
    await openCook('soy-chicken-rice', tab2);
    await toLastStep(tab2);
    await id('keeper-make-again', tab2).waitFor();
    const apiBefore = apiCalls.length;
    await id('keeper-make-again').dblclick();
    await expectText('keeper-status', /^Saved as a Keeper on this device\.$/);
    await shot('03-saved');
    await expectText('keeper-status', /^Already a Keeper on this device\.$/, tab2);
    await tab2.close();
    const raw = JSON.parse(await stored());
    check(raw.v === 1 && raw.items.length === 1, JSON.stringify(raw));
    check(Object.keys(raw.items[0]).join() === 'a,hash,on', JSON.stringify(raw));
    check(
      raw.items[0].a === addr('soy-chicken-rice') && raw.items[0].hash === sha(A.content),
      'entry'
    );
    check(apiCalls.length === apiBefore, 'API: ' + apiCalls.slice(apiBefore));
    check(published.length === before.pub, 'published');
    await openCook('soy-chicken-rice');
    await toLastStep();
    await expectText('keeper-status', /^Already a Keeper on this device\.$/);
  });

  await step('2, 13 the same request now leads with A, and B stays separate', async () => {
    const r = await ask(R);
    check(
      /^A Keeper that fits A Soy Chicken Rice You marked this as a Keeper\. It takes 20 minutes\./.test(
        r.keepers
      ),
      r.keepers
    );
    check(/B Soy Chicken Bowls/.test(r.others) && !/A Soy Chicken Rice/.test(r.others), r.others);
    check(!/Keeper/.test(r.others), r.others);
    check(r.api.length === 0 && r.pub === 0, `api ${r.api} pub ${r.pub}`);
    await shot('04-after');
  });

  await step(
    '9 opening A shows 2 servings with scaled amounts; the household stays 4',
    async () => {
      await page.getByRole('button', { name: 'Cook A Soy Chicken Rice with Sous Chef' }).click();
      await page.waitForURL(/\/souschef\/cook/);
      await expectText('cook-servings-label', /^2 servings · selected for this session$/);
      await expectText('cook-ingredients', /1 lb chicken thighs/);
      check((await profile()) === PROFILE, 'profile: ' + (await profile()));
    }
  );
  await step('10 Nourish: per serving and this meal', async () => {
    await expectText(
      'cook-per-serving',
      /^Per serving \(estimate\): 520 kcal · 42 g protein · 48 g carbs · 14 g fat$/
    );
    await expectText(
      'cook-meal-total',
      /^This meal, 2 servings \(estimate\): 1040 kcal · 84 g protein · 96 g carbs · 28 g fat$/
    );
    await shot('05-cook-for-two');
  });

  await step('3, 13 the typed question finds A without the button', async () => {
    const r = await ask('What’s a quick dinner we liked?', { typed: true });
    check(
      /A Soy Chicken Rice You marked this as a Keeper\. It takes 20 minutes\./.test(r.keepers),
      r.keepers
    );
    check(/30 minutes or less/.test(r.all), r.all);
    check(r.api.length === 0 && r.pub === 0, `api ${r.api} pub ${r.pub}`);
    await shot('06-typed');
    for (const [saved, want] of [
      [60, /· 30 minutes or less/],
      [20, /· 20 minutes or less \(your weeknight limit\)/]
    ]) {
      await page.evaluate(
        ([k, v]) => localStorage.setItem(k, v),
        [
          `zc.kitchenProfile.v1:${onePk}`,
          JSON.stringify({ v: 1, profile: { householdServings: 4, weeknightMaxMinutes: saved } })
        ]
      );
      const q = await ask('What’s a quick dinner we liked?', { typed: true });
      check(
        want.test(q.all) && /A Soy Chicken Rice You marked/.test(q.keepers),
        `saved ${saved}: ${q.all}`
      );
    }
    await page.evaluate(
      ([k, v]) => localStorage.setItem(k, v),
      [`zc.kitchenProfile.v1:${onePk}`, PROFILE]
    );
  });

  await step('7 a 15-minute limit: none fit, and A stays saved', async () => {
    const r = await ask('What can I make for two in 15 minutes tonight?');
    check(/^None of your Keepers fit this request\.$/.test(r.keepers), r.keepers);
    check(JSON.parse(await stored()).items.length === 1, 'removed');
    await shot('07-stricter');
  });

  await step('10 a swapped meal: original label, no total', async () => {
    await page.goto(`${BASE}/my-kitchen/planner`);
    await page
      .getByRole('button', { name: 'Wednesday Dinner', exact: true })
      .click({ timeout: 20000 });
    await id('cook-planned-with-souschef').click();
    await id('cook-adaptation').waitFor({ timeout: 20000 });
    await expectText(
      'cook-nutrition',
      /Original recipe, per serving \(estimate\): 520 kcal.*not your adapted dish/
    );
    check(!(await id('cook-meal-total').count()), 'total shown');
    await shot('08-swapped');
  });

  await step('11 another account sees nothing; switching back restores it', async () => {
    const before = await stored();
    const signIn = (pk, sk) =>
      page.evaluate(
        ([p, s]) => {
          localStorage.setItem('nostrcooking_loggedInPublicKey', p);
          localStorage.setItem('nostrcooking_privateKey', s);
        },
        [pk, sk]
      );
    await signIn(twoPk, hex(two));
    isBefore(await ask(R));
    await page.goto(`${BASE}/my-kitchen/keepers`);
    await id('keepers-empty').waitFor({ timeout: 20000 });
    await shot('09-account-two');
    check((await stored(twoPk)) === null && (await stored()) === before, 'storage crossed');
    await signIn(onePk, hex(one));
    check(/A Soy Chicken Rice You marked/.test((await ask(R)).keepers), 'not restored');
  });

  await step('12 edited, missing and silent relays; nothing is deleted', async () => {
    const before = await stored();
    const edited = recipe('soy-chicken-rice', 'A Soy Chicken Rice', {
      prep: '5 min',
      cook: '17 min',
      note: ' over high heat'
    });
    events = [edited, ...START.slice(1)];
    let r = await ask(R);
    check(
      /It takes 22 minutes\. Changed since you saved it\. Check it before you cook\./.test(
        r.keepers
      ),
      r.keepers
    );
    await shot('10-changed');
    await openCook('soy-chicken-rice');
    await expectText(
      'cook-nourish-outdated',
      /^This recipe changed after Nourish estimated it, so there’s no current estimate\.$/
    );
    check(!/kcal|\/10/.test(await text(id('cook-nutrition'))), 'outdated figures shown');
    await shot('11-outdated-nourish');
    events = START.slice(1);
    r = await ask(R);
    check(!/You marked/.test(r.all) && /Couldn’t load your Keepers/.test(r.keepers), r.keepers);
    await page.goto(`${BASE}/my-kitchen/keepers`);
    await page.getByText('Couldn’t load this recipe right now').waitFor({ timeout: 20000 });
    await expectText('keeper-row', /^soy-chicken-rice /);
    await shot('12-missing');
    events = [...START];
    silent = true;
    r = await ask(R);
    check(!/You marked/.test(r.all), r.all);
    silent = false;
    check((await stored()) === before, 'storage changed');
  });

  await step('12 a Keeper held only by a slower relay is still found', async () => {
    lateRelay = 'pick';
    const r = await ask(R).finally(() => (lateRelay = null));
    check(/A Soy Chicken Rice You marked this/.test(r.keepers), r.keepers);
  });

  await step('6 removing in My Kitchen returns to the first result', async () => {
    await page.goto(`${BASE}/my-kitchen/keepers`);
    await page.getByText('20 minutes').waitFor({ timeout: 20000 });
    await page
      .getByText('If the author edits or deletes a recipe, your Keeper changes too.')
      .waitFor();
    await shot('13-my-kitchen');
    await removeInKitchen();
    check((await stored()) === null, 'still stored');
    isBefore(await ask(R));
  });
  await step('6 Undo returns to the first result', async () => {
    await makeAgain('soy-chicken-rice');
    check(Boolean(await stored()), 'not saved');
    await page.waitForTimeout(700); // past the double-tap guard
    await id('keeper-undo').click();
    await id('keeper-make-again').waitFor();
    check((await stored()) === null, 'still stored');
    isBefore(await ask(R));
  });
  await step('8 untimed and prep-only Keepers are never offered for a timed request', async () => {
    await makeAgain('prep-only');
    await makeAgain('no-time');
    const r = await ask(R);
    check(
      /^None of your Keepers fit this request\. 2 Keepers left out because their total times aren’t clear\.$/.test(
        r.keepers
      ) && !/D Prep|E Untimed/.test(r.all),
      r.all
    );
    await shot('14-unclear-time');
    const any = await ask('Dinner on Saturday');
    check(
      /D Prep/.test(any.keepers) && /E Untimed/.test(any.keepers) && !/left out/.test(any.all),
      any.all
    );
  });
  await step(
    '6 Forget everything asks first; Cancel changes nothing; confirming removes Keepers',
    async () => {
      await page.goto(`${BASE}/my-kitchen/preferences`);
      await id('forget-includes-keepers').waitFor({ timeout: 20000 });
      const before = await page.evaluate(() =>
        JSON.stringify(
          Object.entries(localStorage)
            .filter(([k]) => /^zc\./.test(k))
            .sort()
        )
      );
      const forget = page.getByRole('button', { name: 'Forget everything', exact: true });
      await forget.click();
      await expectText(
        'forget-confirm',
        /^Forget everything, including your 2 Keepers\? This can’t be undone\. Yes, forget everything Cancel$/
      );
      await shot('15-forget-confirm');
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      const after = await page.evaluate(() =>
        JSON.stringify(
          Object.entries(localStorage)
            .filter(([k]) => /^zc\./.test(k))
            .sort()
        )
      );
      check(before === after, 'Cancel changed storage');
      await forget.click();
      await page.getByRole('button', { name: 'Yes, forget everything' }).click();
      check((await stored()) === null, 'still stored');
    }
  );

  await step(
    '11 signing out while the end card is open takes the card away; signed out shows Done',
    async () => {
      await openCook('soy-chicken-rice');
      await toLastStep();
      await id('keeper-make-again').waitFor();
      const url = page.url();
      await signOutInPage();
      check(!(await id('keeper-card').count()), 'card still shown');
      await page.goto(url);
      await toLastStep();
      await id('cook-done').waitFor({ timeout: 20000 });
      check(!(await id('keeper-card').count()), 'card shown signed out');
      check((await stored()) === null, 'saved');
      await page.evaluate(
        ([p, s]) => {
          localStorage.setItem('nostrcooking_loggedInPublicKey', p);
          localStorage.setItem('nostrcooking_privateKey', s);
        },
        [onePk, hex(one)]
      );
    }
  );

  await step('17 keyboard only, at phone width', async () => {
    await openCook('soy-chicken-rice');
    await toLastStep();
    await id('keeper-make-again').focus();
    const focused = () => page.evaluate(() => document.activeElement?.textContent?.trim());
    await page.keyboard.press('Enter');
    await id('keeper-undo').waitFor();
    check((await focused()) === 'Undo', 'focus after saving: ' + (await focused()));
    await page.keyboard.press('Tab');
    check((await focused()) === 'Done', 'next: ' + (await focused()));
    await page.keyboard.press('Shift+Tab');
    await page.waitForTimeout(700); // past the double-tap guard
    await page.keyboard.press('Enter');
    await id('keeper-make-again').waitFor();
    check((await focused()) === 'Make again', 'focus after Undo: ' + (await focused()));
    await page.keyboard.press('Tab');
    check((await focused()) === 'Skip', 'next: ' + (await focused()));
    for (const path of [
      '/souschef/cook?recipe=' + encodeURIComponent(addr('soy-chicken-rice')),
      '/my-kitchen/keepers',
      '/cheffy'
    ]) {
      await page.goto(BASE + path);
      await page.waitForTimeout(1500);
      const wide = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth
      );
      check(wide <= 1, `${path} scrolls sideways by ${wide}px`);
    }
  });

  await step('13, 16 nothing published, and bookmarks untouched, in the whole run', async () => {
    check(published.length === 0, 'kinds ' + published.map((e) => e.kind));
    check(!apiCalls.some((p) => /zappy|nourish|extract/.test(p)), 'AI calls: ' + apiCalls);
  });
}

await ctx.close();
await browser.close();
console.log(log.join('\n'));
if (pageErrors.length) console.log('page errors:', [...new Set(pageErrors)].join(' | '));
process.exit(failed ? 1 : 0);
