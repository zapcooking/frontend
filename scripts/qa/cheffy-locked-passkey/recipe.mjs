// Browser check: cancelling a passkey unlock with a recipe attached, then unlocking
// the same account, keeps the attached recipe (and step/servings) ready to send.
//
//   pnpm build && PUBLIC_ASK_CHEFFY_RECIPE_ENABLED=true pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/cheffy-locked-passkey/recipe.mjs
//   # another host (must have PUBLIC_ASK_CHEFFY_RECIPE_ENABLED="true"): QA_URL=https://…
//
// Reuses the simulated passkey device and locked-account flow from demo.mjs.
// The app is served at zap.cooking, because passkeys only work there. Throwaway accounts,
// a synthetic public recipe, a pretend passkey device (Chromium only), and every relay and
// API faked, so nothing is published and no real AI request is made.
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const SITE = 'https://zap.cooking';
const browser = await playwright.chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined
});
const ERROR = /could not be checked/i;
const PROMPT = 'Unlock with your passkey to cook with Cheffy.';
let failed = 0;

const authorSk = generateSecretKey();
const authorPk = getPublicKey(authorSk);
const now = Math.floor(Date.now() / 1000);
const TITLE = 'Garlic Herb Skillet Chicken';
const D = 'garlic-herb-skillet-chicken';
const COORD = `30023:${authorPk}:${D}`;
const NADDR = nip19.naddrEncode({ kind: 30023, pubkey: authorPk, identifier: D });
const RECIPE_CONTENT = [
  '## Details',
  '- 🍽️ Servings: 4',
  '',
  '## Ingredients',
  '- 2 lb chicken thighs',
  '- 1 cup chicken broth',
  '- 1/2 cup heavy cream',
  '- 2 cloves garlic, minced',
  '',
  '## Directions',
  '1. Season the chicken thighs with salt and pepper.',
  '2. Sear the chicken in a hot skillet for 5 minutes per side.',
  '3. Add garlic and broth, then simmer for 10 minutes.',
  '4. Lower the heat and stir in the cream until glossy.',
  '',
  "## Chef's notes",
  'Garnish with fresh thyme before serving.'
].join('\n');

const RECIPE_EVENT = finalizeEvent(
  {
    kind: 30023,
    created_at: now - 3600,
    tags: [
      ['d', D],
      ['title', TITLE],
      ['t', 'zapcooking']
    ],
    content: RECIPE_CONTENT
  },
  authorSk
);

function matchesFilter(ev, f) {
  if (f.kinds && !f.kinds.includes(ev.kind)) return false;
  if (f.authors && !f.authors.includes(ev.pubkey)) return false;
  if (f.ids && !f.ids.includes(ev.id)) return false;
  for (const [k, v] of Object.entries(f)) {
    if (!k.startsWith('#')) continue;
    if (!ev.tags.some((t) => t[0] === k.slice(1) && v.includes(t[1]))) return false;
  }
  return true;
}

async function device() {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 1280, height: 900 }
  });
  context.setDefaultTimeout(20000);
  await context.grantPermissions(['notifications'], { origin: SITE });
  const d = { context, left: {}, asked: [], zappyBodies: [] };

  await context.routeWebSocket(/.*/, (ws) => {
    ws.onMessage((raw) => {
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      const [type, sub, ...filters] = msg;
      if (type === 'EVENT') {
        ws.send(JSON.stringify(['OK', sub.id, true, '']));
      } else if (type === 'REQ') {
        if (filters.some((f) => matchesFilter(RECIPE_EVENT, f))) {
          ws.send(JSON.stringify(['EVENT', sub, RECIPE_EVENT]));
        }
        ws.send(JSON.stringify(['EOSE', sub]));
      }
    });
  });

  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== SITE) return route.abort();
    if (url.pathname === '/qa-blank')
      return route.fulfill({ contentType: 'text/html', body: 'blank' });
    if (url.pathname === '/api/zappy/trial-status') {
      const { pubkey } = JSON.parse(atob(request.headers().authorization.split(' ')[1]));
      d.asked.push(pubkey);
      return route.fulfill({ json: { remaining: d.left[pubkey] ?? 3, limit: 3 } });
    }
    if (url.pathname === '/api/zappy') {
      const { pubkey } = JSON.parse(atob(request.headers().authorization.split(' ')[1]));
      const body = JSON.parse(request.postData() || '{}');
      d.zappyBodies.push({ pubkey, body });
      const nextRemaining = Math.max(0, (d.left[pubkey] ?? 3) - 1);
      d.left[pubkey] = nextRemaining;
      return route.fulfill({
        json: {
          ok: true,
          output: 'Plain yogurt works off the heat.',
          trial: { remaining: nextRemaining, limit: 3 }
        }
      });
    }
    if (url.pathname === '/api/membership') {
      const asked = (url.searchParams.get('pubkeys') || '').split(',').filter(Boolean);
      return route
        .fulfill({
          json: Object.fromEntries(asked.map((pk) => [pk, { active: false, state: 'inactive' }]))
        })
        .catch(() => {});
    }
    if (url.pathname.startsWith('/api/')) return route.fulfill({ status: 503, json: {} });
    try {
      const response = await route.fetch({
        url: BASE + url.pathname + url.search,
        maxRedirects: 0
      });
      await route.fulfill({ response });
    } catch {
      await route.abort().catch(() => {});
    }
  });

  d.page = await context.newPage();
  d.cdp = await context.newCDPSession(d.page);
  await d.cdp.send('WebAuthn.enable');
  await d.cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      ctap2Version: 'ctap2_1',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      hasPrf: true,
      automaticPresenceSimulation: true
    }
  });
  return d;
}

const open = (d, path) => d.page.goto(SITE + path, { waitUntil: 'domcontentloaded' });
const me = (d) => d.page.evaluate(() => localStorage.getItem('nostrcooking_loggedInPublicKey'));
const chipIn = (place) => place.getByRole('button', { name: /^Continue( |$)/ });

/** Sign up with a passkey and unlock once, so only the passkey can open the key. */
async function makeLockedAccount(d) {
  const { page } = d;
  await open(d, '/login?join=1');
  await page.locator('#signup-name').fill('Alice');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('button', { name: /^Protect with/ }).click();
  const finish = page.getByRole('button', { name: 'Finish', exact: true });
  await finish.waitFor();
  await page
    .getByRole('button', { name: /reveal/i })
    .first()
    .click({ timeout: 3000 })
    .catch(() => {});
  const download = page.getByRole('button', { name: /download/i }).first();
  if (await download.isVisible()) await download.click();
  await finish.click();
  await page.waitForFunction(() => localStorage.getItem('nostrcooking_loggedInPublicKey'));
  const pubkey = await me(d);
  await open(d, '/feed');
  await chipIn(page).first().click();
  await page.waitForFunction(() => !localStorage.getItem('nostrcooking_privateKey'));
  await open(d, '/qa-blank');
  d.asked.length = 0;
  d.zappyBodies.length = 0;
  return pubkey;
}

async function noError(d, place) {
  await d.page.waitForTimeout(800);
  if (await place.getByText(ERROR).count()) throw new Error('shows an error');
  if (d.asked.length) throw new Error('asked the server while locked');
}

async function cancelNextPasskeyGet(page) {
  await page.evaluate(() => {
    const { credentials } = navigator;
    const get = credentials.get.bind(credentials);
    credentials.get = async () => {
      credentials.get = get;
      throw new DOMException('cancelled', 'NotAllowedError');
    };
  });
}

const SURFACES = {
  'recipe page': {
    async openAndAttach(d) {
      await open(d, `/recipe/${NADDR}`);
      const askBtn = d.page.getByTestId('recipe-ask-cheffy');
      await askBtn.waitFor();
      await askBtn.click();
      return d.page.locator('[aria-labelledby="cheffy-dialog-title"]');
    },
    expectedStep: undefined,
    expectedChipText: /Looking at.*Garlic Herb Skillet Chicken.*4 servings/,
    expectedDisclosure:
      "When you send a message, this recipe's text and servings go with it to our AI provider, OpenAI."
  },
  'cooking step': {
    async openAndAttach(d) {
      await open(d, `/souschef/cook?recipe=${encodeURIComponent(COORD)}`);
      await d.page.getByTestId('cook-tab-cook').click();
      await d.page.getByTestId('cook-next').click();
      await d.page.getByTestId('cook-step-count').getByText('Step 2 of 4').waitFor();
      await d.page.getByTestId('cook-ask-cheffy').click();
      return d.page.locator('[aria-labelledby="cheffy-dialog-title"]');
    },
    expectedStep: 2,
    expectedChipText: /Looking at.*Garlic Herb Skillet Chicken.*Step 2 of 4.*4 servings/,
    expectedDisclosure:
      "When you send a message, this recipe's text, step and servings go with it to our AI provider, OpenAI."
  }
};

async function runSurface(name, surface) {
  const d = await device();
  const label = `cancel passkey unlock then unlock same account keeps recipe (${name})`;
  try {
    const pubkey = await makeLockedAccount(d);
    d.left[pubkey] = 2;

    const place = await surface.openAndAttach(d);
    await place.getByText(PROMPT).waitFor();
    await noError(d, place);

    // 1. Cancel the passkey unlock: stays on the unlock prompt with no error.
    await cancelNextPasskeyGet(d.page);
    await chipIn(place).click();
    await d.page.getByText("Passkey sign-in didn't finish").waitFor();
    await place.getByText(PROMPT).waitFor();
    await noError(d, place);

    // 2. Unlock the same account: loads free messages AND keeps the attached recipe.
    await chipIn(place).click();
    await place.getByText('2 of 3 free messages left').waitFor();
    const chip = place.getByTestId('cheffy-recipe-chip');
    await chip.waitFor();
    const chipText = (await chip.innerText()).replace(/\s+/g, ' ').trim();
    if (!surface.expectedChipText.test(chipText)) {
      throw new Error(`unexpected chip text: "${chipText}"`);
    }
    const disclosure = (await place.getByTestId('cheffy-recipe-disclosure').innerText()).trim();
    if (disclosure !== surface.expectedDisclosure) {
      throw new Error(`unexpected disclosure: "${disclosure}"`);
    }
    if (!d.asked.length || d.asked.some((pk) => pk !== pubkey)) {
      throw new Error(`trial-status asked unexpected accounts: ${JSON.stringify(d.asked)}`);
    }

    // 3. Sending a message includes the kept recipeContext for the unlocked account.
    await place.locator('#cheffy-composer-input').fill('Can I use yogurt here?');
    await place.locator('button.composer-send').click();
    await place.getByText('Plain yogurt works off the heat.').waitFor();

    if (d.zappyBodies.length !== 1) {
      throw new Error(`expected 1 /api/zappy call, got ${d.zappyBodies.length}`);
    }
    const { pubkey: sentPk, body } = d.zappyBodies[0];
    if (sentPk !== pubkey) throw new Error(`wrong signer pubkey`);
    if (body.recipeContext?.a !== COORD) {
      throw new Error(`missing or wrong recipeContext.a: ${JSON.stringify(body.recipeContext)}`);
    }
    if (body.recipeContext?.title !== TITLE) {
      throw new Error(`wrong recipeContext.title: ${body.recipeContext?.title}`);
    }
    if (body.recipeContext?.servings !== 4) {
      throw new Error(`wrong recipeContext.servings: ${body.recipeContext?.servings}`);
    }
    if (body.recipeContext?.activeStep !== surface.expectedStep) {
      throw new Error(
        `expected activeStep=${surface.expectedStep}, got ${body.recipeContext?.activeStep}`
      );
    }

    console.log(`PASS ${label}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${label}\n     ${String(e.message).slice(0, 400)}`);
    if (process.env.SHOTS)
      await d.page.screenshot({ path: `${process.env.SHOTS}/${label.replace(/\W+/g, '-')}.png` });
  } finally {
    await d.context.close();
  }
}

await Promise.all(Object.entries(SURFACES).map(([name, surface]) => runSurface(name, surface)));

await browser.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
