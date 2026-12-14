// Browser demo: Sous Chef cooking (Prep and Cook views), both entry points.
//
//   pnpm build && PUBLIC_SOUS_CHEF_COOK_ENABLED=true PUBLIC_KITCHEN_PROFILE_ENABLED=true \
//     pnpm preview --port 4173 --host 127.0.0.1
//   COOK_PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/souschef-cook/demo.mjs /tmp/cook-shots
//
// Synthetic keys and recipe; relays are answered by an in-page fixture (routeWebSocket).
// It checks:
//  1. recipe page → "Cook with Sous Chef" → Prep (as written, 4 servings) → Cook, step navigation;
//  2. planned Wednesday dinner (household servings 6, approved keto swaps in the day note) →
//     the same Sous Chef page, scaled to 6, swap shown beside the original, steps to review,
//     a range amount labeled "as written", Nourish kept to the original recipe;
//  3. a missing recipe shows "Recipe not found";
//  4. nothing was published, no AI or Nourish route was called, and the plan and profile are unchanged.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
const { chromium } = await import(process.env.COOK_PLAYWRIGHT_MODULE || 'playwright');

const WT = process.cwd(); // run from the repo root
const require = createRequire(WT + '/package.json');
const { generateSecretKey, getPublicKey, finalizeEvent } = require('nostr-tools/pure');
const nip44 = require('nostr-tools/nip44');
const nip19 = require('nostr-tools/nip19');
const { getISOWeek, getISOWeekYear } = require('date-fns');
const hex = (b) => Buffer.from(b).toString('hex');

const OUT = process.argv[2] ?? '.';
mkdirSync(OUT, { recursive: true });
const BASE = process.env.COOK_QA_URL || 'http://127.0.0.1:4173';

const userSk = generateSecretKey();
const userPk = getPublicKey(userSk);
const authorSk = generateSecretKey();
const authorPk = getPublicKey(authorSk);
const now = Math.floor(Date.now() / 1000);

const TITLE = 'Garlic Chicken Rice Bowls';
const D = 'garlic-chicken-rice-bowls';
const A = `30023:${authorPk}:${D}`;
const ingredients = [
  '2 lb chicken thighs, cubed',
  '1 cup jasmine rice',
  '2-3 cloves garlic, minced',
  '1 tbsp brown sugar',
  '2 tbsp soy sauce',
  '1 onion, diced',
  'salt to taste'
];
const directions = [
  'Preheat the oven to 400°F and line a baking sheet with parchment.',
  'Marinate the chicken in soy sauce, garlic and brown sugar for 30 minutes.',
  'Rinse the rice, then simmer it in a saucepan with 2 cups water for 15-18 minutes.',
  'Roast the chicken on the baking sheet for 20 minutes, until cooked through.',
  'Spoon the rice into bowls and top with the chicken and onion.'
];
const content = [
  '## Details',
  '- ⏲️ Prep time: 15 min',
  '- 🍳 Cook time: 35 min',
  '- 🍽️ Servings: 4',
  '',
  '## Ingredients',
  ...ingredients.map((l) => `- ${l}`),
  '',
  '## Directions',
  ...directions.map((l, i) => `${i + 1}. ${l}`),
  ''
].join('\n');
const recipe = finalizeEvent(
  {
    kind: 30023,
    created_at: now - 3600,
    tags: [
      ['d', D],
      ['title', TITLE],
      ['t', 'zapcooking']
    ],
    content
  },
  authorSk
);
const naddr = nip19.naddrEncode({ kind: 30023, pubkey: authorPk, identifier: D });

// This week's plan: the recipe on Wednesday dinner, with the keto swaps the cook approved
// (the exact day-note line the keto dinner draft writes).
const today = new Date();
const week = `${getISOWeekYear(today)}-W${String(getISOWeek(today)).padStart(2, '0')}`;
const dayNote =
  'Keto adaptation for Garlic Chicken Rice Bowls: swap the rice for cauliflower rice; leave out the sugar. Carbs not estimated for this version.';
const plan = {
  schemaVersion: 1,
  week,
  days: {
    thu: {
      slots: { dinner: { type: 'recipe', a: A, title: TITLE } },
      notes: `${dayNote}\nKeto adaptation for Garlic Chicken Rice Bowls: leave out the sugar. Carbs not estimated for this version.`
    },
    wed: {
      slots: { dinner: { type: 'recipe', a: A, title: TITLE } },
      notes: `Shop after work.\n${dayNote}`
    }
  },
  createdAt: now - 600,
  updatedAt: now - 600
};
const planEvent = finalizeEvent(
  {
    kind: 30078,
    created_at: now - 600,
    tags: [['d', `mealplan-${week}`]],
    content: nip44.encrypt(JSON.stringify(plan), nip44.getConversationKey(userSk, userPk))
  },
  userSk
);
const events = [recipe, planEvent];

const sha = (s) => createHash('sha256').update(s).digest('hex');
const nourishEntry = {
  scores: { overall: { score: 7, label: 'Good', reason: '' }, summary: '' },
  macros: {
    perServing: { kcal: 520, protein_g: 42, carbs_g: 48, fat_g: 14 },
    servingsUsed: 4,
    servingsParsed: true,
    confidence: 'estimate',
    method: 'llm-per100g-v1'
  },
  contentHash: sha(content),
  timestamp: Date.now(),
  cacheVersion: '2.0',
  promptVersion: '4',
  createdAt: now
};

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

const published = [];
const log = [];
const aiCalls = [];

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROME_PATH || undefined
});
const ctx = await browser.newContext({
  viewport: { width: 430, height: 932 },
  recordVideo: process.env.COOK_VIDEO ? { dir: OUT, size: { width: 430, height: 932 } } : undefined
});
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
        for (const ev of events)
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
await ctx.route('**/api/membership**', (route) =>
  route.fulfill({
    json: {
      [userPk]: {
        active: true,
        tier: 'cook_plus',
        state: 'active',
        expiresAt: '2027-12-31T00:00:00Z'
      }
    }
  })
);
for (const p of ['**/api/zappy**', '**/api/nourish**', '**/api/extract-recipe**']) {
  await ctx.route(p, (route) => {
    aiCalls.push(route.request().url());
    return route.abort();
  });
}
const profile = JSON.stringify({ v: 1, profile: { householdServings: 6 } });
await ctx.addInitScript(
  ({ pk, sk, profile, nourishKey, nourishEntry }) => {
    if (localStorage.getItem('__seeded')) return;
    localStorage.setItem('__seeded', '1');
    localStorage.setItem('nostrcooking_loggedInPublicKey', pk);
    localStorage.setItem('nostrcooking_privateKey', sk);
    localStorage.setItem(`zc.kitchenProfile.v1:${pk}`, profile);
    localStorage.setItem(nourishKey, JSON.stringify(nourishEntry));
  },
  {
    pk: userPk,
    sk: hex(userSk),
    profile,
    nourishKey: `nourish_v2_${authorPk}:${D}:4`,
    nourishEntry
  }
);

const page = await ctx.newPage();
page.on('pageerror', (e) => log.push('pageerror: ' + e.message));
let failed = 0;
const step = async (name, fn) => {
  try {
    await fn();
    log.push('OK   ' + name);
  } catch (e) {
    failed++;
    log.push('FAIL ' + name + ': ' + e.message.split('\n')[0]);
  }
};
const expectText = async (sel, re) => {
  const t = (await page.locator(sel).first().innerText({ timeout: 15000 })).replace(/\s+/g, ' ');
  if (!re.test(t)) throw new Error(`${sel}: "${t}" !~ ${re}`);
};
const shot = (n) => page.screenshot({ path: `${OUT}/${n}.png`, fullPage: true });

const FLAG_OFF = process.env.COOK_FLAG === 'off';
if (FLAG_OFF) {
  // The same build served without PUBLIC_SOUS_CHEF_COOK_ENABLED: both buttons stay hidden.
  await step('flag off: no button on the recipe page', async () => {
    await page.goto(`${BASE}/recipe/${naddr}`);
    await page.locator('#ingredients-section').waitFor({ timeout: 20000 });
    await page.waitForTimeout(1500);
    if (await page.getByTestId('cook-with-souschef').count()) throw new Error('button shown');
    await shot('off-1-recipe');
  });
  await step('flag off: no button on the planned dinner', async () => {
    await page.goto(`${BASE}/my-kitchen/planner`);
    await page
      .getByRole('button', { name: 'Wednesday Dinner', exact: true })
      .click({ timeout: 20000 });
    await page.getByRole('button', { name: 'Replace recipe' }).waitFor({ timeout: 10000 });
    if (await page.getByTestId('cook-planned-with-souschef').count())
      throw new Error('button shown');
    await page.waitForTimeout(600); // let the sheet finish opening
    await shot('off-2-planner-sheet');
  });
  await step('flag off: cook page says not available', async () => {
    await page.goto(`${BASE}/souschef/cook?recipe=${encodeURIComponent(A)}`);
    await expectText('[data-testid=souschef-cook]', /isn’t available yet/);
  });
  await ctx.close();
  await browser.close();
  console.log(log.join('\n'));
  process.exit(failed ? 1 : 0);
}

// 1. Recipe page → Sous Chef
await step('recipe page opens Sous Chef', async () => {
  await page.goto(`${BASE}/recipe/${naddr}`);
  await page.getByTestId('cook-with-souschef').click({ timeout: 20000 });
  await page.waitForURL(/\/souschef\/cook\?recipe=/);
  await expectText('[data-testid=cook-title]', /Garlic Chicken Rice Bowls/);
  await expectText('[data-testid=cook-scaling]', /serves 4\. Amounts are as written/);
  await expectText('[data-testid=cook-servings-label]', /^4 servings · recipe yield$/);
  await expectText('[data-testid=cook-first]', /Start with step 1: Preheat the oven/);
  await expectText('[data-testid=cook-read-ahead]', /^Step 2 · Marinate:/);
  if (await page.getByTestId('cook-adaptation').count())
    throw new Error('direct open shows an adaptation');
  const url = new URL(page.url());
  if (url.searchParams.get('recipe') !== A) throw new Error('recipe id in URL: ' + url.search);
  if ([...url.searchParams.keys()].sort().join() !== 'recipe,s')
    throw new Error('extra URL params: ' + url.search);
  await shot('1-direct-prep');
});
await step('servings adjustable for the session, labeled, and reset', async () => {
  await page.getByTestId('cook-servings-plus').click();
  await expectText('[data-testid=cook-servings-label]', /^5 servings · selected for this session$/);
  await expectText('[data-testid=cook-scaling]', /scaled to 5 servings/);
  await page.reload();
  await expectText('[data-testid=cook-servings-label]', /^5 servings · selected for this session$/);
  await shot('1b-direct-servings-session');
  await page.getByTestId('cook-servings-reset').click();
  await expectText('[data-testid=cook-servings-label]', /^4 servings · recipe yield$/);
});
await step('Cook view: forward and back, order kept', async () => {
  await page.getByTestId('cook-start').click();
  await expectText('[data-testid=cook-step-count]', /Step 1 of 5/);
  await page.getByTestId('cook-next').click();
  await page.getByTestId('cook-next').click();
  await expectText('[data-testid=cook-step-count]', /Step 3 of 5/);
  await expectText(
    '[data-testid=cook-step-text]',
    /^Rinse the rice, then simmer it in a saucepan with 2 cups water for 15-18 minutes\.$/
  );
  await page.getByTestId('cook-back').click();
  await expectText('[data-testid=cook-step-count]', /Step 2 of 5/);
  await page.keyboard.press('ArrowRight');
  await expectText('[data-testid=cook-step-count]', /Step 3 of 5/);
  await page.reload();
  await expectText('[data-testid=cook-step-count]', /Step 3 of 5/);
  await shot('2-direct-cook-step3');
});

// 2. Planned dinner → the same Sous Chef page
await step('planned dinner opens Sous Chef with servings and swaps', async () => {
  await page.goto(`${BASE}/my-kitchen/planner`);
  await page
    .getByRole('button', { name: 'Wednesday Dinner', exact: true })
    .click({ timeout: 20000 });
  await page.getByTestId('cook-planned-with-souschef').click();
  await page.waitForURL(/\/souschef\/cook\?recipe=/);
  await expectText('[data-testid=cook-title]', /Garlic Chicken Rice Bowls/);
  await expectText('header', /From your meal plan · Wednesday dinner/i);
  await expectText('[data-testid=cook-servings]', /^6$/);
  await expectText('[data-testid=cook-servings-label]', /^6 servings · household preference$/);
  await expectText(
    '[data-testid=cook-scaling]',
    /scaled to 6 servings\. 1 amount stays as written/
  );
  await expectText(
    '[data-testid=cook-adaptation]',
    /Swap the rice for cauliflower rice.*Leave out the sugar.*approved these swaps in your meal plan.*original recipe is unchanged.*need your review: 2, 3, 5/
  );
  await expectText(
    '[data-testid=cook-ingredients]',
    /1 ½ cup cauliflower rice Swap for: 1 cup jasmine rice/
  );
  await expectText(
    '[data-testid=cook-ingredients] [data-amount=as-written]',
    /2-3 cloves garlic, minced as written/
  );
  await expectText(
    '[data-testid=cook-nutrition]',
    /Nourish \(original recipe\).*Overall 7\/10.*Per serving of the original: 520 kcal.*describe the original recipe, not your adapted dish/
  );
  await shot('3-planned-prep');
  await page
    .getByTestId('cook-ingredients')
    .screenshot({ path: `${OUT}/3b-planned-ingredients.png` });
  await page.getByTestId('cook-nutrition').screenshot({ path: `${OUT}/3c-planned-nutrition.png` });
});
await step('planned Cook view: swap beside the original step', async () => {
  await page.getByTestId('cook-tab-cook').click();
  await page.getByTestId('cook-next').click();
  await page.getByTestId('cook-next').click();
  await expectText('[data-testid=cook-step-text]', /^Rinse the rice, then simmer it/);
  await expectText(
    '[data-testid=cook-step-review]',
    /Needs your review.*Swap the rice for cauliflower rice.*written for the rice/
  );
  await page.getByTestId('cook-next').click();
  if (await page.getByTestId('cook-step-review').count())
    throw new Error('step 4 should not need review');
  await page.getByTestId('cook-back').click();
  await shot('4-planned-cook-step3');
  // Servings stay adjustable while cooking.
  await page.getByTestId('cook-servings-plus').click();
  await expectText('[data-testid=cook-servings-label]', /^7 servings · selected for this session$/);
  await expectText('[data-testid=cook-step-count]', /Step 3 of 5/);
});
await step('planned dinner with an unreliable swap note carries no swaps', async () => {
  await page.goto(`${BASE}/my-kitchen/planner`);
  await page
    .getByRole('button', { name: 'Thursday Dinner', exact: true })
    .click({ timeout: 20000 });
  await page.getByTestId('cook-planned-with-souschef').click();
  await page.waitForURL(/\/souschef\/cook\?recipe=/);
  await expectText(
    '[data-testid=cook-swap-unmatched]',
    /couldn’t match reliably.*no swaps were carried over/
  );
  if (await page.getByTestId('cook-adaptation').count()) throw new Error('adaptation shown');
  await expectText('[data-testid=cook-ingredients]', /1 ½ cup jasmine rice/);
  await page.getByTestId('cook-tab-cook').click();
  await page.getByTestId('cook-next').click();
  await page.getByTestId('cook-next').click();
  if (await page.getByTestId('cook-step-review').count())
    throw new Error('review shown without swaps');
  await page.getByTestId('cook-tab-prep').click();
  await shot('4b-planned-unmatched-note');
});

// 3. Missing recipe
await step('missing recipe', async () => {
  await page.goto(
    `${BASE}/souschef/cook?recipe=${encodeURIComponent(`30023:${authorPk}:does-not-exist`)}`
  );
  await expectText('[data-testid=cook-error]', /Recipe not found.*Nothing was changed/);
  await shot('5-missing');
});

// 4. Nothing saved anywhere
await step('nothing published, no AI or Nourish calls, profile unchanged', async () => {
  if (published.length) throw new Error(`published ${published.map((e) => e.kind).join(',')}`);
  if (aiCalls.length) throw new Error('AI/Nourish calls: ' + aiCalls.join(', '));
  const stored = await page.evaluate(
    (pk) => localStorage.getItem(`zc.kitchenProfile.v1:${pk}`),
    userPk
  );
  if (stored !== profile) throw new Error('profile changed: ' + stored);
});

await ctx.close();
await browser.close();
console.log(log.join('\n'));
process.exit(failed ? 1 : 0);
