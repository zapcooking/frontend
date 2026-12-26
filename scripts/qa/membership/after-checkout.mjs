// Browser check: choosing a zap.cooking name on the pages after checkout. The account, the
// relays and every answer from our server are made up, so no name is claimed and nothing is paid.
//
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs QA_URL=https://<preview>.pages.dev \
//     node scripts/qa/membership/after-checkout.mjs
//   # Safari's engine: BROWSER=webkit   Screenshots: SHOTS=/some/folder
//
// QA_URL is a build with MEMBERSHIP_ENABLED=true: a pull request's preview, or `pnpm preview`.
// Needs `nak` on PATH (scripts/qa/lib/localRelays.mjs).
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import { startRelayNet } from '../lib/localRelays.mjs';
import { goTo } from '../lib/goTo.mjs';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { SHOTS, BROWSER = 'chromium' } = process.env;
const BASE = (process.env.QA_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
let failed = 0;
const check = (name, ok, got = '') => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : `  got: ${JSON.stringify(got)}`}`);
};

const sk = generateSecretKey();
const pk = getPublicKey(sk);
const short = `${pk.slice(0, 8)}@zap.cooking`;
const net = await startRelayNet();
await net.seedEverywhere(
  finalizeEvent(
    {
      kind: 0,
      tags: [],
      content: '{"name":"Una"}',
      created_at: Math.floor(Date.now() / 1000) - 60
    },
    sk
  )
);
const browser = await playwright[BROWSER].launch({
  executablePath: process.env.CHROME_PATH || undefined
});

/** What our server says about each name; the rest are taken. `later` works the second time. */
async function visit(name, path, run, { relays = true } = {}) {
  const context = await browser.newContext({
    viewport: { width: 375, height: 740 },
    serviceWorkers: 'block'
  });
  await net.route(context);
  if (!relays) await context.routeWebSocket(/.*/, (ws) => ws.close());
  await context.route(/^https?:/, (r) =>
    r.request().url().startsWith(BASE) ? r.fallback() : r.abort()
  );
  let asked = 0;
  await context.route('**/api/nip05/check-availability*', (r) => {
    const wanted = new URL(r.request().url()).searchParams.get('username');
    if (wanted === 'una_later' && asked++ === 0)
      return r.fulfill({ status: 500, json: { available: false } });
    r.fulfill({ json: { available: wanted !== 'una_taken' } });
  });
  const claims = [];
  let refuse = '';
  await context.route('**/api/nip05/claim', (r) => {
    const { username } = r.request().postDataJSON();
    claims.push(username);
    if (refuse) return r.fulfill({ status: 403, json: { success: false, error: refuse } });
    r.fulfill({ json: { success: true, username, nip05: `${username}@zap.cooking` } });
  });
  await context.addInitScript(
    ([p, k]) => {
      localStorage.setItem('nostrcooking_loggedInPublicKey', p);
      localStorage.setItem('nostrcooking_privateKey', k);
    },
    [pk, Buffer.from(sk).toString('hex')]
  );
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  try {
    await goTo(page, BASE + path);
    await run(page, { claims, refuseWith: (error) => (refuse = error) });
    const text = await page.locator('#app-scroll').innerText();
    check(
      `${name}: no old words`,
      !/username|verified|identity|clients|claim/i.test(text),
      text.match(/.*(username|verified|identity|clients|claim).*/i)?.[0]
    );
  } catch (e) {
    check(name, false, String(e.message).split('\n').slice(0, 3).join(' '));
    if (SHOTS)
      await page.screenshot({ path: join(SHOTS, `failed-${name.replace(/\W+/g, '-')}.png`) });
  } finally {
    await context.close();
  }
}
const shot = async (page, name) => {
  if (!SHOTS) return;
  await page.waitForTimeout(600); // The window fades in.
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
};
const says = (page, text) => page.getByText(text, { exact: true }).waitFor();
const button = (page, name) => page.getByRole('button', { name, exact: true });

const PAID = '/membership/confirmation?payment_method=lightning&tier=';
const ON_PROFILE = 'Your name is on your profile. Other Nostr apps can show it too.';
const NOT_ON_PROFILE =
  'Your name is saved, but we couldn’t add it to your profile. You can add it yourself: edit your profile and put it in the NIP-05 field.';
const NO_MEMBERSHIP =
  'Your name wasn’t saved, because we couldn’t confirm your membership. Try again. If this keeps happening, email support@zap.cooking.';

await visit('after checkout', `${PAID}cook`, async (page, { claims, refuseWith }) => {
  await says(page, 'Choose your zap.cooking name');
  await says(page, 'Your name comes with your Cook+ membership.');
  check('nothing typed: nothing to press', await button(page, 'Type a name above').isDisabled());
  await button(page, `Use ${short} instead`).waitFor();
  await shot(page, 'name-form');
  const box = page.getByPlaceholder('yourname');

  await box.fill('una_taken');
  await says(page, 'That name is taken. Try another.');
  check('taken: nothing to check again', (await button(page, 'Check again').count()) === 0);

  await box.fill('una_later');
  await says(page, 'We couldn’t check that name. Try again.');
  await shot(page, 'name-not-checked');
  await button(page, 'Check again').click();
  await says(page, 'Available!');
  check('a failed check can be tried again', true);

  // Cleared while a check is waiting: it mustn't stay on "Checking".
  await box.fill('una_other');
  await box.fill('');
  await page.waitForTimeout(1000);
  await box.fill('ab');
  await says(page, 'Your name must be at least 3 characters.');
  check('no check is left running', (await page.getByText('Checking availability').count()) === 0);

  await box.fill('una_cooks');
  refuseWith('Active membership required to claim NIP-05');
  await button(page, 'Choose una_cooks@zap.cooking').click();
  await says(page, NO_MEMBERSHIP);
  await shot(page, 'membership-not-confirmed');
  refuseWith('pq: connection refused');
  await button(page, 'Choose una_cooks@zap.cooking').click();
  await says(page, 'We couldn’t save your name. Try again.');
  check('our server’s own error text isn’t shown', (await page.getByText('pq:').count()) === 0);
  refuseWith('');
  await button(page, 'Choose una_cooks@zap.cooking').click();
  await says(page, "You're all set!");
  check('a failed save can be tried again', claims.length === 3, claims);

  await page.getByText('Your name is set. Add it to your profile').waitFor();
  await shot(page, 'name-set');
  await button(page, 'Add to profile').click();
  await says(page, ON_PROFILE);
  await shot(page, 'name-on-profile');
});

await visit('the short name', `${PAID}pro`, async (page, { claims, refuseWith }) => {
  await says(page, 'Your name comes with your Pro Kitchen membership.');
  refuseWith('Active membership required');
  await button(page, `Use ${short} instead`).click();
  await says(page, NO_MEMBERSHIP);
  check('the short name: a failure is shown with nothing typed', true);
  refuseWith('');
  await button(page, `Use ${short} instead`).click();
  await says(page, short);
  check('the short name is the one saved', claims.at(-1) === pk.slice(0, 8), claims);
});

await visit(
  'relays down',
  `${PAID}cook&nip05=una%40zap.cooking&nip05_username=una`,
  async (page) => {
    await button(page, 'Add to profile').click();
    await page.getByText(NOT_ON_PROFILE).waitFor({ timeout: 45000 });
    check('relays down: says how to add it by hand', true);
    await shot(page, 'not-on-profile');
  },
  { relays: false }
);

for (const [tier, plan, extra] of [
  ['cook-plus', 'Cook+', ''],
  ['pro-kitchen', 'Pro Kitchen', ''],
  ['genesis', 'Founders Club', '&founder_number=7']
])
  await visit(
    `old ${tier} page`,
    `/membership/success/${tier}?payment_method=lightning${extra}`,
    async (page) => {
      await says(page, `Your name comes with your ${plan} membership.`);
      await says(page, '✓ Your own zap.cooking name');
      await button(page, 'Choose your name').click();
      await page.getByLabel('Your name').fill('una_later');
      await says(page, 'We couldn’t check that name. Try again.');
      await shot(page, `old-${tier}-window`);
      await button(page, 'Check again').click();
      await says(page, 'Available!');
      check(`old ${tier} page: the window can check again`, true);
      await button(page, 'Choose this name').click();
      await says(page, 'Add your name to your profile, so people can see it in other Nostr apps?');
      await button(page, 'Change name').waitFor();
      await shot(page, `old-${tier}-named`);
      if (tier === 'cook-plus') {
        await button(page, 'Not now').click();
        await says(page, 'You can add it later: edit your profile and put it in the NIP-05 field.');
      } else {
        await button(page, 'Add to profile').click();
        await says(page, ON_PROFILE);
      }
    }
  );

net.verify(check);
await browser.close();
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
