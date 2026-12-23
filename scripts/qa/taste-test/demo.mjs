// Browser check: Cook+ Taste Test (docs/taste-test.md), from a question to a saved grocery list.
//
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs QA_URL=https://<preview>.pages.dev \
//     node scripts/qa/taste-test/demo.mjs
//
//   Safari's engine: BROWSER=webkit   Screenshots: SHOTS=/some/folder
//
// Keys are made for the run. Every relay and /api call is faked in the browser and other hosts
// are blocked, so nothing is published and no AI is called. Numbers are the spec's tests.
import { finalizeEvent, generateSecretKey, getPublicKey, nip19, nip44 } from 'nostr-tools';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const ENGINE = process.env.BROWSER || 'chromium';
// Safari only reaches buttons and links with Option held down, unless a setting is changed.
const TAB = ENGINE === 'webkit' ? 'Alt+Tab' : 'Tab';
const BACK = ENGINE === 'webkit' ? 'Alt+Shift+Tab' : 'Shift+Tab';
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const now = Math.floor(Date.now() / 1000);
const author = generateSecretKey();
const authorPk = getPublicKey(author);

const recipe = (d, title, minutes, ingredients) =>
  finalizeEvent(
    {
      kind: 30023,
      created_at: now - 9000,
      tags: [
        ['d', d],
        ['title', title],
        ['t', 'zapcooking'],
        ['t', 'zapcooking-dinner']
      ],
      content: `## Details\n- ⏲️ Prep time: 5 min\n- 🍳 Cook time: ${minutes - 5} min\n- 🍽️ Servings: 4\n\n## Ingredients\n${ingredients.map((i) => `- ${i}`).join('\n')}\n\n## Directions\n1. Cook it.\n`
    },
    author
  );
const RECIPES = [
  recipe('a-pasta', 'A Creamy Pasta', 20, ['8 oz penne', '1 cup cream']),
  recipe('b-omelette', 'B Omelette', 15, ['3 eggs', '1 tbsp butter']),
  recipe('c-slow-chicken', 'C Slow Chicken', 90, ['2 lb chicken thighs']),
  recipe('z-chicken', 'Z Chicken and Rice', 25, ['2 lb chicken thighs, cubed', '1 cup rice'])
];
const TALK = 'Try a quick skillet chicken with lemon and garlic.';
const OWN = `# Shrimp Pad Thai

Tangy noodles.

## Details
⏲️ Prep time: 25 minutes
🍳 Cook time: 12 minutes
🍽️ Servings: 2

## Ingredients
- 8 oz shrimp
- 2 eggs, lightly beaten
- ¼ cup roasted peanuts

**Sauce**
- 2 tablespoons fish sauce

## Directions
1. Stir everything together.
2. Serve.
`;
const CUT = 'Cheffy could not finish that one. Please try again.';
const OFFER = 'Dinner’s sorted.';

const browser = await playwright[ENGINE].launch({
  executablePath: process.env.CHROME_PATH || undefined
});
const check = (ok, why) => {
  if (!ok) throw new Error(why);
};

/** One cook, with relays of their own. */
async function cook({ left = 3, state = 'inactive', off = false, width = 390, seen = [] } = {}) {
  const secret = generateSecretKey();
  const pk = getPublicKey(secret);
  const key = nip44.getConversationKey(secret, pk);
  const c = {
    left,
    asked: [],
    other: [],
    replies: [],
    events: [...RECIPES, ...seen],
    lists: () =>
      c.events
        .filter((e) => e.kind === 30078 && e.tags.some((t) => /^grocery-/.test(t[1])))
        .map((e) => ({ at: e.created_at, ...JSON.parse(nip44.decrypt(e.content, key)) })),
    /** 'ok', 'hold' (no answer yet) or 'refuse'. */
    saves: 'ok',
    held: [],
    release: () => c.held.splice(0).forEach((send) => send()),
    noRecipes: false,
    errors: []
  };
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width, height: 844 },
    hasTouch: true,
    isMobile: true
  });
  await context.addInitScript(
    ([p, s]) => {
      if (localStorage.getItem('nostrcooking_loggedInPublicKey')) return;
      localStorage.setItem('nostrcooking_loggedInPublicKey', p);
      localStorage.setItem('nostrcooking_privateKey', s);
    },
    [pk, Buffer.from(secret).toString('hex')]
  );
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== new URL(BASE).origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) {
      if (!off || route.request().resourceType() !== 'document') return route.continue();
      // The server's answer with the switch off.
      const response = await route.fetch();
      const html = await response.text();
      const changed = html.replace(/tasteTestEnabled:"true"/g, 'tasteTestEnabled:"false"');
      if (changed === html) c.errors.push('the switch was not in the page');
      return route.fulfill({ response, body: changed });
    }
    if (url.pathname === '/api/membership')
      // The server leaves out an account it couldn't check.
      return route.fulfill({
        json:
          state === 'unknown'
            ? {}
            : { [pk]: { active: state === 'active', state, tier: 'cook_plus' } }
      });
    if (url.pathname === '/api/zappy/trial-status')
      return route.fulfill({ json: { remaining: c.left, limit: 3 } });
    if (url.pathname === '/api/zappy') {
      c.asked.push(route.request().postDataJSON().prompt);
      const output = c.replies.shift() ?? TALK;
      if (output === CUT) return route.fulfill({ status: 500, json: { ok: false, error: CUT } });
      if (state !== 'active') c.left -= 1;
      return route.fulfill({
        json: {
          ok: true,
          output,
          ...(state === 'active' ? {} : { trial: { remaining: c.left, limit: 3 } })
        }
      });
    }
    c.other.push(url.pathname);
    return route.fulfill({ status: 503, json: { ok: false } });
  });
  await context.routeWebSocket(/.*/, (ws) => {
    ws.onMessage((raw) => {
      const [type, id, ...filters] = JSON.parse(String(raw));
      if (type === 'EVENT') {
        const answer = (ok) => {
          if (ok && !c.events.some((e) => e.id === id.id)) {
            const d = id.tags.find((t) => t[0] === 'd')?.[1];
            if (d)
              c.events = c.events.filter(
                (e) =>
                  !(
                    e.kind === id.kind &&
                    e.pubkey === id.pubkey &&
                    e.tags.some((t) => t[0] === 'd' && t[1] === d)
                  )
              );
            c.events.push(id);
          }
          ws.send(JSON.stringify(['OK', id.id, ok, ok ? '' : 'error: down']));
        };
        if (id.kind === 30078 && c.saves === 'hold') return c.held.push(() => answer(true));
        return answer(!(id.kind === 30078 && c.saves === 'refuse'));
      }
      if (type !== 'REQ') return;
      for (const e of c.events) {
        if (e.kind === 30023 && c.noRecipes) continue;
        const wanted = filters.some(
          (f) =>
            (!f.kinds || f.kinds.includes(e.kind)) &&
            (!f.authors || f.authors.includes(e.pubkey)) &&
            (!f.ids || f.ids.includes(e.id)) &&
            Object.entries(f).every(
              ([k, v]) =>
                !k.startsWith('#') || e.tags.some((t) => t[0] === k.slice(1) && v.includes(t[1]))
            )
        );
        if (wanted) ws.send(JSON.stringify(['EVENT', id, e]));
      }
      ws.send(JSON.stringify(['EOSE', id]));
    });
  });
  const page = await context.newPage();
  page.on('pageerror', (e) => c.errors.push(e.message));
  return Object.assign(c, { page, context, pk });
}

const t = (page, id) => page.getByTestId(id);
const button = (page, name) => page.getByRole('button', { name, exact: true });
const plain = async (locator) => (await locator.innerText()).replace(/\s+/g, ' ').trim();
async function start(c) {
  await c.page.goto(`${BASE}/cheffy`);
  await c.page.locator('#cheffy-input, #find-recipe-input').first().waitFor({ timeout: 25000 });
  await c.page.waitForTimeout(500); // let the session settle: it clears the box
}
async function ask(c, text) {
  await c.page.locator('#cheffy-input').fill(text);
  const n = c.asked.length;
  await button(c.page, 'Ask Cheffy').click();
  await c.page.waitForFunction(() => !document.querySelector('.animate-bounce'), null);
  for (let i = 0; i < 100 && c.asked.length === n; i++) await c.page.waitForTimeout(50);
  await c.page.waitForTimeout(400);
}
/** Waits for the newest search to finish. */
async function found(c) {
  const finder = t(c.page, 'recipe-finder').last();
  await finder.waitFor();
  await finder
    .locator('[data-testid=finder-recipe], [data-testid=finder-none], [data-testid=finder-failed]')
    .first()
    .waitFor({ timeout: 40000 });
  return finder;
}
/** In the grocery window: a new list, then add. */
async function newList(c, name) {
  const dialog = c.page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Create New List' }).click({ timeout: 25000 });
  await dialog.getByLabel('List name').fill(name);
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  const add = dialog.getByRole('button', { name: /^Add \d+ Items?$/ });
  await add.waitFor();
  return add;
}
const status = (c, want) =>
  c.page.waitForSelector(`[data-testid=saved-list][data-status=${want}]`, { timeout: 40000 });
const noOffer = async (c, when) =>
  check(!(await c.page.getByText(OFFER).count()), `offer shown ${when}`);
/** Nothing floats over the offer's buttons, wherever they are on the screen. */
async function offerIsClear(c) {
  const floating = c.page.locator('.scroll-to-top-btn, .create-trigger-floating');
  for (const block of ['end', 'center', 'start']) {
    await t(c.page, 'cook-plus-offer').evaluate((el, b) => el.scrollIntoView({ block: b }), block);
    await c.page.waitForTimeout(500);
    check(!(await floating.count()), `floating buttons shown, offer at ${block}`);
    const covered = await t(c.page, 'cook-plus-offer').evaluate((el) =>
      [...el.querySelectorAll('button')].flatMap((b) => {
        const r = b.getBoundingClientRect();
        const spots = [0.1, 0.3, 0.5, 0.7, 0.9].map((x) => [r.x + r.width * x, r.y + r.height / 2]);
        return spots.every(([x, y]) => b.contains(document.elementFromPoint(x, y)))
          ? []
          : [b.textContent.trim()];
      })
    );
    // The page's own top and bottom bars can cover it at the edges, as they do anything.
    if (block === 'center') check(!covered.length, `covered: ${covered}`);
  }
}
const fits = async (c, where) => {
  const over = await c.page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth
  );
  check(over <= 0, `${where} is ${over}px too wide`);
};

let failed = 0;
const only = process.env.ONLY && new RegExp(process.env.ONLY);
async function step(name, options, run) {
  if (only && !only.test(name)) return;
  const c = await cook(options);
  const shot = (label = name) =>
    process.env.SHOTS &&
    c.page.screenshot({
      path: `${process.env.SHOTS}/${label.replace(/\W+/g, '-')}.png`,
      fullPage: true
    });
  try {
    await run(c, shot);
    check(!c.errors.length, `page errors: ${c.errors.join(' | ')}`);
    console.log(`PASS ${name}`);
  } catch (e) {
    failed += 1;
    await shot(`FAILED ${name}`);
    console.log(`FAIL ${name}\n     ${String(e.message).split('\n').slice(0, 4).join(' ')}`);
  } finally {
    await c.context.close();
  }
}

const steps = [
  [
    '1, 3, 5 a question, a recipe, a saved list, one offer',
    {},
    async (c, shot) => {
      await start(c);
      await ask(c, 'A 30-minute chicken dinner');
      await c.page.getByText('2 of 3 free messages left.', { exact: true }).waitFor();
      await noOffer(c, 'after the reply');
      await button(c.page, 'Find a recipe').click();
      const finder = await found(c);
      const rows = await finder.getByTestId('finder-recipe').allInnerTexts();
      check(/^Z Chicken and Rice\s+Has chicken\./.test(rows[0]), rows[0]);
      check(rows.length === 3 && !rows.join().includes('C Slow'), rows.join(' / '));
      check(!rows.slice(1).join().includes('Has '), rows.join(' / '));
      check(
        /doesn’t check for allergies/.test(await plain(finder.getByTestId('finder-unchecked'))),
        'no allergy note'
      );
      const see = finder.getByRole('link', { name: /^See recipe: Z Chicken/ });
      check(/^\/recipe\/naddr1/.test(await see.getAttribute('href')), 'no recipe link');
      await noOffer(c, 'with the results');
      await fits(c, 'the results');
      await shot('1 results');
      await finder.getByRole('button', { name: 'Add to groceries: Z Chicken and Rice' }).click();
      const add = await newList(c, 'Tonight');
      await fits(c, 'the grocery window');
      await shot('1 grocery window');
      await t(c.page, 'saved-list')
        .waitFor({ timeout: 100 })
        .then(
          () => check(false, 'list shown early'),
          () => {}
        );
      // Relays haven't answered yet: not saved, and no offer.
      c.saves = 'hold';
      await add.click();
      await status(c, 'saving');
      await c.page.getByText('Saving your list…').waitFor();
      check(!(await c.page.getByText('Your list is saved.').count()), 'saved too soon');
      await noOffer(c, 'while saving');
      c.saves = 'ok';
      for (let i = 0; i < 100 && !c.held.length; i++) await c.page.waitForTimeout(50);
      c.release();
      await status(c, 'saved');
      await c.page.getByText('Your list is saved.').waitFor();
      const offer = t(c.page, 'cook-plus-offer');
      await offer.waitFor();
      check((await offer.count()) === 1, 'more than one offer');
      const [list, card] = [
        await t(c.page, 'saved-list-items').boundingBox(),
        await offer.boundingBox()
      ];
      check(card.y >= list.y + list.height, 'the offer covers the list');
      await fits(c, 'the offer');
      await shot('1 saved and offer');
      await offerIsClear(c);
      const saved = c.lists();
      check(saved.length === 1 && saved[0].title === 'Tonight', JSON.stringify(saved));
      check(saved[0].items.length === 2, JSON.stringify(saved[0].items));
      await button(c.page, 'Not now').click();
      await offer.waitFor({ state: 'detached' });
      check(
        (await c.page.evaluate(() => document.activeElement?.id)) === 'saved-list-title',
        'focus lost after Not now'
      );
      await c.page.locator('.create-trigger-floating').waitFor();
      await start(c);
      await ask(c, 'A 30-minute chicken dinner');
      await button(c.page, 'Find a recipe').click();
      await (await found(c)).getByRole('button', { name: /^Add to groceries: Z/ }).click();
      await c.page
        .getByRole('dialog')
        .getByRole('button', { name: /^Tonight/ })
        .click();
      await c.page
        .getByRole('dialog')
        .getByRole('button', { name: /^Add \d+ Items?$/ })
        .click();
      await status(c, 'saved');
      await c.page.waitForTimeout(500);
      await noOffer(c, 'after Not now and a reload');
      check(c.asked.length === 2, `AI asked ${c.asked.length} times`);
      await c.page.goto(`${BASE}/my-kitchen/grocery`);
      await c.page.getByText('Tonight').first().waitFor({ timeout: 25000 });
    }
  ],
  [
    '2 Cheffy’s own recipe: its items, no heading and no made-up link',
    {},
    async (c, shot) => {
      c.replies = [OWN];
      await start(c);
      await ask(c, 'A full recipe for pad thai');
      await button(c.page, 'Add to groceries').click();
      await (await newList(c, 'Noodles')).click();
      await status(c, 'saved');
      const [list] = c.lists();
      check(
        JSON.stringify(list.items.map((i) => [i.quantity, i.name, i.origin])) ===
          JSON.stringify([
            ['8 oz', 'shrimp', 'manual'],
            ['2', 'eggs, lightly beaten', 'manual'],
            ['¼ cup', 'roasted peanuts', 'manual'],
            ['2 tablespoon', 'fish sauce', 'manual']
          ]),
        JSON.stringify(list.items)
      );
      check(!/30023|naddr|recipeId/.test(JSON.stringify(list)), JSON.stringify(list));
      check(!list.recipeLinks.length, 'recipe link');
      await fits(c, 'the recipe card');
      await shot();
    }
  ],
  [
    '4 no messages left: the search and the list work with no AI',
    { left: 0 },
    async (c, shot) => {
      await start(c);
      await t(c.page, 'messages-used').waitFor();
      check((await t(c.page, 'cook-plus-small').count()) === 1, 'no small card');
      await shot('4 messages used');
      await c.page.getByLabel('What do you want to cook?').fill('eggs in 20 minutes');
      await button(c.page, 'Find a recipe').click();
      const rows = await (await found(c)).getByTestId('finder-recipe').allInnerTexts();
      check(/^B Omelette\s+Has eggs\./.test(rows[0]), rows.join(' / '));
      await c.page.getByRole('button', { name: 'Add to groceries: B Omelette' }).click();
      await (await newList(c, 'Eggs')).click();
      await status(c, 'saved');
      await t(c.page, 'cook-plus-offer').waitFor();
      check(!(await t(c.page, 'cook-plus-small').count()), 'two Cook+ cards');
      check(!c.asked.length, 'AI asked');
      check(!c.other.some((p) => p.startsWith('/api/zappy')), c.other.join());
      await shot('4 saved');
    }
  ],
  [
    '5 an allergy earlier in the chat: no food is labelled in a later search',
    { left: 1 },
    async (c, shot) => {
      await start(c);
      await ask(c, 'My daughter has an egg allergy');
      await c.page.getByLabel('What do you want to cook?').fill('eggs in 20 minutes');
      await button(c.page, 'Find a recipe').last().click();
      const finder = await found(c);
      const all = await plain(finder);
      check(!/Has |couldn’t find a recipe with/.test(all), all);
      check(/^Looking for.*A Creamy Pasta.*B Omelette/.test(all), all);
      check(/doesn’t check for allergies/.test(all), all);
      await shot();
    }
  ],
  [
    '5 no recipe has the food: says so, on screen and to screen readers',
    {},
    async (c) => {
      await start(c);
      await ask(c, 'salmon in 30 minutes');
      await button(c.page, 'Find a recipe').click();
      const line = 'I couldn’t find a recipe with salmon. Here are some others.';
      check((await plain((await found(c)).getByTestId('finder-no-foods'))) === line, 'no line');
      const said = await c.page.locator('.sr-only[aria-live=polite]').first().textContent();
      check(said.startsWith(`${line} Found 3 recipes: `), said);
    }
  ],
  [
    '7 a cut-off reply: an error, and the count stays',
    {},
    async (c, shot) => {
      c.replies = [CUT];
      await start(c);
      await ask(c, 'A very long recipe');
      await c.page.getByText(CUT).first().waitFor();
      await c.page.getByText('3 of 3 free messages left.', { exact: true }).waitFor();
      check(!(await button(c.page, 'Add to groceries').count()), 'groceries offered');
      await shot();
    }
  ],
  [
    '8 recipes don’t load, then load on Try again',
    {},
    async (c, shot) => {
      c.noRecipes = true;
      await start(c);
      await ask(c, 'A 30-minute chicken dinner');
      await button(c.page, 'Find a recipe').click();
      const finder = await found(c);
      check(
        /^Recipes couldn’t be loaded\. Check your connection and try again\. Try again$/.test(
          await plain(finder)
        ),
        await plain(finder)
      );
      await noOffer(c, 'after a failed search');
      await shot();
      c.noRecipes = false;
      await finder.getByRole('button', { name: 'Try again' }).click();
      await finder.getByTestId('finder-recipe').first().waitFor({ timeout: 40000 });
    }
  ],
  [
    '8 the list doesn’t save: the usual message and no offer, then Try again saves it',
    { left: 0 },
    async (c, shot) => {
      await start(c);
      await c.page.getByLabel('What do you want to cook?').fill('chicken');
      await button(c.page, 'Find a recipe').click();
      await (await found(c)).getByRole('button', { name: /^Add to groceries: Z/ }).click();
      const add = await newList(c, 'Later');
      c.saves = 'refuse';
      await add.click();
      await status(c, 'failed');
      const alert = c.page.getByText("Your changes to this list aren't saved yet.");
      await alert.first().waitFor();
      check(!(await c.page.getByText('Your list is saved.').count()), 'says saved');
      await noOffer(c, 'after a failed save');
      await fits(c, 'the message');
      await shot();
      // It tries once more by itself first.
      const again = t(c.page, 'saved-list').getByRole('button', { name: 'Try again' });
      for (let i = 0; i < 200 && (await again.isDisabled()); i++) await c.page.waitForTimeout(50);
      await noOffer(c, 'after the second failed save');
      c.saves = 'ok';
      await again.click();
      await status(c, 'saved');
      await t(c.page, 'cook-plus-offer').waitFor();
    }
  ],
  ...[
    ['active', '9 a member: the new buttons, no count and no offer'],
    ['unknown', '9 membership couldn’t be checked: no offer']
  ].map(([state, name]) => [
    name,
    { state },
    async (c, shot) => {
      await start(c);
      await ask(c, 'A 30-minute chicken dinner');
      if (state === 'active')
        check(!(await c.page.getByText('free messages left').count()), 'count shown');
      await button(c.page, 'Find a recipe').click();
      await (await found(c)).getByRole('button', { name: /^Add to groceries: Z/ }).click();
      await (await newList(c, 'Mine')).click();
      await status(c, 'saved');
      await c.page.waitForTimeout(500);
      await noOffer(c, state);
      check(!(await t(c.page, 'cook-plus-small').count()), 'small card shown');
      await shot();
    }
  ]),
  [
    '10 keyboard only, on a 320px screen',
    { width: 320 },
    async (c, shot) => {
      const { page } = c;
      const focused = () =>
        page.evaluate(() => {
          const el = document.activeElement;
          return (el?.getAttribute('aria-label') || el?.textContent || '')
            .replace(/\s+/g, ' ')
            .trim();
        });
      const tabTo = async (re, back) => {
        for (let i = 0; i < 150; i++) {
          if (re.test(await focused())) return;
          await page.keyboard.press(back ? BACK : TAB);
        }
        throw new Error(`Tab never reached ${re}`);
      };
      const inDialog = () =>
        page.evaluate(() => !!document.activeElement?.closest('dialog, [role=dialog]'));
      const said = () => page.locator('.sr-only[aria-live=polite]').first().textContent();
      await start(c);
      await page.locator('#cheffy-input').focus();
      await page.keyboard.type('A 30-minute chicken dinner');
      await tabTo(/^Ask Cheffy$/);
      await page.keyboard.press('Enter');
      await button(page, 'Find a recipe').waitFor();
      check((await said()) === 'Cheffy replied.', await said());
      await page.locator('#cheffy-input').focus();
      await tabTo(/^Find a recipe$/, true);
      await page.keyboard.press('Enter');
      await found(c);
      check(/^Found 3 recipes: Z Chicken and Rice, /.test(await said()), await said());
      await fits(c, 'the results at 320px');
      await tabTo(/^Add to groceries: Z Chicken/);
      await page.keyboard.press('Enter');
      await page.getByRole('dialog').waitFor();
      check(await inDialog(), 'focus not in the window');
      await page.keyboard.press('Escape');
      await page.getByRole('dialog').waitFor({ state: 'detached' });
      check(/^Add to groceries: Z/.test(await focused()), `Escape left: ${await focused()}`);
      await page.keyboard.press('Enter');
      await page.getByRole('button', { name: 'Create New List' }).waitFor();
      for (let i = 0; i < 12; i++) {
        await page.keyboard.press(i % 3 ? TAB : BACK);
        check(await inDialog(), `Tab ${i} left the window`);
      }
      await tabTo(/^Create New List$/);
      await page.keyboard.press('Enter');
      await tabTo(/^List name$/);
      await page.keyboard.type('Keys');
      await page.keyboard.press('Enter');
      await page.getByRole('button', { name: /^Add 2 Items$/ }).waitFor();
      check(await inDialog(), 'focus lost after creating a list');
      await fits(c, 'the grocery window at 320px');
      await shot('10 window 320');
      await tabTo(/^Add 2 Items$/);
      await page.keyboard.press('Enter');
      await status(c, 'saved');
      check((await focused()) === 'Keys', `after adding: ${await focused()}`);
      check(
        (await t(page, 'saved-list').getByRole('status').first().innerText()) ===
          'Your list is saved.',
        'saving not announced'
      );
      await fits(c, 'the offer at 320px');
      await shot('10 offer 320');
      await offerIsClear(c);
      await tabTo(/^Not now$/);
      await page.keyboard.press('Enter');
      await t(page, 'cook-plus-offer').waitFor({ state: 'detached' });
      check((await focused()) === 'Keys', `after Not now: ${await focused()}`);
    }
  ],
  [
    'a recipe page: the same grocery window, by keyboard',
    {},
    async (c, shot) => {
      const { page } = c;
      const address = { kind: 30023, pubkey: authorPk, identifier: 'z-chicken' };
      await page.goto(`${BASE}/recipe/${nip19.naddrEncode(address)}`);
      await page.getByRole('button', { name: 'Recipe options' }).click({ timeout: 25000 });
      const item = page.getByRole('button', { name: 'Add to Grocery List' });
      await item.focus();
      await page.keyboard.press('Enter');
      const dialog = page.getByRole('dialog', { name: 'Add to Grocery List' });
      await dialog.waitFor();
      await dialog.getByRole('button', { name: 'Create New List' }).waitFor();
      const inDialog = () =>
        page.evaluate(() => !!document.activeElement?.closest('dialog, [role=dialog]'));
      check(await inDialog(), 'focus not in the window');
      for (let i = 0; i < 9; i++) {
        await page.keyboard.press(i % 3 ? TAB : BACK);
        check(await inDialog(), `Tab ${i} left the window`);
      }
      await shot();
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
    }
  ],
  [
    '11 switch off: the page as it was',
    { off: true },
    async (c, shot) => {
      c.replies = [OWN];
      await start(c);
      await c.page.getByText(/3 of 3\s+free messages left\. Cook\+ keeps/).waitFor();
      await ask(c, 'A full recipe for pad thai');
      await c.page.getByText('Shrimp Pad Thai').first().waitFor();
      check(!(await c.page.getByRole('button', { name: /Find a recipe/ }).count()), 'button');
      check(!(await c.page.getByRole('button', { name: /Add to groceries/ }).count()), 'groceries');
      await shot();
    }
  ],
  [
    '11 switch off, no messages left: the old Cook+ card',
    { off: true, left: 0 },
    async (c) => {
      await c.page.goto(`${BASE}/cheffy`);
      await c.page.getByText('Keep cooking with Cheffy').waitFor({ timeout: 25000 });
      check(!(await c.page.locator('#find-recipe-input').count()), 'search shown');
    }
  ]
];

// Three at a time: each has its own browser context, account and relays.
const queue = [...steps];
await Promise.all(
  [1, 2, 3].map(async () => {
    while (queue.length) await step(...queue.shift());
  })
);
await browser.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
