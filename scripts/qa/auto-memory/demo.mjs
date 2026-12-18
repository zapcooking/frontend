// Browser walkthrough: automatic cooking memory in Cheffy (kitchen profile beta).
//
//   pnpm build && PUBLIC_KITCHEN_PROFILE_ENABLED=true PUBLIC_CHEFFY_AUTO_MEMORY_ENABLED=true \
//     pnpm preview --port 4173 --host 127.0.0.1
//   AUTO_MEMORY_PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs \
//     node scripts/qa/auto-memory/demo.mjs /tmp/auto-memory-shots
//
// Synthetic keys and recipes. Relays are answered by an in-page fixture
// (routeWebSocket), membership is mocked, and /api/zappy (chat and meal
// plan) is intercepted and answered locally: nothing reaches an AI provider.
// AUTO_MEMORY_VIEWPORT=phone runs the notice and settings checks at 390×844.
// AUTO_MEMORY_FLAG=off: serve WITHOUT PUBLIC_CHEFFY_AUTO_MEMORY_ENABLED and check that the
// manual experience is unchanged (no note, no automatic saves, the original card).
import { createRequire } from 'node:module';
const { chromium } = await import(process.env.AUTO_MEMORY_PLAYWRIGHT_MODULE || 'playwright');

const WT = process.cwd(); // run from the repo root
const require = createRequire(WT + '/package.json');
const { generateSecretKey, getPublicKey, finalizeEvent } = require('nostr-tools/pure');
const hex = (b) => Buffer.from(b).toString('hex');

const OUT = process.argv[2] ?? '.';
const BASE = process.env.AUTO_MEMORY_QA_URL || 'http://127.0.0.1:4173';
const PHONE = process.env.AUTO_MEMORY_VIEWPORT === 'phone';
const FLAG_OFF = process.env.AUTO_MEMORY_FLAG === 'off';
const SHOT = (PHONE ? 'phone-' : 'desktop-') + (FLAG_OFF ? 'flagoff-' : '');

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
const shot = (name) => page.screenshot({ path: `${OUT}/${SHOT}${name}.png` });
const step = async (name, fn) => {
  try {
    await fn();
    log.push('OK   ' + name);
  } catch (e) {
    log.push('FAIL ' + name + ': ' + e.message.split('\n')[0]);
    await page.screenshot({ path: `${OUT}/${SHOT}fail-${name.replace(/\W+/g, '-')}.png` });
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

const card = () => page.getByTestId('cheffy-remember-card');
async function openCheffyPage() {
  await page.goto(BASE + '/cheffy');
  await page.locator('#cheffy-input').waitFor({ timeout: 20000 });
  // No settle delay on purpose: the first message goes the moment the composer appears (#1066).
}

try {
 if (FLAG_OFF) {
  await step('flag off: no note, no automatic save, original card', async () => {
    await openCheffyPage();
    if (await page.getByTestId('cheffy-memory-intro').count()) throw new Error('intro shown');
    await sayOnPage('We usually cook for 4');
    await expectNoNotice('flag off');
    await card().waitFor({ timeout: 5000 });
    log.push('     card: ' + (await text(card())));
    if (await stored()) throw new Error('saved automatically');
    await shot('f1-card');
    await sayOnPage('I eat keto.');
    log.push('     "I eat keto." card: ' + ((await card().count()) ? await text(card()) : 'none'));
    await sayOnPage('Remember that I eat keto');
    log.push('     explicit ask card: ' + (await text(card())));
    log.push('     first message reached /api/zappy: ' + (zappy[0]?.prompt === 'We usually cook for 4'));
  });
  await step('flag off: no automatic-memory setting in Preferences', async () => {
    await page.goto(BASE + '/my-kitchen/preferences');
    await page.getByTestId('what-cheffy-remembers').waitFor({ timeout: 20000 });
    log.push('     setting present: ' + (await page.getByTestId('auto-memory-setting').count()));
    log.push('     header: ' + (await text(page.getByTestId('what-cheffy-remembers').locator('p').first())));
  });
 } else {
  await step('cheffy: first message right after load sends; explanation shown; 4 remembered', async () => {
    await openCheffyPage();
    const intro = page.getByTestId('cheffy-memory-intro');
    log.push('     intro: ' + ((await intro.count()) ? await text(intro) : 'none'));
    await shot('a1-intro');
    await sayOnPage('I usually cook for four');
    await notice().waitFor({ timeout: 5000 });
    log.push('     first send reached /api/zappy: ' + (zappy.length === 1));
    log.push('     notice: ' + (await text(notice())));
    log.push('     stored: ' + (await stored()));
    if (await card().count()) throw new Error('card also offered');
    await shot('a2-remembered');
  });

  await step('cheffy: weeknight limit', async () => {
    await sayOnPage('I try to keep weeknight dinners under 30 minutes');
    log.push('     notice: ' + (await text(notice())));
  });

  await step('cheffy: reported misreadings → no notice, no card', async () => {
    const before = await stored();
    for (const m of [
      'I usually cook for 15 minutes.',
      'I cook for 10 minutes on weeknights.',
      'I cook for two every Tuesday.',
      'If we cook for six, how much rice?',
      'I usually cook for 2 to 4 people.',
      'Do we usually cook for 5?',
      "I usually cook for four. Please don't save this.",
      "Don't remember this: I usually cook for six.",
      "I usually cook for four, but don't remember that.",
      'I usually cook for 1.5 hours.',
      'I usually cook for 2.5 hours on Sundays.'
    ]) {
      await sayOnPage(m);
      await expectNoNotice(m);
      if (await card().count()) throw new Error(`card offered for "${m}": ${await text(card())}`);
    }
    if ((await stored()) !== before) throw new Error('profile changed');
    log.push('     11 messages: no notice, no card, profile unchanged');
  });

  await step('cheffy: temporary overrides apply to that message only', async () => {
    // Fresh chat: earlier time requests in this chat would win for the chat (existing rule).
    await page.getByRole('button', { name: /Start over/ }).click();
    await page.getByLabel('Use my cooking preferences').check();
    const before = await stored();
    const sharedLine = page.getByTestId('cheffy-profile-applies');
    await page.locator('#cheffy-input').fill("I usually cook for four, but tonight it's just two.");
    log.push('     composer: ' + ((await sharedLine.count()) ? await text(sharedLine) : 'nothing shared') + ' / ' +
      ((await page.getByTestId('cheffy-profile-overridden').count()) ? await text(page.getByTestId('cheffy-profile-overridden')) : ''));
    const n = zappy.length;
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => true);
    for (let i = 0; i < 40 && zappy.length === n; i++) await page.waitForTimeout(100);
    await page.waitForTimeout(600);
    await expectNoNotice('same value');
    const sent = zappy.at(-1);
    log.push('     "…tonight it\'s just two" sent: ' + JSON.stringify({ prompt: sent?.prompt, kitchenProfile: sent?.kitchenProfile ?? null }));
    if (sent?.kitchenProfile?.householdServings !== undefined) throw new Error('saved 4 sent despite tonight override');
    if (sent?.kitchenProfile?.weeknightMaxMinutes !== 30) throw new Error('weeknight limit not shared');
    await shot('a2b-tonight-override');
    await page.getByRole('button', { name: /Start over/ }).click();
    await sayOnPage('Dinner for two tonight');
    await sayOnPage('Keep this week’s dinners under 25 minutes');
    if ((await stored()) !== before) throw new Error('profile changed');
    log.push('     one-time requests: profile unchanged');
    await page.getByLabel('Use my cooking preferences').uncheck();
  });

  await step('cheffy: update 4 → 3, Undo restores value + metadata exactly', async () => {
    const before = await stored();
    await sayOnPage('We’re a household of three now');
    log.push('     notice: ' + (await text(notice())));
    await shot('a3-updated');
    await notice().getByRole('button', { name: 'Undo' }).click();
    await page.waitForTimeout(300);
    log.push('     after Undo: ' + (await text(notice())) + ' · identical: ' + ((await stored()) === before));
    if ((await stored()) !== before) throw new Error('not restored');
    await shot('a4-undone');
  });

  await step('cheffy: dietary goal from a natural statement, confirmation only', async () => {
    await sayOnPage('I eat keto.');
    await card().waitFor({ timeout: 5000 });
    log.push('     card: ' + (await text(card())));
    if ((await stored()).includes('dietaryGoal')) throw new Error('saved without a tap');
    await shot('a5-keto-card');
    await card().getByRole('button', { name: 'Just this time' }).click();
    await page.waitForTimeout(200);
    log.push('     after Just this time: card ' + ((await card().count()) ? 'still shown' : 'gone') + ', saved: ' + (await stored()).includes('dietaryGoal'));
    await sayOnPage("I'm trying to eat keto.");
    await card().getByRole('button', { name: 'Save' }).click();
    await page.waitForTimeout(200);
    log.push('     after Save: ' + (await text(card())) + ' · stored goal: ' + JSON.stringify(JSON.parse(await stored()).profile.dietaryGoal) + ' source ' + JSON.parse(await stored()).meta.dietaryGoal.source);
    log.push('     sharing turned on by saving: chat=' + (await page.getByLabel('Use my cooking preferences').isChecked()));
  });

  await step('cheffy: keto dinner planning stays temporary and local', async () => {
    const calls = zappy.length;
    await sayOnPage('Keto-friendly dinners this week');
    await page.getByTestId('keto-draft-handoff').waitFor({ timeout: 10000 });
    log.push('     handoff shown; AI calls: ' + (zappy.length - calls) + '; card: ' + ((await card().count()) ? await text(card()) : 'none'));
  });

  await step('preferences: setting, Edit, Forget', async () => {
    await page.goto(BASE + '/my-kitchen/preferences');
    const setting = page.getByTestId('auto-memory-setting');
    await setting.waitFor({ timeout: 20000 });
    log.push('     setting: ' + (await text(setting)));
    for (const f of ['householdServings', 'weeknightMaxMinutes', 'dietaryGoal']) {
      log.push(`     ${f}: ` + (await text(page.getByTestId(`memory-${f}-learned`))));
    }
    await page.getByTestId('what-cheffy-remembers').screenshot({ path: `${OUT}/${SHOT}a6-settings.png` });
    await page.locator('input[name="householdServings"]').fill('5');
    await page.getByRole('button', { name: 'Save preferences' }).click();
    await page.waitForTimeout(300);
    log.push('     after Edit: ' + (await text(page.getByTestId('memory-householdServings'))).split(' | ')[0] +
      ' · form says: ' + ((await page.getByTestId('kitchen-profile-editor').getByRole('status').count()) ? await text(page.getByTestId('kitchen-profile-editor').getByRole('status').first()) : '-') +
      ' · stored: ' + JSON.stringify(JSON.parse(await stored()).profile));
    if (JSON.parse(await stored()).profile.householdServings !== 5) throw new Error('edit not saved');
    await page.getByRole('button', { name: 'Forget Dietary goal' }).click();
    await page.waitForTimeout(300);
    log.push('     after Forget goal: ' + (await stored()));
    await setting.getByRole('checkbox').uncheck();
    log.push('     turned off: ' + (await text(setting)));
  });

  await step('automatic memory off: no save; card asks instead', async () => {
    await openCheffyPage();
    if (await page.getByTestId('cheffy-memory-intro').count()) throw new Error('intro shown while off');
    const before = await stored();
    await sayOnPage('We’re a household of six now');
    await expectNoNotice('off');
    await card().waitFor({ timeout: 5000 });
    log.push('     card: ' + (await text(card())));
    if ((await stored()) !== before) throw new Error('saved while off');
    await shot('a7-off-card');
    await page.goto(BASE + '/my-kitchen/preferences');
    await page.getByTestId('auto-memory-setting').getByRole('checkbox').check();
  });

  await step('floating messenger: first message right after opening; notice + Undo', async () => {
    await page.goto(BASE + '/my-kitchen/planner');
    await page.getByRole('button', { name: 'Kitchen help' }).first().click({ timeout: 20000 });
    await page.getByRole('menuitem', { name: /Ask Cheffy/ }).click();
    const box = page.locator('[aria-labelledby="cheffy-dialog-title"] textarea');
    await box.waitFor({ timeout: 10000 });
    const calls = zappy.length;
    await box.fill('We’re a household of two now');
    await page.keyboard.press('Enter');
    await notice().waitFor({ timeout: 8000 });
    await page.waitForTimeout(800);
    log.push('     sent: ' + (zappy.length - calls === 1) + ' · notice: ' + (await text(notice())));
    await shot('b1-messenger-notice');
    await notice().getByRole('button', { name: 'Undo' }).click();
    await page.waitForTimeout(300);
    log.push('     after Undo: ' + (await text(notice())) + ' · stored: ' + JSON.stringify(JSON.parse(await stored()).profile));
    await box.fill('I eat keto.');
    await page.keyboard.press('Enter');
    await card().waitFor({ timeout: 5000 });
    log.push('     messenger keto card: ' + (await text(card())));
    await shot('b2-messenger-keto');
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
      await dialog.locator('button[type="submit"]').click();
      const summary = page.getByTestId('planner-profile-summary');
      await summary.waitFor({ timeout: 30000 });
      log.push('     summary: ' + (await text(summary)));
      await page.keyboard.press('Escape');
    });
  }

  // Two tabs, same account and origin: real localStorage sharing and real storage events.
  // Tab A = `page`, tab B = `tabB`.
  const tabB = await ctx.newPage();
  if (PHONE) await tabB.setViewportSize({ width: 390, height: 844 });
  const sayIn = async (p, message) => {
    await p.locator('#cheffy-input').fill(message);
    await p.keyboard.press('Enter');
    await p.waitForTimeout(900);
  };
  const openPrefs = async (p) => {
    await p.goto(BASE + '/my-kitchen/preferences');
    await p.getByTestId('auto-memory-setting').waitFor({ timeout: 20000 });
  };
  const openChat = async (p) => {
    await p.goto(BASE + '/cheffy');
    await p.locator('#cheffy-input').waitFor({ timeout: 20000 });
  };

  await step('two tabs: automatic memory turned off in tab A is respected by tab B', async () => {
    await openChat(tabB);
    await openPrefs(page);
    await page.getByTestId('auto-memory-setting').getByRole('checkbox').uncheck();
    await tabB.waitForTimeout(300);
    const before = await stored();
    await sayIn(tabB, 'We’re a household of seven now');
    const n = tabB.getByTestId('cheffy-memory-notice');
    if (await n.count()) throw new Error('tab B saved after A turned it off: ' + (await text(n)));
    if ((await stored()) !== before) throw new Error('profile changed');
    const setting = await page.evaluate((pk) => localStorage.getItem(`zc.kitchenProfile.autoMemory.v1:${pk}`), alicePk);
    log.push('     tab B: no save; card: ' + ((await tabB.getByTestId('cheffy-remember-card').count()) ? await text(tabB.getByTestId('cheffy-remember-card')) : 'none') + '; setting stored: ' + setting);
    if (!setting?.includes('"off":true')) throw new Error('setting reactivated');
    await page.getByTestId('auto-memory-setting').getByRole('checkbox').check();
  });

  await step('two tabs: goal forgotten in tab A is no longer sent by tab B; tab B edit keeps it forgotten', async () => {
    // Tab B saves the goal and opts in to sharing it.
    await openChat(tabB);
    await sayIn(tabB, 'I eat keto.');
    await tabB.getByTestId('cheffy-remember-card').getByRole('button', { name: 'Save' }).click();
    await tabB.getByLabel('Use my cooking preferences').check();
    await tabB.getByTestId('cheffy-goal-toggle').locator('input').check();
    let calls = zappy.length;
    await sayIn(tabB, 'Suggest a dinner recipe');
    log.push('     before forget, tab B sent: ' + JSON.stringify(zappy.slice(calls).map((b) => b.kitchenProfile ?? null)));
    // A third tab holds Preferences open with the goal, to be edited later (stale form).
    const tabC = await ctx.newPage();
    await openPrefs(tabC);
    // Tab A forgets the goal.
    await openPrefs(page);
    await page.getByRole('button', { name: 'Forget Dietary goal' }).click();
    await tabB.waitForTimeout(300);
    log.push('     tab B goal toggle after forget: ' + (await tabB.getByTestId('cheffy-goal-toggle').count()));
    calls = zappy.length;
    await sayIn(tabB, 'Suggest another dinner recipe');
    const sent = zappy.slice(calls).map((b) => b.kitchenProfile ?? null);
    log.push('     after forget, tab B sent: ' + JSON.stringify(sent));
    if (JSON.stringify(sent).includes('keto')) throw new Error('forgotten goal sent');
    // The Preferences tab opened before the forget changes household servings.
    await tabC.locator('input[name="householdServings"]').fill('6');
    await tabC.getByRole('button', { name: 'Save preferences' }).click();
    await tabC.waitForTimeout(300);
    const after = JSON.parse(await stored());
    log.push('     after tab C saved servings: ' + JSON.stringify(after.profile));
    if (after.profile.dietaryGoal || after.profile.householdServings !== 6) throw new Error('goal resurrected or edit lost');
    if (await page.evaluate((pk) => localStorage.getItem(`zc.kitchenProfile.cheffyGoalToggle.v1:${pk}`), alicePk)) throw new Error('consent kept');
    await tabB.getByLabel('Use my cooking preferences').uncheck();
    await tabC.close();
  });

  await step('two tabs: Undo in tab B respects a newer edit in tab A', async () => {
    await openChat(tabB);
    await sayIn(tabB, 'We’re a household of eight now');
    const n = tabB.getByTestId('cheffy-memory-notice');
    log.push('     tab B notice: ' + (await text(n)));
    await openPrefs(page);
    await page.locator('input[name="householdServings"]').fill('8');
    await page.getByRole('button', { name: 'Save preferences' }).click();
    await page.waitForTimeout(300);
    log.push('     same value re-saved in tab A; tab B notice: ' + (await text(n)));
    await page.locator('input[name="householdServings"]').fill('9');
    await page.getByRole('button', { name: 'Save preferences' }).click();
    await tabB.waitForTimeout(400);
    const undo = n.getByRole('button', { name: 'Undo' });
    log.push('     after tab A edit to 9, tab B notice: ' + (await text(n)));
    if (await undo.count()) {
      await undo.click();
      await tabB.waitForTimeout(300);
    }
    const servings = JSON.parse(await stored()).profile.householdServings;
    log.push('     stored servings: ' + servings);
    if (servings !== 9) throw new Error('Undo overwrote the newer edit');
    await tabB.screenshot({ path: `${OUT}/${SHOT}c1-two-tabs-undo.png` });
    await tabB.close();
  });

  await step('switch account: nothing of Alice’s memory or pending Undo is visible to Bob', async () => {
    const aliceBefore = await stored();
    await signInAs(page, bob);
    await openCheffyPage();
    await expectNoNotice('bob');
    log.push('     bob intro visible: ' + (await page.getByTestId('cheffy-memory-intro').count()));
    await sayOnPage('I usually cook for six');
    log.push('     bob notice: ' + (await text(notice())));
    log.push('     bob stored: ' + JSON.stringify(JSON.parse(await stored(bobPk)).profile));
    log.push('     alice unchanged: ' + ((await stored()) === aliceBefore));
    await signInAs(page, alice);
    await openCheffyPage();
    await expectNoNotice('back to alice');
    log.push('     alice: no notice/Undo carried over');
  });
 }
} finally {
  log.push(`/api/zappy chat calls: ${zappy.length}, meal-plan calls: ${mealPlanCalls}`);
  log.push('every chat body key set: ' + [...new Set(zappy.map((b) => Object.keys(b).sort().join(',')))].join(' / '));
  console.log(log.join('\n'));
  await browser.close();
}
