// Browser check: recipes and articles that only our own relay (feed.zap.cooking) has
// open from their link, signed out, and deleted or blocked ones don't come back.
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/own-relay-recipes/demo.mjs
//   # another host: QA_URL=https://…   Safari's engine: BROWSER=webkit
//
// Most steps use faked relays. The last ones read real recipes and articles from the
// real relays; anything the page tries to publish there is dropped, and fails the step.
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const OURS = 'wss://feed.zap.cooking';
const PUBLIC = 'wss://relay.primal.net';
const browser = await playwright[process.env.BROWSER || 'chromium'].launch({
  executablePath: process.env.CHROME_PATH || undefined
});
let failed = 0;

const secret = generateSecretKey();
const pubkey = getPublicKey(secret);
const reader = generateSecretKey();
const now = Math.floor(Date.now() / 1000);
const sign = (kind, at, tags, content = '') =>
  finalizeEvent({ kind, created_at: now - at, tags, content }, secret);
const recipe = (title, secondsAgo = 500) =>
  sign(
    30023,
    secondsAgo,
    [
      ['d', 'qa-cake'],
      ['title', title],
      ['t', 'zapcooking'],
      ['image', 'https://image.example/cake.jpg']
    ],
    '## Details\n\n- ⏲️ Prep time: 5 min\n- 🍳 Cook time: 10 min\n- 🍽️ Servings: 2\n\n## Ingredients\n\n- 2 plums\n- 1 egg\n\n## Directions\n\n1. Stir.\n2. Bake.\n'
  );
const CAKE = recipe('Ours Only Cake');
const naddr = nip19.naddrEncode({ kind: 30023, pubkey, identifier: 'qa-cake' });
const coordinate = `30023:${pubkey}:qa-cake`;
const article = (title, secondsAgo = 500, content = 'Salt first, then wait a day.') =>
  sign(
    30023,
    secondsAgo,
    [
      ['d', 'qa-cake'],
      ['title', title]
    ],
    content
  );

const matches = (e, f) =>
  (!f.kinds || f.kinds.includes(e.kind)) &&
  (!f.authors || f.authors.includes(e.pubkey)) &&
  (!f.ids || f.ids.includes(e.id)) &&
  Object.entries(f).every(
    ([k, v]) => k[0] !== '#' || e.tags.some((t) => `#${t[0]}` === k && v.includes(t[1]))
  );

async function step(name, { relays, blocked = [], signedIn = false }, run) {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 1280, height: 900 }
  });
  const published = [];
  let open = 0;
  await context.route('**/api/**', (route) =>
    route.request().url().includes('/api/reads/moderation') && relays
      ? route.fulfill({
          json: { blockedPubkeys: blocked, blockedEventIds: [], blockedNaddrs: [], denylist: [] }
        })
      : relays
        ? route.fulfill({ status: 503, json: {} })
        : route.fallback()
  );
  await context.routeWebSocket(/.*/, (ws) => {
    const url = ws.url().replace(/\/$/, '');
    if (url === OURS) {
      open += 1;
      ws.onClose(() => (open -= 1));
    }
    const isPublish = (raw) => {
      const [type, event] = JSON.parse(String(raw));
      if (type === 'EVENT') published.push(`kind ${event.kind} to ${url}`);
      return type === 'EVENT';
    };
    if (!relays) {
      const server = ws.connectToServer();
      ws.onMessage((raw) => void (isPublish(raw) || server.send(raw)));
      return;
    }
    ws.onMessage((raw) => {
      if (isPublish(raw)) return;
      const [type, id, ...filters] = JSON.parse(String(raw));
      if (type !== 'REQ' || relays[url] === 'silent') return;
      for (const e of relays[url] ?? [])
        if (filters.some((f) => matches(e, f))) ws.send(JSON.stringify(['EVENT', id, e]));
      ws.send(JSON.stringify(['EOSE', id]));
    });
  });
  if (signedIn)
    await context.addInitScript((pk) => {
      localStorage.setItem('nostrcooking_loggedInPublicKey', pk);
      localStorage.setItem('nostrcooking_authMethod', 'nip07');
      window.nostr = { getPublicKey: async () => pk, signEvent: async () => Promise.reject() };
    }, getPublicKey(reader));
  const page = await context.newPage();
  page.setDefaultTimeout(25000);
  try {
    await run(page);
    if (published.length) throw new Error(`published ${published[0]}`);
    if (relays?.[OURS] && relays[OURS] !== 'silent') {
      for (const end = Date.now() + 8000; open && Date.now() < end;)
        await new Promise((resolve) => setTimeout(resolve, 50));
      if (open) throw new Error('still connected to our relay');
    }
    console.log(`PASS ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${String(e.message).split('\n')[0]}`);
    if (process.env.SHOTS)
      await page.screenshot({ path: `${process.env.SHOTS}/${name.replace(/\W+/g, '-')}.png` });
  } finally {
    await context.close();
  }
}

const title = (page, text) =>
  page.getByRole('heading', { name: text, exact: true }).first().waitFor();
const says = (page, text) => page.getByText(text, { exact: true }).first().waitFor();
const only = { relays: { [OURS]: [CAKE] } };

const steps = [
  ...['recipe', 'r'].map((route) => [
    `/${route}/ opens a recipe only our relay has`,
    only,
    async (page) => {
      await page.goto(`${BASE}/${route}/${naddr}`);
      await title(page, 'Ours Only Cake');
    }
  ]),
  [
    'a link by event id opens it too',
    only,
    async (page) => {
      await page.goto(`${BASE}/recipe/${nip19.neventEncode({ id: CAKE.id })}`);
      await title(page, 'Ours Only Cake');
      if (!page.url().includes('/recipe/naddr1')) throw new Error(`at ${page.url()}`);
    }
  ],
  [
    'it can be printed',
    only,
    async (page) => {
      await page.addInitScript(() => {
        window.print = () =>
          (window.__printed = document.querySelector('#print-recipe')?.innerText);
      });
      await page.goto(`${BASE}/recipe/${naddr}`);
      await title(page, 'Ours Only Cake');
      await page
        .getByRole('button', { name: /more|options|actions/i })
        .first()
        .click();
      await page.getByText('Print', { exact: false }).first().click();
      await page
        .getByRole('button', { name: /^print/i })
        .last()
        .click();
      await page.waitForFunction(() => window.__printed?.includes('plums'));
    }
  ],
  [
    'it can be forked',
    { ...only, signedIn: true },
    async (page) => {
      await page.goto(`${BASE}/fork/${naddr}`);
      await page.waitForFunction(
        () => document.querySelector('input[placeholder="Recipe name"]')?.value === 'Ours Only Cake'
      );
    }
  ],
  [
    'a newer version on our relay is the one shown',
    { relays: { [PUBLIC]: [recipe('Old Cake', 900)], [OURS]: [recipe('New Cake', 100)] } },
    async (page) => {
      await page.goto(`${BASE}/recipe/${naddr}`);
      await title(page, 'New Cake');
    }
  ],
  [
    'an older version on our relay is not',
    { relays: { [PUBLIC]: [recipe('New Cake', 100)], [OURS]: [recipe('Old Cake', 900)] } },
    async (page) => {
      await page.goto(`${BASE}/recipe/${naddr}`);
      await title(page, 'New Cake');
      await page.waitForLoadState('networkidle');
      await title(page, 'New Cake');
    }
  ],
  [
    'a public recipe opens while our relay is silent',
    { relays: { [PUBLIC]: [recipe('Public Cake')], [OURS]: 'silent' } },
    async (page) => {
      await page.goto(`${BASE}/recipe/${naddr}`);
      await title(page, 'Public Cake');
    }
  ],
  ...['recipe', 'r'].map((route) => [
    `/${route}/ doesn't bring back a deleted recipe`,
    { relays: { [PUBLIC]: [sign(5, 100, [['a', coordinate]])], [OURS]: [CAKE] } },
    async (page) => {
      await page.goto(`${BASE}/${route}/${naddr}`);
      await says(page, 'Recipe not found');
    }
  ]),
  [
    'one replaced by "deleted" says so',
    {
      relays: {
        [PUBLIC]: [
          sign(30023, 100, [
            ['d', 'qa-cake'],
            ['deleted', 'true']
          ])
        ],
        [OURS]: [CAKE]
      }
    },
    async (page) => {
      await page.goto(`${BASE}/recipe/${naddr}`);
      await says(page, 'Recipe Deleted');
    }
  ],
  [
    'a blocked author stays hidden',
    { ...only, blocked: [pubkey] },
    async (page) => {
      await page.goto(`${BASE}/recipe/${naddr}`);
      await says(page, 'Recipe not found');
    }
  ],
  [
    '/reads/ opens an article only our relay has',
    { relays: { [OURS]: [article('Ours Only Article')] } },
    async (page) => {
      await page.goto(`${BASE}/reads/${naddr}`);
      await title(page, 'Ours Only Article');
    }
  ],
  [
    '/reads/ shows the newer version our relay has',
    { relays: { [PUBLIC]: [article('Old Article', 900)], [OURS]: [article('New Article', 100)] } },
    async (page) => {
      await page.goto(`${BASE}/reads/${naddr}`);
      await title(page, 'New Article');
    }
  ],
  [
    "/reads/ doesn't bring back a deleted article",
    {
      relays: { [PUBLIC]: [sign(5, 100, [['a', coordinate]])], [OURS]: [article('Gone Article')] }
    },
    async (page) => {
      await page.goto(`${BASE}/reads/${naddr}`);
      await says(page, 'Article not found');
    }
  ],
  [
    '/reads/ says so when one was replaced by "deleted"',
    {
      relays: {
        [PUBLIC]: [article('Old Article', 900)],
        [OURS]: [article('Gone Article', 100, '')]
      }
    },
    async (page) => {
      await page.goto(`${BASE}/reads/${naddr}`);
      await says(page, 'Article Deleted');
    }
  ],
  [
    '/reads/ keeps a blocked author hidden',
    { relays: { [OURS]: [article('Blocked Article')] }, blocked: [pubkey] },
    async (page) => {
      await page.goto(`${BASE}/reads/${naddr}`);
      await page
        .getByText(/Content unavailable|Article not found/i)
        .first()
        .waitFor();
      await page.waitForTimeout(3000);
      if (await page.getByText('Blocked Article').count()) throw new Error('shown');
    }
  ],
  [
    "/reads/ doesn't show a recipe from our relay",
    only,
    async (page) => {
      await page.goto(`${BASE}/reads/${naddr}`);
      await says(page, 'This is a recipe, not an article');
    }
  ],
  ...[
    ['Flour Tortillas', '7308f407ffd809eb11a85433c06d73f82cadf64df27883676c2412b094057dcf'],
    ['Plum Cake', '9cba2871b9a447946b3e96c5a9318827769a2dd8e96309c426892e60c025276c']
  ].flatMap(([name, author]) => {
    const identifier = name.toLowerCase().replace(' ', '-');
    const link = nip19.naddrEncode({ kind: 30023, pubkey: author, identifier });
    return ['recipe', 'r'].map((route) => [
      `real relays, /${route}/: ${name}`,
      {},
      async (page) => {
        await page.goto(`${BASE}/${route}/${link}`);
        await title(page, name);
      }
    ]);
  }),
  ...[
    [
      'Dark Chocolate Under Fire',
      'kKO3pftIabtgEQ8pLaYcY',
      'c69b71dc564fdc350acddff929f25d7202ac1470c87488608bd6d98e426ba763'
    ],
    [
      'Paleo-Friendly Jerky Recipe',
      'Paleo-Friendly-Jerky-Recipe-61r5ez',
      '0c9e5e17fbdf555ef41daf3c3a196749c848f9c791966f30fae5e4c0480e870b'
    ]
  ].map(([name, identifier, author]) => [
    `real relays, /reads/: ${name}`,
    {},
    async (page) => {
      const link = nip19.naddrEncode({ kind: 30023, pubkey: author, identifier });
      await page.goto(`${BASE}/reads/${link}`);
      await title(page, name);
    }
  ])
];
while (steps.length) await Promise.all(steps.splice(0, 6).map((s) => step(...s)));

await browser.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
