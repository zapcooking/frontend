// Browser check: a new recipe never replaces an old one (#715), and an edit always does.
// Also: a # in a step never hides or loses the steps after it (#1133), and sections the
// app has no field for stay where they were (#1137). And an edit keeps the date a recipe
// first came out and the page it was imported from. And names of parts, such as "For the
// sauce", are headings that stay where they were.
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/recipe-address/demo.mjs
//   # another host: QA_URL=https://…   Safari's engine: BROWSER=webkit
//
// And sharing asks for the author's zap.cooking name only when the share window opens.
//
// Two cooks made for the run. Every relay and API is faked, so nothing is published.
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { goTo } from '../lib/goTo.mjs';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const cook = () => {
  const secret = generateSecretKey();
  return { secret, pubkey: getPublicKey(secret) };
};
const alice = cook();
const bob = cook();
const browser = await playwright[process.env.BROWSER || 'chromium'].launch({
  executablePath: process.env.CHROME_PATH || undefined
});
let failed = 0;

const CONTENT =
  '## Details\n\n- ⏲️ Prep time: 5 min\n- 🍳 Cook time: 10 min\n- 🍽️ Servings: 2\n\n## Ingredients\n\n- 2 plums\n- 1 egg\n\n## Directions\n\n1. Stir.\n2. Bake.\n';
const HASH_STEPS = ['Mix.', 'Coil fold #1: rest.', 'Coil fold #2: rest.', 'Bake.'];
const HASH_CONTENT = CONTENT.replace(
  '1. Stir.\n2. Bake.\n',
  HASH_STEPS.map((step, i) => `${i + 1}. ${step}\n`).join('')
);
const published = (who, d, title, nameTag, content = CONTENT) =>
  finalizeEvent(
    {
      kind: 30023,
      created_at: Math.floor(Date.now() / 1000) - 500,
      tags: [
        ['d', d],
        ['title', title],
        ['t', 'zapcooking'],
        ['t', `zapcooking-${nameTag}`],
        ['image', 'https://image.example/cake.jpg'],
        ['t', 'zapcooking-vegan'],
        ['t', 'zapcooking-qa-special']
      ],
      content
    },
    who.secret
  );
const tag = (e, name) => e.tags.find((t) => t[0] === name)?.[1];
const link = (e) => nip19.naddrEncode({ kind: 30023, pubkey: e.pubkey, identifier: tag(e, 'd') });
const matches = (e, f) =>
  (!f.kinds || f.kinds.includes(e.kind)) &&
  (!f.authors || f.authors.includes(e.pubkey)) &&
  (!f.ids || f.ids.includes(e.id)) &&
  Object.entries(f).every(
    ([k, v]) => k[0] !== '#' || e.tags.some((t) => `#${t[0]}` === k && v.includes(t[1]))
  );

/** A browser signed in as Alice, with relays that keep one recipe per address, as real ones do. */
async function device(recipes) {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 1280, height: 900 }
  });
  context.setDefaultTimeout(20000);
  const d = { context, recipes: [...recipes], refusing: false };
  await context.exposeFunction('__sign', (event) => finalizeEvent(event, alice.secret));
  await context.addInitScript((pubkey) => {
    localStorage.setItem('nostrcooking_loggedInPublicKey', pubkey);
    localStorage.setItem('nostrcooking_authMethod', 'nip07');
    window.nostr = {
      getPublicKey: async () => pubkey,
      signEvent: ({ kind, created_at, tags, content }) =>
        window.__sign({ kind, created_at, tags, content })
    };
  }, alice.pubkey);
  await context.route('**/api/**', (route) => route.fulfill({ status: 503, json: {} }));
  await context.route('https://image.example/**', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg"/>'
    })
  );
  await context.route('**/qa-blank', (route) =>
    route.fulfill({ contentType: 'text/html', body: 'blank' })
  );
  await context.routeWebSocket(/.*/, (ws) => {
    ws.onMessage((raw) => {
      const [type, body, ...filters] = JSON.parse(String(raw));
      if (type === 'REQ') {
        for (const e of d.recipes)
          if (filters.some((f) => matches(e, f))) ws.send(JSON.stringify(['EVENT', body, e]));
        ws.send(JSON.stringify(['EOSE', body]));
      }
      if (type !== 'EVENT') return;
      const refuse = body.kind === 30023 && d.refusing;
      if (body.kind === 30023 && !refuse) {
        const same = (e) => e.pubkey === body.pubkey && tag(e, 'd') === tag(body, 'd');
        const old = d.recipes.find(same);
        if (!old || old.created_at <= body.created_at)
          d.recipes = [...d.recipes.filter((e) => !same(e)), body];
      }
      ws.send(JSON.stringify(['OK', body.id, !refuse, refuse ? 'error: not now' : '']));
    });
  });
  d.page = await context.newPage();
  return d;
}

async function until(done, what, ms = 25000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`never happened: ${what}`);
}
const equal = (got, want, what) => {
  if (JSON.stringify(got) !== JSON.stringify(want))
    throw new Error(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};

const draftKey = `zapcooking_recipe_drafts:${alice.pubkey}`;
const drafts = (d) =>
  d.page.evaluate((key) => JSON.parse(localStorage.getItem(key) || '[]'), draftKey);
const draft = (id, title, extra = {}) => ({
  id,
  title,
  images: ['https://image.example/cake.jpg'],
  tags: [{ title: 'Vegan' }],
  summary: '',
  chefsnotes: '',
  preptime: '5 min',
  cooktime: '10 min',
  servings: '2',
  ingredients: ['2 plums'],
  directions: ['Stir.'],
  additionalMarkdown: '',
  createdAt: 1,
  updatedAt: 1,
  ...extra
});
/** Open these drafts' first one in the editor. */
async function openDraft(d, ...list) {
  await goTo(d.page, `${BASE}/qa-blank`);
  await d.page.evaluate(
    ([key, value]) => localStorage.setItem(key, value),
    [draftKey, JSON.stringify(list)]
  );
  await goTo(d.page, `${BASE}/create?draft=${list[0].id}`);
  await titled(d, list[0].title);
}
const titleBox = (d) => d.page.getByPlaceholder('Title', { exact: true });
const titled = (d, title) =>
  until(
    async () => (await titleBox(d).count()) && (await titleBox(d).inputValue()) === title,
    `the editor showing "${title}"`
  );
const publish = (d) => d.page.getByRole('button', { name: 'Publish Recipe' }).click();
const done = (d) => d.page.getByText('Recipe Published!').waitFor();
const waiting = (d) => d.page.getByText('Publish queued.').first().waitFor();
/** Follow a link inside the running app. */
const visit = (d, path) =>
  d.page.evaluate((href) => {
    const a = document.createElement('a');
    a.href = href;
    document.body.append(a);
    a.click();
    a.remove();
  }, path);
/** Alice's recipes on the relays, as "title". */
const titles = (d, who = alice) =>
  d.recipes
    .filter((e) => e.pubkey === who.pubkey)
    .map((e) => tag(e, 'title'))
    .sort();
const categories = (d, title) => {
  const e = d.recipes.find((r) => tag(r, 'title') === title && r.pubkey === alice.pubkey);
  const [, name, ...rest] = e.tags.filter((t) => t[0] === 't').map((t) => t[1]);
  equal(name, `zapcooking-${tag(e, 'd')}`, 'its name tag');
  return rest.sort();
};
/** Open a recipe and pick something from its menu. */
async function pick(d, recipe, label) {
  await goTo(d.page, `${BASE}/recipe/${link(recipe)}`);
  await d.page
    .getByRole('heading', { name: tag(recipe, 'title'), exact: true })
    .first()
    .waitFor();
  await until(async () => {
    const item = d.page.getByText(label, { exact: true });
    if (!(await item.isVisible()))
      await d.page
        .getByRole('button', { name: /more|options|actions/i })
        .first()
        .click();
    return item.click({ timeout: 2000 }).then(
      () => true,
      () => false
    );
  }, `"${label}" in the menu`);
}
async function edit(d, recipe) {
  await pick(d, recipe, 'Edit Recipe');
  await d.page.waitForURL('**/create?draft=*');
  await titled(d, tag(recipe, 'title'));
}

const folds = published(alice, 'folds', 'Folds', 'folds', HASH_CONTENT);
const twoLists = published(
  alice,
  'two-lists',
  'Two Lists',
  'two-lists',
  CONTENT.replace('## Directions', '## Ingredients for the sauce\n\n- 1 cup milk\n\n## Directions')
);
const NOTES_CONTENT =
  `# Notes Cake\n\n${CONTENT}`
    .replace('- 🍽️', '- ⏱️ Total time: 15 min\n- 🍽️')
    .replace('## Ingredients', '## Storage\n\nTwo days.\n\n## Ingredients') +
  '\n## Notes\n\nFirst line.\n\n  - kept *as is*\n';
const notesCake = published(alice, 'notes-cake', 'Notes Cake', 'notes-cake', NOTES_CONTENT);
const NAMED_CONTENT = CONTENT.replace(
  '- 1 egg\n',
  '### For the sauce\n- #10 can of milk\n'
).replace(
  '1. Stir.\n2. Bake.\n',
  '### For the cake\n1. Stir.\n2. Coil fold #1.\n### For the sauce\n3. Whisk.\n'
);
const named = (who) => published(who, 'named', 'Named Cake', 'named', NAMED_CONTENT);
/** A recipe's list as the page shows it: names, then the lines under them. */
const shownList = (d, title) =>
  d.page
    .getByRole('heading', { name: title, level: 2, exact: true })
    .locator('xpath=ancestor::div[.//li][1]')
    .evaluate((section) =>
      [...section.querySelectorAll('h3, li')].map(
        (el) => (el.tagName === 'H3' ? '# ' : '') + el.textContent.replace(/\s+/g, ' ').trim()
      )
    );
const stepsIn = (e) => [...e.content.matchAll(/^\d+\. (.+)$/gm)].map((m) => m[1]);
/** With SHOTS=folder: phone and desktop width, on a tall screen, because the app scrolls inside. */
async function pictures(d, name) {
  if (!process.env.SHOTS) return;
  const before = d.page.viewportSize();
  for (const [size, width, height] of [
    ['phone', 375, 2400],
    ['desktop', 1280, 2300]
  ]) {
    await d.page.setViewportSize({ width, height });
    await d.page.screenshot({ path: `${process.env.SHOTS}/${name}-${size}.png` });
  }
  await d.page.setViewportSize(before);
}
/** Every line from the ingredients on. */
const listsIn = (e) =>
  e.content
    .slice(e.content.indexOf('## Ingredients'))
    .split('\n')
    .filter((line) => line.trim());
const soup = published(alice, 'soup', 'Soup', 'soup');
const ORIGIN = [
  ['r', 'https://made-up.blog/plum-cake/'],
  ['published_at', '1425463200']
];
const imported = (who, d = 'plum', title = 'Plum Cake') => {
  const { kind, created_at, tags, content } = published(who, d, title, d);
  return finalizeEvent({ kind, created_at, tags: [...tags, ...ORIGIN], content }, who.secret);
};
const origin = (e) => e.tags.filter(([name]) => name === 'r' || name === 'published_at');
/** The same draft in another tab. */
async function openTab(d, id, title) {
  const tab = { ...d, page: await d.context.newPage() };
  await goTo(tab.page, `${BASE}/create?draft=${id}`);
  await titled(tab, title);
  return tab;
}

const steps = [
  [
    'relays refuse until the queue gives up: the page says so, and the draft stays',
    [],
    async (d) => {
      await openDraft(d, draft('draft_1', 'Soup'));
      d.refusing = true;
      await publish(d);
      await waiting(d);
      await d.page
        .getByText("We couldn't confirm that your recipe was sent. It's saved in your drafts.")
        .waitFor({ timeout: 60000 });
      equal((await drafts(d)).length, 1, 'drafts');
      d.refusing = false;
      await publish(d);
      await done(d);
      equal(titles(d), ['Soup'], 'recipes');
    }
  ],
  [
    'one draft open in two tabs, saved before drafts had addresses, published in both: one recipe',
    [],
    async (d) => {
      await openDraft(d, draft('draft_1', 'Soup'));
      const two = await openTab(d, 'draft_1', 'Soup');
      await publish(d);
      await done(d);
      await publish(two);
      await done(two);
      equal(titles(d), ['Soup'], 'recipes');
    }
  ],
  [
    'waiting to be sent in one tab, changed in another that was open before: one recipe',
    [],
    async (d) => {
      await openDraft(d, draft('draft_1', 'Soup'));
      const two = await openTab(d, 'draft_1', 'Soup');
      d.refusing = true;
      await titleBox(two).fill('Leek Soup');
      await publish(d);
      await waiting(d);
      // Offline, it isn't tried again, so it can't run out of tries first.
      await d.context.setOffline(true);
      await until(async () => (await drafts(d))[0]?.title === 'Leek Soup', 'the other tab saving');
      d.refusing = false;
      await d.context.setOffline(false);
      await until(() => d.recipes.length === 1, 'the first version being sent', 60000);
      await two.page.reload();
      await titled(two, 'Leek Soup');
      await publish(two);
      await done(two);
      equal(titles(d), ['Leek Soup'], 'recipes');
    }
  ],
  [
    'a new recipe with the same title as an old one: both stay',
    [soup],
    async (d) => {
      await openDraft(d, draft('draft_1', 'Soup'));
      await publish(d);
      await done(d);
      equal(titles(d), ['Soup', 'Soup'], 'recipes');
      equal(await drafts(d), [], 'drafts left');
      await d.page.getByRole('link', { name: 'View Recipe' }).click();
      await d.page.getByRole('heading', { name: 'Soup', exact: true }).first().waitFor();
    }
  ],
  ...[
    ['an ordinary recipe', soup],
    [
      'one whose title has a colon',
      published(alice, 'pasta-quick', 'Pasta: Quick', 'pasta:-quick')
    ],
    [
      "one whose address isn't from its title",
      published(alice, 'https://x.example/a:b', 'Cake', 'cake')
    ]
  ].map(([what, recipe]) => [
    `editing ${what}, title and all, replaces it and keeps its categories`,
    [recipe],
    async (d) => {
      await edit(d, recipe);
      await titleBox(d).fill('Something Else');
      await publish(d);
      await done(d);
      equal(titles(d), ['Something Else'], 'recipes');
      equal(tag(d.recipes[0], 'd'), tag(recipe, 'd'), 'its address');
      equal(
        categories(d, 'Something Else'),
        ['zapcooking-qa-special', 'zapcooking-vegan'],
        'categories'
      );
      equal(await drafts(d), [], 'drafts left');
    }
  ]),
  [
    "forking another cook's recipe leaves mine with the same address alone",
    [soup, published(bob, 'soup', 'Bob Soup', 'soup')],
    async (d) => {
      await goTo(d.page, `${BASE}/fork/${link(d.recipes[1])}`);
      await titled(d, 'Bob Soup');
      await publishFork(d);
      equal(titles(d), ['Bob Soup', 'Soup'], 'recipes');
      equal(titles(d, bob), ['Bob Soup'], "Bob's recipes");
    }
  ],
  [
    'forking my own recipe replaces it',
    [soup],
    async (d) => {
      await goTo(d.page, `${BASE}/fork/${link(soup)}`);
      await titled(d, 'Soup');
      await titleBox(d).fill('Leek Soup');
      await publishFork(d);
      equal(titles(d), ['Leek Soup'], 'recipes');
    }
  ],
  [
    'a # in a step: the recipe page shows every step',
    [folds],
    async (d) => {
      await goTo(d.page, `${BASE}/recipe/${link(folds)}`);
      for (const step of HASH_STEPS)
        await d.page.getByText(step, { exact: true }).first().waitFor();
    }
  ],
  [
    'a # in a step: Edit Recipe keeps every step',
    [folds],
    async (d) => {
      await edit(d, folds);
      await titleBox(d).fill('New Folds');
      await publish(d);
      await done(d);
      equal(titles(d), ['New Folds'], 'recipes');
      equal(stepsIn(d.recipes[0]), HASH_STEPS, 'steps');
    }
  ],
  [
    'a # in a step: the fork page keeps every step',
    [folds],
    async (d) => {
      await goTo(d.page, `${BASE}/fork/${link(folds)}`);
      await titled(d, 'Folds');
      await titleBox(d).fill('New Folds');
      await publishFork(d);
      equal(titles(d), ['New Folds'], 'recipes');
      equal(stepsIn(d.recipes[0]), HASH_STEPS, 'steps');
    }
  ],
  ...['Edit Recipe', 'the fork page'].map((how) => [
    `a second list of ingredients: ${how} keeps it`,
    [twoLists],
    async (d) => {
      if (how === 'Edit Recipe') {
        await edit(d, twoLists);
        await titleBox(d).fill('New Lists');
        await publish(d);
        await done(d);
      } else {
        await goTo(d.page, `${BASE}/fork/${link(twoLists)}`);
        await titled(d, 'Two Lists');
        await titleBox(d).fill('New Lists');
        await publishFork(d);
      }
      equal(titles(d), ['New Lists'], 'recipes');
      equal(
        d.recipes[0].content.match(/^(- [^⏲🍳🍽\n]+|#+ Ing.+)$/gmu),
        ['## Ingredients', '- 2 plums', '- 1 egg', '### Ingredients for the sauce', '- 1 cup milk'],
        'ingredients'
      );
    }
  ]),
  ...[
    ['with a zap.cooking name', { name: 'bob' }, 'https://zap.cooking/bob/stew'],
    ['without one', { name: null }, 'https://zap.cooking/s/abc123'],
    ['whose name is refused', null, 'https://zap.cooking/s/abc123']
  ].map(([what, answer, want]) => [
    `sharing a recipe by a cook ${what}`,
    [published(bob, 'stew', 'Stew', 'stew')],
    async (d) => {
      let asked = 0;
      await d.page.route('**/api/nip05/name?*', (route) => {
        asked += 1;
        return route.fulfill(answer ? { json: answer } : { status: 429, json: {} });
      });
      await d.page.route('**/api/shorten', (route) =>
        route.fulfill({
          json: { success: true, shortCode: 'abc123', shortUrl: 'https://zap.cooking/s/abc123' }
        })
      );
      await goTo(d.page, `${BASE}/recipe/${link(d.recipes[0])}`);
      await d.page.getByRole('heading', { name: 'Stew', exact: true }).first().waitFor();
      await d.page.waitForTimeout(3000);
      equal(asked, 0, 'lookups before sharing');
      await pick(d, d.recipes[0], 'Share');
      await until(
        () =>
          d.page
            .locator(`input[readonly]`)
            .evaluateAll((all, v) => all.some((i) => i.value === v), want),
        `the link ${want}`
      );
      equal(asked, 1, 'lookups after sharing');
    }
  ]),
  ...['Edit Recipe', 'Edit Recipe, after a reload,', 'the fork page'].map((how) => [
    `sections the app doesn't know: ${how} keeps them`,
    [notesCake],
    async (d) => {
      if (how === 'the fork page') {
        await d.page.goto(`${BASE}/fork/${link(notesCake)}`);
        await titled(d, 'Notes Cake');
        await titleBox(d).fill('New Cake');
        await publishFork(d);
      } else {
        await edit(d, notesCake);
        await titleBox(d).fill('New Cake');
        if (how !== 'Edit Recipe') {
          await until(async () => (await drafts(d))[0]?.title === 'New Cake', 'the draft saving');
          await d.page.reload();
          await titled(d, 'New Cake');
        }
        await publish(d);
        await done(d);
      }
      equal(titles(d), ['New Cake'], 'recipes');
      const plain = (text) => text.trim().replace(/\n+/g, '\n');
      equal(plain(d.recipes[0].content), plain(NOTES_CONTENT), 'the recipe');
    }
  ]),
  ...['Edit Recipe', 'Edit Recipe, after a reload,', 'the fork page'].map((how) => [
    `an imported recipe: ${how} keeps its first date and original link`,
    [imported(alice)],
    async (d) => {
      const [recipe] = d.recipes;
      if (how === 'the fork page') {
        await goTo(d.page, `${BASE}/fork/${link(recipe)}`);
        await titled(d, 'Plum Cake');
        await titleBox(d).fill('New Cake');
        await publishFork(d);
      } else {
        await edit(d, recipe);
        await titleBox(d).fill('New Cake');
        if (how !== 'Edit Recipe') {
          await until(async () => (await drafts(d))[0]?.title === 'New Cake', 'the draft saving');
          await d.page.reload();
          await titled(d, 'New Cake');
        }
        await publish(d);
        await done(d);
      }
      equal(titles(d), ['New Cake'], 'recipes');
      equal(origin(d.recipes[0]), ORIGIN, 'where it came from');
    }
  ]),
  ...['Edit Recipe', 'Edit Recipe, after a reload,'].map((how) => [
    `two published recipes from the same link: ${how} still saves one of them`,
    [imported(alice), imported(alice, 'plum-2', 'Second Cake')],
    async (d) => {
      await edit(d, d.recipes[0]);
      await titleBox(d).fill('New Cake');
      if (how !== 'Edit Recipe') {
        await until(async () => (await drafts(d))[0]?.title === 'New Cake', 'the draft saving');
        await d.page.reload();
        await titled(d, 'New Cake');
      }
      await publish(d);
      await done(d);
      equal(titles(d), ['New Cake', 'Second Cake'], 'recipes');
    }
  ]),
  [
    'a new recipe from a link that was published before is stopped, and the draft stays',
    [imported(alice)],
    async (d) => {
      await openDraft(d, draft('draft_1', 'Plum Cake Again', { sourceUrl: ORIGIN[0][1] }));
      await publish(d);
      await d.page.getByText('You have already published a recipe from this link').waitFor();
      equal(titles(d), ['Plum Cake'], 'recipes');
      equal((await drafts(d)).length, 1, 'drafts');
    }
  ],
  [
    "forking another cook's imported recipe: the copy has its own date and no original link",
    [imported(bob)],
    async (d) => {
      await goTo(d.page, `${BASE}/fork/${link(d.recipes[0])}`);
      await titled(d, 'Plum Cake');
      await publishFork(d);
      equal(origin(d.recipes.find((e) => e.pubkey === alice.pubkey)), [], 'where it came from');
    }
  ],
  [
    'an imported recipe, then "Start fresh" and another: that one has no date or link',
    [],
    async (d) => {
      const from = { sourceUrl: ORIGIN[0][1], publishedAt: Number(ORIGIN[1][1]) };
      await openDraft(d, draft('draft_1', 'Plum Cake', from), draft('draft_2', 'Stew'));
      await d.page.getByRole('button', { name: 'Start fresh' }).click();
      await titled(d, '');
      await visit(d, '/create?draft=draft_2');
      await titled(d, 'Stew');
      await publish(d);
      await done(d);
      equal(origin(d.recipes[0]), [], 'where it came from');
    }
  ],
  [
    'names such as "For the sauce" are headings, not steps or ingredients, on a phone too',
    [named(alice)],
    async (d) => {
      await d.page.setViewportSize({ width: 375, height: 800 });
      await goTo(d.page, `${BASE}/recipe/${link(d.recipes[0])}`);
      await d.page.getByRole('heading', { name: 'For the cake', level: 3 }).waitFor();
      equal(
        await shownList(d, 'Ingredients'),
        ['2 plums', '# For the sauce', '#10 can of milk'],
        'ingredients'
      );
      equal(
        await shownList(d, 'Directions'),
        ['# For the cake', '1. Stir.', '2. Coil fold #1.', '# For the sauce', '3. Whisk.'],
        'steps'
      );
      const last = d.page.getByRole('button', { name: /Whisk\.$/ });
      await last.focus();
      await d.page.keyboard.press('Enter');
      equal(await last.getAttribute('aria-pressed'), 'true', 'the last step checked');
      equal(
        await d.page.locator('li button[aria-pressed=true]').count(),
        1,
        'how many are checked'
      );
      equal(
        await d.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
        'fits the screen'
      );
      await pictures(d, 'named');
    }
  ],
  [
    'names such as "For the sauce" are headings on paper, and step numbers carry on',
    [named(alice)],
    async (d) => {
      // Keeps the printed version on the page: the app removes it after printing.
      await d.page.addInitScript(() => {
        window.print = () => {
          const printed = document.getElementById('print-recipe').cloneNode(true);
          printed.id = 'printed';
          document.body.append(printed);
        };
      });
      await pick(d, d.recipes[0], 'Print');
      await d.page.getByRole('button', { name: 'Print Recipe' }).last().click();
      const printed = d.page.locator('#printed');
      await printed.waitFor({ state: 'attached' });
      equal(
        await printed.locator('.print-phase-title').allTextContents(),
        ['For the cake', 'For the sauce'],
        'names'
      );
      equal(
        await printed.locator('ol').evaluateAll((lists) => lists.map((l) => l.start)),
        [1, 3],
        'first step numbers'
      );
      const text = await printed.textContent();
      if (text.includes('###')) throw new Error('### was printed');
      await printed.evaluate((el) => {
        el.id = 'print-recipe';
        document.body.replaceChildren(el);
      });
      await d.page.emulateMedia({ media: 'print' });
      equal(
        await d.page
          .locator('.print-section')
          .locator('h2, h3, .print-phase-title')
          .evaluateAll((all) =>
            all.map((el) => [el.textContent, Math.round(parseFloat(getComputedStyle(el).fontSize))])
          ),
        [
          ['Ingredients', 19],
          ['For the sauce', 16],
          ['Directions', 19],
          ['For the cake', 16],
          ['For the sauce', 16]
        ],
        'sizes of the headings'
      );
      await pictures(d, 'named-print');
    }
  ],
  [
    'names such as "For the sauce" stay in their places after Edit Recipe',
    [named(alice)],
    async (d) => {
      const before = d.recipes[0];
      await edit(d, before);
      const rows = d.page.locator('li[draggable=true]');
      await until(
        async () =>
          (await rows.count()) === 8 &&
          (await rows.evaluateAll((all) => all.every((row) => row.offsetHeight > 40))),
        'every ingredient and step open'
      );
      await pictures(d, 'named-edit');
      await publish(d);
      await done(d);
      equal(listsIn(d.recipes[0]), listsIn(before), 'ingredients and steps');
    }
  ],
  [
    'names such as "For the sauce" stay in their places in a fork',
    [named(bob)],
    async (d) => {
      const [before] = d.recipes;
      await goTo(d.page, `${BASE}/fork/${link(before)}`);
      await titled(d, 'Named Cake');
      await publishFork(d);
      const mine = d.recipes.find((e) => e.pubkey === alice.pubkey);
      equal(listsIn(mine), listsIn(before), 'ingredients and steps');
    }
  ],
  [
    "forking another cook's recipe leaves out the sections the form can't show",
    [published(bob, 'notes-cake', 'Notes Cake', 'notes-cake', NOTES_CONTENT)],
    async (d) => {
      await d.page.goto(`${BASE}/fork/${link(d.recipes[0])}`);
      await titled(d, 'Notes Cake');
      await publishFork(d);
      const mine = d.recipes.find((e) => e.pubkey === alice.pubkey);
      equal(stepsIn(mine), ['Stir.', 'Bake.'], 'steps');
      for (const text of ['# Notes Cake', 'Storage', 'Two days.', 'First line.'])
        if (mine.content.includes(text)) throw new Error(`"${text}" came along`);
    }
  ],
  [
    'not sent yet: the draft stays, then goes once it has been sent',
    [],
    async (d) => {
      d.refusing = true;
      await openDraft(d, draft('draft_1', 'Soup'));
      await publish(d);
      await waiting(d);
      equal((await drafts(d)).length, 1, 'drafts while waiting');
      if (await d.page.getByText('Recipe Published!').count())
        throw new Error('said it was published');
      if (process.env.SHOTS) await d.page.screenshot({ path: `${process.env.SHOTS}/waiting.png` });
      d.refusing = false;
      await done(d);
      equal(titles(d), ['Soup'], 'recipes');
      equal(await drafts(d), [], 'drafts left');
    }
  ],
  [
    'not sent, then published again under another title: one recipe',
    [],
    async (d) => {
      d.refusing = true;
      await openDraft(d, draft('draft_1', 'Soup'));
      await publish(d);
      await waiting(d);
      await titleBox(d).fill('Leek Soup');
      await d.page.waitForTimeout(1100); // relays go by whole seconds
      d.refusing = false;
      await publish(d);
      await done(d);
      await d.page.waitForTimeout(8000); // the first one is tried again too
      equal(titles(d), ['Leek Soup'], 'recipes');
    }
  ],
  [
    'not sent, then changed: the changes are kept as a draft of that recipe',
    [],
    async (d) => {
      d.refusing = true;
      await openDraft(d, draft('draft_1', 'Soup'));
      await publish(d);
      await waiting(d);
      await titleBox(d).fill('Leek Soup');
      await until(async () => (await drafts(d))[0]?.title === 'Leek Soup', 'the change saved');
      d.refusing = false;
      await until(() => titles(d).length === 1, 'the first version sent');
      await d.page.waitForTimeout(1500);
      equal(
        (await drafts(d)).map((x) => [x.title, x.address]),
        [['Leek Soup', `30023:${alice.pubkey}:${tag(d.recipes[0], 'd')}`]],
        'drafts'
      );
      if (await d.page.getByText('Recipe Published!').count())
        throw new Error('the changes left the screen');
      await publish(d);
      await done(d);
      equal(titles(d), ['Leek Soup'], 'recipes');
    }
  ],
  [
    'not sent, then "Start fresh" and another recipe: both are published',
    [],
    async (d) => {
      d.refusing = true;
      await openDraft(d, draft('draft_1', 'Soup'), draft('draft_2', 'Stew'));
      await publish(d);
      await waiting(d);
      await d.page.getByRole('button', { name: 'Start fresh' }).click();
      await titled(d, '');
      await visit(d, '/create?draft=draft_2');
      await titled(d, 'Stew');
      if (!d.page.url().endsWith('?draft=draft_2')) throw new Error(`at ${d.page.url()}`);
      d.refusing = false;
      await publish(d);
      await done(d);
      await until(() => titles(d).length === 2, 'both published');
      equal(titles(d), ['Soup', 'Stew'], 'recipes');
      await until(async () => !(await drafts(d)).length, 'both drafts gone');
    }
  ],
  [
    'after publishing, "create" opens an empty page, and that recipe is a new one',
    [],
    async (d) => {
      await openDraft(d, draft('draft_1', 'Soup'));
      await publish(d);
      await done(d);
      await visit(d, '/create');
      await titled(d, '');
    }
  ],
  [
    "a draft of another account's recipe is published as a new one",
    [soup],
    async (d) => {
      await openDraft(d, draft('draft_1', 'Bread', { address: `30023:${bob.pubkey}:soup` }));
      await publish(d);
      await done(d);
      equal(titles(d), ['Bread', 'Soup'], 'recipes');
    }
  ],
  [
    'an imported recipe, not sent and then published again after a reload: one recipe',
    [soup],
    async (d) => {
      const recipe = {
        ...draft('', 'Soup'),
        tags: ['Vegan'],
        imageUrls: ['https://image.example/cake.jpg']
      };
      await goTo(d.page, `${BASE}/qa-blank`);
      await d.page.evaluate(
        (r) =>
          sessionStorage.setItem(
            'zapcooking:anon-import-handoff',
            JSON.stringify({ recipe: r, sourceUrl: 'https://x.example/soup', at: Date.now() })
          ),
        recipe
      );
      const go = () => d.page.getByRole('button', { name: /publish/i }).first();
      await goTo(d.page, `${BASE}/souschef`);
      d.refusing = true;
      await go().click();
      await waiting(d);
      await d.page.reload();
      await go().waitFor();
      d.refusing = false;
      await go().click();
      await d.page.waitForURL('**/recipe/naddr1*');
      await d.page.waitForTimeout(8000);
      equal(titles(d), ['Soup', 'Soup'], 'recipes');
    }
  ]
];
async function publishFork(d) {
  await d.page.locator('form button[type=submit]').last().click();
  await d.page.waitForURL('**/recipe/naddr1*');
}

const only = process.env.ONLY;
await Promise.all(
  Array.from({ length: 3 }, async () => {
    for (let next; (next = steps.shift());) {
      const [name, recipes, run] = next;
      if (only && !name.includes(only)) continue;
      const d = await device(recipes);
      try {
        await run(d);
        console.log(`PASS ${name}`);
      } catch (e) {
        failed += 1;
        console.log(`FAIL ${name}\n     ${String(e.message).split('\n')[0]}`);
        if (process.env.SHOTS)
          await d.page.screenshot({
            path: `${process.env.SHOTS}/${name.replace(/\W+/g, '-')}.png`
          });
      } finally {
        await d.context.close();
      }
    }
  })
);
await browser.close();
process.exit(failed ? 1 : 0);
