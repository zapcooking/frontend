// Browser walkthrough: automatic cooking memory in Cheffy (kitchen profile beta).
//
//   pnpm build && PUBLIC_KITCHEN_PROFILE_ENABLED=true pnpm preview --port 4173 --host 127.0.0.1
//   AUTO_MEMORY_PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs \
//     node scripts/qa/auto-memory/demo.mjs /tmp/auto-memory-shots
//
// Synthetic keys and recipes. Relays are answered by an in-page fixture
// (routeWebSocket), membership is mocked, and /api/zappy (chat and meal
// plan) is intercepted and answered locally: nothing reaches an AI provider.
// AUTO_MEMORY_VIEWPORT=phone runs the notice and settings checks at 390×844.
import { createRequire } from 'node:module';
const { chromium } = await import(process.env.AUTO_MEMORY_PLAYWRIGHT_MODULE || 'playwright');

const WT = process.cwd(); // run from the repo root
const require = createRequire(WT + '/package.json');
const { generateSecretKey, getPublicKey, finalizeEvent } = require('nostr-tools/pure');
const hex = (b) => Buffer.from(b).toString('hex');

const OUT = process.argv[2] ?? '.';
const BASE = process.env.AUTO_MEMORY_QA_URL || 'http://127.0.0.1:4173';
const PHONE = process.env.AUTO_MEMORY_VIEWPORT === 'phone';

const alice = generateSecretKey();
const alicePk = getPublicKey(alice);
const bob = generateSecretKey();
const bobPk = getPublicKey(bob);
const author = generateSecretKey();
const now = Math.floor(Date.now() / 1000);

function recipe(d, title, prep, cook) {
  return finalizeEvent(
    {
      kind: 30023,
      created_at: now - 3600,
      tags: [['d', d], ['title', title], ['t', 'zapcooking'], ['t', 'dinner'], ['prep_time', prep], ['cook_time', cook], ['servings', '4']],
      content: `## Details\n- ⏲️ Prep time: ${prep}\n- 🍳 Cook time: ${cook}\n- 🍽️ Servings: 4\n\n## Ingredients\n- 1 lb chicken\n- 1 onion\n\n## Directions\n1. Cook.\n2. Serve.\n`
    },
    author
  );
}
const recipes = [
  recipe('sheet-pan-chicken', 'Sheet Pan Chicken', '10 min', '20 min'),
  recipe('garlic-shrimp', 'Garlic Shrimp', '5 min', '10 min'),
  recipe('black-bean-tacos', 'Black Bean Tacos', '10 min', '10 min'),
  recipe('pesto-pasta', 'Pesto Pasta', '5 min', '15 min'),
  recipe('egg-fried-rice', 'Egg Fried Rice', '10 min', '10 min')
];
function bookmarksFor(sk) {
  return finalizeEvent(
    {
      kind: 30001,
      created_at: now - 600,
      tags: [['d', 'nostrcooking-bookmarks'], ['title', 'Bookmarks'], ...recipes.map((e) => ['a', `30023:${e.pubkey}:${e.tags[0][1]}`])],
      content: ''
    },
    sk
  );
}
const events = [...recipes, bookmarksFor(alice), bookmarksFor(bob)];

function matches(ev, f) {
  if (f.kinds && !f.kinds.includes(ev.kind)) return false;
  if (f.authors && !f.authors.includes(ev.pubkey)) return false;
  if (f.ids && !f.ids.includes(ev.id)) return false;
  for (const [k, v] of Object.entries(f)) {
    if (!k.startsWith('#')) continue;
    if (!ev.tags.some((t) => t[0] === k.slice(1) && v.includes(t[1]))) return false;
  }
  return true;
}

const log = [];
const zappy = [];
let mealPlanCalls = 0;

const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH || undefined });
const ctx = await browser.newContext({
  viewport: PHONE ? { width: 390, height: 844 } : { width: 1280, height: 1000 },
  ...(PHONE ? { deviceScaleFactor: 2, isMobile: true, hasTouch: true } : {})
});
const published = [];
await ctx.routeWebSocket(/^wss?:\/\//, (ws) => {
  ws.onMessage((raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (msg[0] === 'REQ') {
      const [, sub, ...filters] = msg;
      const seen = new Set();
      for (const f of filters)
        for (const ev of [...events, ...published])
          if (!seen.has(ev.id) && matches(ev, f)) {
            seen.add(ev.id);
            ws.send(JSON.stringify(['EVENT', sub, ev]));
          }
      ws.send(JSON.stringify(['EOSE', sub]));
    } else if (msg[0] === 'EVENT') {
      published.push(msg[1]);
      ws.send(JSON.stringify(['OK', msg[1].id, true, '']));
    }
  });
});
await ctx.route('**/api/membership**', (route) => {
  const active = { active: true, tier: 'cook_plus', state: 'active', expiresAt: '2027-12-31T00:00:00Z' };
  return route.fulfill({ json: { [alicePk]: active, [bobPk]: active } });
});
await ctx.route('**/api/zappy**', (route) => {
  zappy.push(JSON.parse(route.request().postData() || '{}'));
  return route.fulfill({ json: { ok: true, output: 'Synthetic Cheffy reply.' } });
});
// Mocked planner: fill each requested dinner with a candidate, in order.
await ctx.route('**/api/zappy/meal-plan', (route) => {
  mealPlanCalls++;
  const req = JSON.parse(route.request().postData() || '{}');
  const cands = req.candidates || [];
  const meals = (req.days || []).map((day, i) => ({
    day,
    slot: 'dinner',
    a: cands[i % cands.length]?.a,
    title: cands[i % cands.length]?.title || 'Dinner'
  }));
  return route.fulfill({ json: { ok: true, plan: { meals } } });
});
await ctx.route('**/api/nourish**', (route) => route.abort());

// Signs in as `who` on the next load (the app restores the session from localStorage).
async function signInAs(page, sk) {
  await page.evaluate(
    ({ pk, sk }) => {
      localStorage.setItem('nostrcooking_loggedInPublicKey', pk);
      localStorage.setItem('nostrcooking_privateKey', sk);
    },
    { pk: getPublicKey(sk), sk: hex(sk) }
  );
}

const page = await ctx.newPage();
page.on('pageerror', (e) => log.push('pageerror: ' + e.message));
const shot = (name) => page.screenshot({ path: `${OUT}/${PHONE ? 'phone-' : ''}${name}.png` });
const step = async (name, fn) => {
  try {
    await fn();
    log.push('OK   ' + name);
  } catch (e) {
    log.push('FAIL ' + name + ': ' + e.message.split('\n')[0]);
    await page.screenshot({ path: `${OUT}/${PHONE ? 'phone-' : ''}fail-${name.replace(/\W+/g, '-')}.png` });
  }
};
const stored = (pk = alicePk) =>
  page.evaluate((pk) => localStorage.getItem(`zc.kitchenProfile.v1:${pk}`), pk);
const notice = () => page.getByTestId('cheffy-memory-notice');
const text = async (loc) => (await loc.innerText()).replace(/\s*\n+\s*/g, ' | ');
async function sayOnPage(message) {
  await page.locator('#cheffy-input').fill(message);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(900);
}
async function expectNoNotice(label) {
  if (await notice().count()) throw new Error(`${label}: unexpected notice "${await text(notice())}"`);
}

await page.goto(BASE + '/');
await signInAs(page, alice);

try {
  await step('cheffy: explanation shows near the composer before any save', async () => {
    await page.goto(BASE + '/cheffy');
    await page.locator('#cheffy-input').waitFor({ timeout: 20000 });
    await page.waitForTimeout(5000); // #1066: first send right after load can be dropped
    const intro = page.getByTestId('cheffy-memory-intro');
    await intro.waitFor({ timeout: 10000 });
    log.push('     intro: ' + (await text(intro)));
    await shot('a1-intro');
  });

  await step('cheffy: “I usually cook for four” → saves 4, notice with Undo', async () => {
    await sayOnPage('I usually cook for four');
    await notice().waitFor({ timeout: 5000 });
    log.push('     notice: ' + (await text(notice())));
    log.push('     stored: ' + (await stored()));
    if (await page.getByTestId('cheffy-memory-intro').count()) throw new Error('intro still shown');
    if (await page.getByTestId('cheffy-remember-card').count()) throw new Error('Remember card also offered');
    await shot('a2-remembered');
  });

  await step('cheffy: weeknight limit “under 30 minutes” → saves 30', async () => {
    await sayOnPage('I try to keep weeknight dinners under 30 minutes');
    log.push('     notice: ' + (await text(notice())));
    log.push('     stored: ' + (await stored()));
  });

  await step('cheffy: one-time and ambiguous requests save nothing', async () => {
    const before = await stored();
    for (const m of [
      'Dinner for two tonight',
      'Keep this week’s dinners under 25 minutes',
      'Do we usually cook for 5?',
      'If we cook for 6, how much rice do I need?',
      'We usually cook for 3 or 4'
    ]) {
      await sayOnPage(m);
      await expectNoNotice(m);
      const card = page.getByTestId('cheffy-remember-card');
      log.push(`     "${m}": no notice${(await card.count()) ? ' (Remember card offered: ' + (await text(card)) + ')' : ''}`);
    }
    if ((await stored()) !== before) throw new Error('profile changed');
    const last = zappy.at(-5);
    log.push('     "Dinner for two tonight" body.kitchenProfile: ' + JSON.stringify(last?.kitchenProfile ?? null));
  });

  await step('cheffy: repeated value → no notice, nothing written', async () => {
    const before = await stored();
    await sayOnPage('I usually cook for four');
    await expectNoNotice('repeat');
    if ((await stored()) !== before) throw new Error('rewritten');
  });

  await step('cheffy: “household of three now” updates 4 → 3; Undo restores 4 + its metadata', async () => {
    const before = await stored();
    await sayOnPage('We’re a household of three now');
    log.push('     notice: ' + (await text(notice())));
    await shot('a3-updated');
    await notice().getByRole('button', { name: 'Undo' }).click();
    await page.waitForTimeout(300);
    log.push('     after Undo: ' + (await text(notice())));
    const after = await stored();
    log.push('     restored identical to before: ' + (after === before));
    if (after !== before) throw new Error('not restored: ' + after);
    await shot('a4-undone');
  });

  await step('cheffy: dietary goal stays on the tap-to-confirm path', async () => {
    await sayOnPage('Remember that I eat keto, under 20g carbs');
    await expectNoNotice('keto');
    const card = page.getByTestId('cheffy-remember-card');
    await card.waitFor({ timeout: 3000 });
    log.push('     card: ' + (await text(card)));
    if ((await stored()).includes('dietaryGoal')) throw new Error('goal saved without a tap');
    await card.getByRole('button', { name: 'Save' }).click();
    await page.waitForTimeout(300);
    log.push('     after Save: ' + (await stored()));
    await page.getByLabel('Use my cooking preferences').check();
    await sayOnPage('Suggest a dinner recipe');
    log.push('     goal sent without its opt-in: ' + Boolean(zappy.at(-1)?.kitchenProfile?.dietaryGoal));
    log.push('     sent: ' + JSON.stringify(zappy.at(-1)?.kitchenProfile ?? null));
  });

  await step('preferences: setting + where each value came from', async () => {
    await page.goto(BASE + '/my-kitchen/preferences');
    const setting = page.getByTestId('auto-memory-setting');
    await setting.waitFor({ timeout: 20000 });
    log.push('     setting: ' + (await text(setting)));
    for (const f of ['householdServings', 'weeknightMaxMinutes', 'dietaryGoal']) {
      log.push(`     ${f}: ` + (await text(page.getByTestId(`memory-${f}-learned`))));
    }
    await page.getByTestId('what-cheffy-remembers').screenshot({ path: `${OUT}/${PHONE ? 'phone-' : ''}a5-settings.png` });
    await setting.getByRole('checkbox').uncheck();
    log.push('     turned off: ' + (await text(setting)));
    await page.getByTestId('what-cheffy-remembers').screenshot({ path: `${OUT}/${PHONE ? 'phone-' : ''}a6-settings-off.png` });
  });

  await step('off: no automatic save; Remember card still offers; entries still forgettable', async () => {
    await page.goto(BASE + '/cheffy');
    await page.locator('#cheffy-input').waitFor({ timeout: 20000 });
    await page.waitForTimeout(5000);
    if (await page.getByTestId('cheffy-memory-intro').count()) throw new Error('intro shown while off');
    const before = await stored();
    await sayOnPage('We’re a household of five now');
    await expectNoNotice('off');
    const card = page.getByTestId('cheffy-remember-card');
    await card.waitFor({ timeout: 3000 });
    log.push('     card: ' + (await text(card)));
    if ((await stored()) !== before) throw new Error('saved while off');
    await page.goto(BASE + '/my-kitchen/preferences');
    await page.getByRole('button', { name: 'Forget Dietary goal' }).click();
    await page.waitForTimeout(300);
    log.push('     after Forget goal: ' + (await stored()));
    await page.getByTestId('auto-memory-setting').getByRole('checkbox').check();
  });

  await step('floating messenger: same behavior, notice + Undo', async () => {
    await page.goto(BASE + '/my-kitchen/planner');
    await page.waitForTimeout(3000);
    await page.getByRole('button', { name: 'Kitchen help' }).first().click();
    await page.getByRole('menuitem', { name: /Ask Cheffy/ }).click();
    const box = page.locator('[aria-labelledby="cheffy-dialog-title"] textarea');
    await box.waitFor({ timeout: 10000 });
    await page.waitForTimeout(4000);
    await box.fill('We’re a household of two now');
    await page.keyboard.press('Enter');
    await notice().waitFor({ timeout: 5000 });
    log.push('     notice: ' + (await text(notice())));
    log.push('     stored: ' + (await stored()));
    await shot('b1-messenger-notice');
    await notice().getByRole('button', { name: 'Undo' }).click();
    await page.waitForTimeout(300);
    log.push('     after Undo: ' + (await text(notice())) + ' · stored: ' + (await stored()));
    await box.fill('Dinner for two tonight');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(900);
    await expectNoNotice('messenger one-time');
    await page.keyboard.press('Escape');
  });

  if (!PHONE) {
    await step('planner: saved preferences shown in the plan summary', async () => {
      await page.goto(BASE + '/my-kitchen/planner');
      await page.waitForTimeout(3000);
      await page.getByRole('button', { name: /Plan with Cheffy/ }).first().click();
      const dialog = page.getByRole('dialog');
      await dialog.getByRole('button', { name: 'Sat', exact: true }).click();
      await dialog.getByRole('button', { name: 'Sun', exact: true }).click();
      const note = page.getByTestId('planner-profile-note');
      log.push('     form note: ' + (await text(note)));
      await dialog.locator('button[type="submit"]').click();
      const summary = page.getByTestId('planner-profile-summary');
      await summary.waitFor({ timeout: 30000 });
      log.push('     summary: ' + (await text(summary)));
      await summary.screenshot({ path: `${OUT}/c1-plan-summary.png` });
      await shot('c1-plan-preview');
      await page.keyboard.press('Escape');
    });
  }

  await step('switch account: Bob sees none of Alice’s memory; Alice’s stays', async () => {
    const aliceBefore = await stored();
    await signInAs(page, bob);
    await page.goto(BASE + '/cheffy');
    await page.locator('#cheffy-input').waitFor({ timeout: 20000 });
    await page.waitForTimeout(5000);
    await expectNoNotice('bob');
    log.push('     bob intro visible: ' + (await page.getByTestId('cheffy-memory-intro').count()));
    await sayOnPage('I usually cook for six');
    log.push('     bob notice: ' + (await text(notice())));
    log.push('     bob stored: ' + (await stored(bobPk)));
    log.push('     alice unchanged: ' + ((await stored()) === aliceBefore));
    await signInAs(page, alice);
    await page.goto(BASE + '/my-kitchen/preferences');
    await page.getByTestId('memory-householdServings').waitFor({ timeout: 20000 });
    log.push('     alice sees: ' + (await text(page.getByTestId('memory-householdServings'))).split(' | ')[0]);
  });
} finally {
  log.push(`/api/zappy chat calls: ${zappy.length}, meal-plan calls: ${mealPlanCalls}`);
  log.push('every chat body key set: ' + [...new Set(zappy.map((b) => Object.keys(b).sort().join(',')))].join(' / '));
  console.log(log.join('\n'));
  await browser.close();
}
