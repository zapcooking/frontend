// Browser check: an article can't be tagged as a recipe, typed in or from a saved draft.
//
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs QA_URL=https://<preview>.pages.dev \
//     node scripts/qa/article-tags/demo.mjs
//   # Safari's engine: BROWSER=webkit   Screenshots: SHOTS=/some/folder
//
// Phone width. An account made for the run; every relay, API and other website is faked, so
// nothing is published: the fake relays keep what they are sent, and that is what gets checked.
import { join } from 'node:path';
import { generateSecretKey, getPublicKey } from 'nostr-tools';
import { goTo } from '../lib/goTo.mjs';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { SHOTS, BROWSER = 'chromium' } = process.env;
const BASE = (process.env.QA_URL || 'http://127.0.0.1:4173').replace(/\/$/, '');
const secret = generateSecretKey();
const me = getPublicKey(secret);
const draft = {
  id: 'draft_1_tagged',
  title: 'Why I bake on Sundays',
  subtitle: '',
  content: `<p>${'Slow dough makes a better loaf than any gadget can. '.repeat(8)}</p>`,
  coverImage: '',
  tags: ['bread', 'zapcooking'],
  localOnly: true,
  createdAt: Date.now() - 60000,
  updatedAt: Date.now() - 60000
};

let failed = 0;
const check = (what, ok, got = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${ok ? '' : `  got: ${JSON.stringify(got)}`}`);
};
const browser = await playwright[BROWSER].launch({
  executablePath: process.env.CHROME_PATH || undefined
});
const context = await browser.newContext({
  serviceWorkers: 'block',
  viewport: { width: 390, height: 844 }
});
context.setDefaultTimeout(20000);
await context.route(/^https?:/, (r) =>
  r.request().url().startsWith(BASE) ? r.fallback() : r.abort()
);
await context.route('**/api/**', (r) => r.fulfill({ status: 503, json: {} }));
const sent = [];
await context.routeWebSocket(/.*/, (ws) =>
  ws.onMessage((raw) => {
    const [type, body] = JSON.parse(String(raw));
    if (type === 'REQ') ws.send(JSON.stringify(['EOSE', body]));
    if (type !== 'EVENT') return;
    sent.push(body);
    ws.send(JSON.stringify(['OK', body.id, true, '']));
  })
);
await context.addInitScript(
  ([pubkey, key, saved]) => {
    localStorage.setItem('nostrcooking_loggedInPublicKey', pubkey);
    localStorage.setItem('nostrcooking_privateKey', key);
    const drafts = `zapcooking_article_drafts:${pubkey}`;
    if (!localStorage.getItem('qa_draft')) {
      localStorage.setItem('qa_draft', '1');
      localStorage.setItem(drafts, JSON.stringify([saved]));
    }
  },
  [me, Buffer.from(secret).toString('hex'), draft]
);
const page = await context.newPage();
const shot = async (name) => {
  if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) });
};
const editor = page.locator('.mono-root');
const input = editor.locator('.mono-topic-input');
const note = editor.locator('.mono-topic-note');
const chips = async () =>
  (await editor.locator('.mono-topic-chip').allInnerTexts()).map((t) => t.replace(/[#×\s]/g, ''));

try {
  await goTo(page, `${BASE}/drafts`);
  await page.getByTitle('Edit draft').click();
  await input.waitFor();
  await input.scrollIntoViewIfNeeded();
  check(
    'a saved draft with the tag says why it won’t be added',
    (await note.innerText()).includes('zapcooking'),
    await note.innerText()
  );
  await shot('draft');
  await editor.getByRole('button', { name: 'Remove topic zapcooking' }).click();
  check('and stops once it is removed', (await note.innerText()).trim() === '');

  await input.fill('#NostrCooking');
  await input.press('Enter');
  check('typed: it is not added', (await chips()).join() === 'bread', await chips());
  check('and it says why', (await note.innerText()).includes('nostrcooking'));
  await editor.getByLabel('Article title').click();
  check('also once the field is left', (await note.innerText()).includes('nostrcooking'));
  await input.scrollIntoViewIfNeeded();
  await shot('typed');
  await input.fill('sourdough');
  await input.press('Enter');
  check('another tag is added', (await chips()).join() === 'bread,sourdough', await chips());
  check('and the message goes', (await note.innerText()).trim() === '');

  // Back to the draft as it was saved, with the recipe tag still in it.
  await page.evaluate(
    ([pubkey, saved]) =>
      localStorage.setItem(`zapcooking_article_drafts:${pubkey}`, JSON.stringify([saved])),
    [me, draft]
  );
  await goTo(page, `${BASE}/drafts`);
  await page.getByTitle('Edit draft').click();
  await input.waitFor();
  await editor.getByRole('button', { name: 'Preview' }).click();
  const shown = await editor.locator('.mono-read-preview-tag').allInnerTexts();
  check('the preview leaves the recipe tag out', shown.join() === '#bread', shown);
  await editor.locator('.mono-post').click();
  for (let i = 0; i < 100 && !sent.some((e) => e.kind === 30023); i++) await page.waitForTimeout(200);
  const article = sent.find((e) => e.kind === 30023);
  const tags = article?.tags.filter((t) => t[0] === 't').map((t) => t[1]);
  check('the article is sent without it, with the others', tags?.join() === 'zapreads,bread', tags);
} catch (e) {
  check('the run', false, String(e.message).split('\n')[0]);
  await shot('failed');
}
await browser.close();
console.log(failed ? `${failed} FAILED` : 'ALL PASS');
process.exit(failed ? 1 : 0);
