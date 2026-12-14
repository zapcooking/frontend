// Browser demo: keto-friendly dinner drafts (kitchen profile beta).
//
//   pnpm build && PUBLIC_KITCHEN_PROFILE_ENABLED=true pnpm preview --port 4173 --host 127.0.0.1
//   KETO_PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/keto-dinner/draft.mjs /tmp/keto-shots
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
  const servingsLine = servings ? `\n- 🍽️ Servings: ${servings}` : '';
  return `## Details\n- ⏲️ Prep time: ${prep}\n- 🍳 Cook time: ${cook}${servingsLine}\n\n## Ingredients\n${ingredients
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
        ...(servings ? [['servings', servings]] : [])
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
  carbonara: recipe(commSk, 'zucchini-noodle-carbonara', 'Zucchini Noodle Carbonara', ['low-carb'], ['3 zucchini', '4 slices bacon', '2 eggs', '1/2 cup parmesan'], '10 min', '15 min', null), // yield not stated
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
await ctx.route('**/api/zappy**', (route) => {
  zappyCalls++;
  return route.fulfill({ status: 500, json: { ok: false, error: 'demo: AI route must not be called' } });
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
  try {
    await fn();
    log.push('OK   ' + name);
  } catch (e) {
    log.push('FAIL ' + name + ': ' + e.message.split('\n')[0]);
    await page.screenshot({ path: `${OUT}/fail-${name.replace(/\W+/g, '-')}.png`, fullPage: true });
    throw e;
  }
};

try {
  await step('planner: put a note in Wednesday dinner (occupied slot)', async () => {
    await page.goto(BASE + '/my-kitchen/planner');
    await page.getByRole('button', { name: 'Wednesday Dinner — empty' }).click({ timeout: 20000 });
    await page.getByPlaceholder('e.g. Leftovers, Eating out…').fill('Leftover chili');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByRole('button', { name: /^Wednesday Dinner$/ }).waitFor({ timeout: 10000 });
    // The planner saves on a debounce: wait for the encrypted plan to be published.
    for (let i = 0; i < 30 && !published.some((e) => e.kind === 30078); i++) await page.waitForTimeout(500);
    if (!published.some((e) => e.kind === 30078)) throw new Error('meal plan was not saved');
  });

  await step('cheffy: ask for keto dinners this week (one-week override)', async () => {
    await page.goto(BASE + '/cheffy');
    await page.locator('#cheffy-input').waitFor({ timeout: 20000 });
    await page.waitForTimeout(5000); // #1066: first send right after load can be dropped
    await page.locator('#cheffy-input').fill('Keto-friendly dinners for 2 this week, under 15g carbs');
    await page.keyboard.press('Enter');
    await page.getByTestId('keto-draft-handoff').waitFor({ timeout: 10000 });
    await page.screenshot({ path: `${OUT}/1-cheffy-card.png` });
    const text = await page.getByTestId('keto-draft-handoff-values').innerText();
    log.push('     card values: ' + text.replace(/\n/g, ' | '));
    if (zappyCalls !== 0) throw new Error('AI route was called');
  });

  await step('planner: draft opens prefilled', async () => {
    await page.getByRole('button', { name: 'Open draft in Meal Planner' }).click();
    await page.getByTestId('keto-draft-form').waitFor({ timeout: 20000 });
    const vals = await Promise.all(
      ['keto-servings', 'keto-max-minutes', 'keto-carb-limit'].map((id) => page.getByTestId(id).inputValue())
    );
    log.push('     form: servings/max/carbs = ' + vals.join('/'));
    if (vals.join('/') !== '2/45/15') throw new Error('unexpected prefill ' + vals.join('/'));
    await page.screenshot({ path: `${OUT}/2-draft-form.png` });
  });

  await step('planner: find dinners (local)', async () => {
    await page.getByRole('button', { name: 'Find dinners' }).click();
    await page.getByTestId('keto-draft-review').waitFor({ timeout: 40000 });
    for (const d of ['mon', 'tue', 'wed', 'thu', 'fri']) {
      const meal = page.getByTestId(`keto-meal-${d}`);
      const gap = page.getByTestId(`keto-gap-${d}`);
      if (await meal.count()) log.push(`     ${d}: ` + (await meal.innerText()).replace(/\n+/g, ' | '));
      else if (await gap.count()) log.push(`     ${d}: GAP ${await gap.innerText()}`);
    }
    const filter = await page.getByTestId('keto-carb-filter').innerText();
    log.push('     ' + filter);
    if (!/Under 15 g estimated total carbs per serving/.test(filter)) throw new Error('carb filter label');
    for (const d of ['mon', 'tue']) {
      if ((await page.getByTestId(`keto-meal-${d}-kind`).innerText()).trim() !== 'Match') throw new Error(d + ' not a match');
    }
    const options = await page.getByTestId('keto-unverified-options').innerText();
    log.push('     unverified options: ' + options.replace(/\n+/g, ' | '));
    if (!/Zucchini Noodle Carbonara/.test(options) || !/Steak with Herb Butter/.test(options)) {
      throw new Error('tagged recipes without usable estimates should be listed as unverified options');
    }
    if (await page.getByTestId('keto-meal-thu').count()) throw new Error('an unverified option was auto-filled');
    await page.getByTestId('keto-not-matched').click();
    log.push('     not matched: ' + (await page.getByTestId('keto-not-matched').innerText()).replace(/\n+/g, ' | '));
    await page.screenshot({ path: `${OUT}/3-draft-review.png`, fullPage: true });
  });

  await step('planner: add an adaptation for Thursday', async () => {
    const value = await page.locator('#adapt-thu option', { hasText: 'Beef and Broccoli' }).getAttribute('value');
    await page.locator('#adapt-thu').selectOption(value);
    await page.locator('#adapt-thu').locator('xpath=..').getByRole('button', { name: 'Add' }).click();
    log.push('     thu: ' + (await page.getByTestId('keto-meal-thu').innerText()).replace(/\n+/g, ' | '));
  });

  await step('planner: pick an unverified option for Friday (explicit)', async () => {
    const value = await page.locator('#unverified-fri option', { hasText: 'Zucchini Noodle Carbonara' }).getAttribute('value');
    await page.locator('#unverified-fri').selectOption(value);
    await page.locator('#unverified-fri').locator('xpath=..').getByRole('button', { name: 'Add' }).click();
    const kind = (await page.getByTestId('keto-meal-fri-kind').innerText()).trim();
    log.push('     fri: ' + (await page.getByTestId('keto-meal-fri').innerText()).replace(/\n+/g, ' | '));
    if (kind !== 'Unverified') throw new Error('expected an Unverified badge, got ' + kind);
  });

  await step('approve 1: meal plan', async () => {
    await page.getByRole('button', { name: /^Add 4 dinners to the planner$/ }).click();
    log.push('     ' + (await page.getByTestId('keto-approve-plan').innerText()).replace(/\n+/g, ' | '));
  });

  await step('approve 2: groceries (separately)', async () => {
    await page.getByRole('button', { name: 'Review grocery additions' }).click();
    await page.getByTestId('keto-grocery-items').waitFor({ timeout: 20000 });
    const scaling = await page.getByTestId('keto-grocery-scaling').innerText();
    log.push('     scaling: ' + scaling.replace(/\n+/g, ' | '));
    const tue = await page.getByTestId('keto-grocery-scaling-tue').innerText();
    if (!/Planned for 2, recipe serves 4\. Amounts scaled to 2 servings/.test(tue)) throw new Error('fajita not scaled: ' + tue);
    const fri = await page.getByTestId('keto-grocery-scaling-fri').innerText();
    if (!/Planned for 2, recipe yield unknown\. Amounts are unscaled/.test(fri)) throw new Error('unknown yield not shown: ' + fri);
    const items = await page.getByTestId('keto-grocery-items').innerText();
    log.push('     grocery: ' + items.replace(/\n+/g, ' | '));
    if (!/(½|1\/2) lb Chicken Breast/i.test(items)) throw new Error('chicken not halved');
    if (!/3 Zucchini · unscaled/i.test(items)) throw new Error('zucchini not labeled unscaled');
    log.push('     ' + (await page.getByTestId('keto-grocery-unscaled-note').innerText()));
    await page.screenshot({ path: `${OUT}/4-approvals.png`, fullPage: true });
    await page.getByRole('button', { name: /^Add \d+ items? to the grocery list$/ }).click();
    log.push('     ' + (await page.getByTestId('keto-approve-grocery').innerText()).replace(/\n+/g, ' | '));
  });

  await step('planner shows the week; Wednesday kept; profile unchanged', async () => {
    await page.getByRole('button', { name: 'Done' }).click();
    await page.waitForTimeout(1500);
    for (const d of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']) {
      const b = page.getByRole('button', { name: new RegExp(`^${d} Dinner`) });
      log.push(`     ${d}: ${(await b.first().innerText()).replace(/\n+/g, ' ')}`);
    }
    const prof = await page.evaluate((pk) => localStorage.getItem(`zc.kitchenProfile.v1:${pk}`), userPk);
    log.push('     saved profile: ' + prof);
    await page.screenshot({ path: `${OUT}/5-planner.png`, fullPage: true });
  });
} catch {
  // logged
} finally {
  log.push(`/api/zappy calls: ${zappyCalls}`);
  log.push(`published events: ${published.map((e) => e.kind + ':' + (e.tags.find((t) => t[0] === 'd')?.[1] ?? '')).join(', ')}`);
  console.log(log.join('\n'));
  await browser.close();
}
