// Browser demo: keto-friendly dinner drafts (kitchen profile beta).
//
//   pnpm build && PUBLIC_KITCHEN_PROFILE_ENABLED=true pnpm preview --port 4173 --host 127.0.0.1
//   KETO_PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/keto-dinner/goal.mjs /tmp/keto-shots
//
// Synthetic keys and recipes; relays are answered by an in-page fixture (routeWebSocket),
// membership is mocked, and /api/zappy is intercepted and counted, never reaching a provider.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
const { chromium } = await import(process.env.KETO_PLAYWRIGHT_MODULE || 'playwright');

const WT = process.cwd(); // run from the repo root
const require = createRequire(WT + '/package.json');
const { generateSecretKey, getPublicKey, finalizeEvent } = require('nostr-tools/pure');
const bytesToHex = (b) => Buffer.from(b).toString('hex');

const OUT = process.argv[2] ?? '.';
const BASE = process.env.KETO_QA_URL || 'http://127.0.0.1:4173';

const userSk = generateSecretKey();
const userPk = getPublicKey(userSk);
const savedSk = generateSecretKey();
const savedPk = getPublicKey(savedSk);
const commSk = generateSecretKey();
const commPk = getPublicKey(commSk);
const now = Math.floor(Date.now() / 1000);

function md(title, ingredients, prep, cook, servings) {
  return `## Details\n- ⏲️ Prep time: ${prep}\n- 🍳 Cook time: ${cook}\n- 🍽️ Servings: ${servings}\n\n## Ingredients\n${ingredients
    .map((i) => `- ${i}`)
    .join('\n')}\n\n## Directions\n1. Prepare the ${title.toLowerCase()}.\n2. Cook and serve.\n`;
}
function recipe(sk, d, title, tags, ingredients, prep, cook, servings) {
  return finalizeEvent(
    {
      kind: 30023,
      created_at: now - 3600,
      tags: [
        ['d', d],
        ['title', title],
        ['t', 'zapcooking'],
        ...tags.map((t) => ['t', t]),
        ['prep_time', prep],
        ['cook_time', cook],
        ['servings', servings]
      ],
      content: md(title, ingredients, prep, cook, servings)
    },
    sk
  );
}
const R = {
  salmon: recipe(savedSk, 'garlic-butter-salmon', 'Garlic Butter Salmon', ['keto'], ['2 salmon fillets', '2 tbsp butter', '3 cloves garlic', '1 lemon'], '10 min', '15 min', '2'),
  fajita: recipe(savedSk, 'chicken-fajita-bowl', 'Chicken Fajita Bowl', [], ['1 lb chicken breast', '2 bell peppers', '1 onion', '1 avocado'], '15 min', '15 min', '4'),
  lasagna: recipe(savedSk, 'weeknight-lasagna', 'Weeknight Lasagna', [], ['12 lasagna sheets', '1 lb ground beef', '2 cups ricotta'], '30 min', '45 min', '8'),
  carbonara: recipe(commSk, 'zucchini-noodle-carbonara', 'Zucchini Noodle Carbonara', ['low-carb'], ['3 zucchini', '4 slices bacon', '2 eggs', '1/2 cup parmesan'], '10 min', '15 min', '2'),
  beef: recipe(commSk, 'beef-and-broccoli-with-rice', 'Beef and Broccoli with Rice', [], ['1 lb flank steak', '2 cups broccoli', '2 cups jasmine rice', '1 tbsp brown sugar'], '15 min', '20 min', '4'),
  steak: recipe(commSk, 'steak-with-herb-butter', 'Steak with Herb Butter', ['keto'], ['2 ribeye steaks', '3 tbsp butter', '1 tbsp parsley'], '5 min', '20 min', '2'),
  oats: recipe(commSk, 'overnight-oats', 'Overnight Oats', ['breakfast'], ['1 cup oats', '1 cup milk'], '5 min', '0 min', '1')
};
const bookmarks = finalizeEvent(
  {
    kind: 30001,
    created_at: now - 600,
    tags: [['d', 'nostrcooking-bookmarks'], ['title', 'Bookmarks'], ...[R.salmon, R.fajita, R.lasagna].map((e) => ['a', `30023:${e.pubkey}:${e.tags[0][1]}`])],
    content: ''
  },
  userSk
);
const events = [...Object.values(R), bookmarks];
const sha = (s) => createHash('sha256').update(s).digest('hex');
const macros = (carbs, extra = {}) => ({
  perServing: { kcal: 450, protein_g: 30, carbs_g: carbs, fat_g: 25 },
  servingsUsed: 4,
  servingsParsed: true,
  confidence: 'estimate',
  method: 'llm-per100g-v1',
  ...extra
});
// This device's Nourish cache (prompt v4). Carbonara has none (missing data).
const nourish = {
  salmon: { macros: macros(6.2), hash: sha(R.salmon.content) },
  fajita: { macros: macros(13.6), hash: sha(R.fajita.content) },
  lasagna: { macros: macros(48), hash: sha(R.lasagna.content) },
  beef: { macros: macros(52), hash: sha(R.beef.content) },
  steak: { macros: macros(3, { confidence: 'rough' }), hash: sha(R.steak.content) }
};

function matches(ev, f) {
  if (f.kinds && !f.kinds.includes(ev.kind)) return false;
  if (f.authors && !f.authors.includes(ev.pubkey)) return false;
  if (f.ids && !f.ids.includes(ev.id)) return false;
  for (const [k, v] of Object.entries(f)) {
    if (!k.startsWith('#')) continue;
    const name = k.slice(1);
    if (!ev.tags.some((t) => t[0] === name && v.includes(t[1]))) return false;
  }
  return true;
}

const published = [];
const log = [];
let zappyCalls = 0;

const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH || undefined });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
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
      const pool = [...events, ...published];
      const seen = new Set();
      for (const f of filters) for (const ev of pool) if (!seen.has(ev.id) && matches(ev, f)) {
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
await ctx.route('**/api/membership**', (route) =>
  route.fulfill({ json: { [userPk]: { active: true, tier: 'cook_plus', state: 'active', expiresAt: '2027-12-31T00:00:00Z' } } })
);
const zappyBodies = [];
await ctx.route('**/api/zappy**', (route) => {
  zappyCalls++;
  zappyBodies.push(route.request().postData());
  return route.fulfill({ json: { ok: true, output: 'Synthetic Cheffy reply.' } });
});
await ctx.route('**/api/nourish**', (route) => {
  log.push('UNEXPECTED /api/nourish ' + route.request().url());
  return route.abort();
});
const skHex = bytesToHex(userSk);
await ctx.addInitScript(
  ({ pk, sk, nourish }) => {
    if (localStorage.getItem('__seeded')) return;
    localStorage.setItem('__seeded', '1');
    localStorage.setItem('nostrcooking_loggedInPublicKey', pk);
    localStorage.setItem('nostrcooking_privateKey', sk);
    localStorage.setItem(
      `zc.kitchenProfile.v1:${pk}`,
      JSON.stringify({ v: 1, profile: { householdServings: 4, weeknightMaxMinutes: 45 } })
    );
    for (const [key, v] of Object.entries(nourish)) {
      localStorage.setItem(
        `nourish_v2_${key}:4`,
        JSON.stringify({ scores: { overall: { score: 7 } }, macros: v.macros, contentHash: v.hash, timestamp: Date.now(), cacheVersion: '2.0', promptVersion: '4', createdAt: Math.floor(Date.now() / 1000) })
      );
    }
  },
  {
    pk: userPk,
    sk: skHex,
    nourish: Object.fromEntries(
      Object.entries(nourish).map(([k, v]) => [`${R[k].pubkey}:${R[k].tags[0][1]}`, v])
    )
  }
);


const page = await ctx.newPage();
page.on('pageerror', (e) => log.push('pageerror: ' + e.message));
const step = async (name, fn) => {
  try { await fn(); log.push('OK   ' + name); }
  catch (e) {
    log.push('FAIL ' + name + ': ' + e.message.split('\n')[0]);
    await page.screenshot({ path: `${OUT}/b-fail-${name.replace(/\W+/g, '-')}.png`, fullPage: true });
    throw e;
  }
};
try {
  await step('cheffy: "keto dinners this week" offers no Remember card', async () => {
    await page.goto(BASE + '/cheffy');
    await page.locator('#cheffy-input').waitFor({ timeout: 20000 });
    await page.waitForTimeout(5000);
    await page.locator('#cheffy-input').fill('Keto-friendly dinners this week');
    await page.keyboard.press('Enter');
    await page.getByTestId('keto-draft-handoff').waitFor({ timeout: 10000 });
    if (await page.getByTestId('cheffy-remember-card').count()) throw new Error('Remember card offered');
    const label = await page.getByTestId('keto-draft-default-filter').innerText();
    log.push('     ' + label);
    if (!label.includes('Under 20 g estimated total carbs per serving')) throw new Error('default filter label');
  });
  await step('cheffy: an explicit ask offers to remember the goal; Save', async () => {
    await page.locator('#cheffy-input').fill('Please remember that I eat keto, under 20g carbs per serving');
    await page.keyboard.press('Enter');
    const card = page.getByTestId('cheffy-remember-card');
    await card.waitFor({ timeout: 15000 });
    log.push('     card: ' + (await card.innerText()).replace(/\n+/g, ' | '));
    await page.screenshot({ path: `${OUT}/b1-remember-card.png` });
    await card.getByRole('button', { name: 'Save' }).click();
    // Legacy card ("Cheffy will remember …") or, with automatic memory's flag on, the compact one ("Saved · …").
    await card.getByRole('status').waitFor();
    log.push('     saved: ' + (await card.getByRole('status').innerText()));
    log.push('     zappy bodies so far: ' + zappyBodies.map((b) => JSON.stringify(JSON.parse(b).kitchenProfile ?? null)).join(' ; '));
  });
  await step('cheffy: goal is withheld until its own opt-in', async () => {
    await page.getByLabel('Use my cooking preferences').check();
    await page.locator('#cheffy-input').fill('Suggest a dinner recipe');
    log.push('     control: ' + (await page.getByTestId('cheffy-profile-control').innerText()).replace(/\n+/g, ' | '));
    await page.screenshot({ path: `${OUT}/b2-control-withheld.png` });
    await page.keyboard.press('Enter');
    await page.waitForTimeout(1500);
    await page.getByTestId('cheffy-goal-toggle').locator('input').check();
    await page.locator('#cheffy-input').fill('Suggest another dinner recipe');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(1500);
    log.push('     last two kitchenProfile bodies: ' + zappyBodies.slice(-2).map((b) => JSON.stringify(JSON.parse(b).kitchenProfile ?? null)).join(' ; '));
  });
  await step('preferences: What Cheffy remembers shows the goal; edit; forget', async () => {
    await page.goto(BASE + '/my-kitchen/preferences');
    const item = page.getByTestId('memory-dietaryGoal');
    await item.waitFor({ timeout: 20000 });
    log.push('     ' + (await item.innerText()).replace(/\n+/g, ' | '));
    await page.screenshot({ path: `${OUT}/b3-remembers.png`, fullPage: true });
    await page.locator('input[name="maxCarbsPerServing"]').fill('25');
    await page.getByRole('button', { name: 'Save preferences' }).click();
    await page.waitForTimeout(500);
    log.push('     after edit: ' + (await item.innerText()).replace(/\n+/g, ' | '));
  });
  await step('plan with cheffy: asks before sending the saved goal', async () => {
    await page.goto(BASE + '/my-kitchen/planner');
    await page.getByRole('button', { name: /Plan with Cheffy/ }).first().click();
    const ask = page.getByTestId('planner-goal-ask');
    await ask.waitFor({ timeout: 20000 });
    log.push('     ' + (await ask.innerText()).replace(/\n+/g, ' | '));
    await page.screenshot({ path: `${OUT}/b4-plan-goal-ask.png` });
    await ask.getByRole('button', { name: 'Add it to this plan' }).click();
    const kp = await page.getByRole('button', { name: 'Keto', exact: true }).getAttribute('aria-pressed');
    log.push('     Keto chip pressed after tap: ' + kp);
    await page.keyboard.press('Escape');
  });
  await step('floating messenger on the planner hands off to the open planner', async () => {
    await page.goto(BASE + '/my-kitchen/planner');
    await page.waitForTimeout(3000);
    const before = zappyCalls;
    await page.getByRole('button', { name: 'Kitchen help' }).first().click();
    await page.getByRole('menuitem', { name: /Ask Cheffy/ }).click();
    const box = page.locator('[aria-labelledby="cheffy-dialog-title"] textarea');
    await box.waitFor({ timeout: 10000 });
    await page.waitForTimeout(4000);
    await box.fill('keto dinners next week');
    await page.keyboard.press('Enter');
    await page.getByTestId('keto-draft-handoff').waitFor({ timeout: 10000 });
    await page.screenshot({ path: `${OUT}/b5-messenger-card.png` });
    await page.getByRole('button', { name: 'Open draft in Meal Planner' }).click();
    await page.getByTestId('keto-draft-form').waitFor({ timeout: 15000 });
    log.push('     form shown on planner; ' + (await page.getByTestId('keto-draft-form').innerText()).split('\n')[0]);
    if (zappyCalls !== before) throw new Error('AI route called by keto ask');
  });
  await step('forget the goal', async () => {
    await page.goto(BASE + '/my-kitchen/preferences');
    await page.getByRole('button', { name: 'Forget Dietary goal' }).click();
    await page.waitForTimeout(300);
    const prof = await page.evaluate((pk) => localStorage.getItem(`zc.kitchenProfile.v1:${pk}`), userPk);
    const toggle = await page.evaluate((pk) => localStorage.getItem(`zc.kitchenProfile.cheffyGoalToggle.v1:${pk}`), userPk);
    log.push('     profile: ' + prof + ' | goal toggle: ' + toggle);
  });
} catch {} finally {
  log.push(`/api/zappy calls: ${zappyCalls}`);
  console.log(log.join('\n'));
  await browser.close();
}
