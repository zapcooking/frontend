// Browser check: drafts are kept per account. Unfinished posts, recipes and
// articles are shown to, and synced for, only the account that wrote them.
//
//   pnpm build && pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/drafts-per-account/demo.mjs
//   # another host: QA_URL=https://…   Safari's engine: BROWSER=webkit
//
// Two accounts made for the run, held by a pretend extension. Every relay and API
// is faked, so nothing is published.
import { finalizeEvent, generateSecretKey, getPublicKey, nip19, nip44 } from 'nostr-tools';
import { goTo } from '../lib/goTo.mjs';

const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const account = (name) => {
  const secret = generateSecretKey();
  return { name, secret, pubkey: getPublicKey(secret) };
};
const alice = account('Alice');
const bob = account('Bob');
const by = (pubkey) => [alice, bob].find((a) => a.pubkey === pubkey);

const browser = await playwright[process.env.BROWSER || 'chromium'].launch({
  executablePath: process.env.CHROME_PATH || undefined
});
let failed = 0;

async function device() {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 1280, height: 900 }
  });
  context.setDefaultTimeout(15000);
  const d = { context, uploads: [] };
  await context.exposeFunction('__sign', (pubkey, event) =>
    finalizeEvent(event, by(pubkey).secret)
  );
  await context.exposeFunction('__nip44', (how, pubkey, peer, text) =>
    nip44[how](text, nip44.getConversationKey(by(pubkey).secret, peer))
  );
  await context.addInitScript(() => {
    // The extension holds whichever account was signed in as last.
    window.__account = localStorage.getItem('qa_account');
    const me = () => window.__account;
    window.nostr = {
      getPublicKey: () =>
        localStorage.getItem('qa_locked')
          ? new Promise((_, reject) => (window.__refuse = () => reject(new Error('refused'))))
          : Promise.resolve(me()),
      signEvent: async ({ kind, created_at, tags, content }) =>
        window.__sign(me(), { kind, created_at, tags, content }),
      nip44: {
        encrypt: (peer, text) => window.__nip44('encrypt', me(), peer, text),
        decrypt: (peer, text) => window.__nip44('decrypt', me(), peer, text)
      }
    };
  });
  await context.route('**/api/**', (route) => route.fulfill({ status: 503, json: {} }));
  await context.routeWebSocket(/.*/, (ws) => {
    ws.onMessage(async (raw) => {
      const [type, body, ...filters] = JSON.parse(String(raw));
      if (type === 'REQ') {
        if (filters.some((f) => f.kinds?.includes(31234))) d.asked = (d.asked ?? 0) + 1;
        if (d.slow && filters.some((f) => f.kinds?.includes(31234)))
          await new Promise((resolve) => setTimeout(resolve, d.slow));
        for (const e of d.uploads)
          if (filters.some((f) => f.kinds?.includes(31234) && f.authors?.includes(e.pubkey)))
            ws.send(JSON.stringify(['EVENT', body, e]));
        ws.send(JSON.stringify(['EOSE', body]));
      }
      if (type !== 'EVENT') return;
      if (body.kind === 31234 && !d.uploads.some((e) => e.id === body.id)) d.uploads.push(body);
      ws.send(JSON.stringify(['OK', body.id, true, '']));
    });
  });
  d.page = await context.newPage();
  // A page on this site to set things up from, without the app running.
  await context.route('**/qa-blank', (route) =>
    route.fulfill({ contentType: 'text/html', body: 'blank' })
  );
  return d;
}

/** Draft uploads as "Alice: <text>", decrypted as the account that signed them. */
const uploaded = (d, who) =>
  d.uploads
    .filter((e) => e.pubkey === who.pubkey && e.content)
    .map((e) => nip44.decrypt(e.content, nip44.getConversationKey(who.secret, who.pubkey)));

/** Open `path` with the extension, and the saved session, switched to `who`. */
async function openAs(d, who, path, storage = {}) {
  await d.page.waitForLoadState();
  await goTo(d.page, `${BASE}/qa-blank`);
  await d.page.evaluate(
    ([pubkey, extra]) => {
      localStorage.setItem('qa_account', pubkey);
      localStorage.setItem('nostrcooking_loggedInPublicKey', pubkey);
      localStorage.setItem('nostrcooking_authMethod', 'nip07');
      for (const [k, v] of Object.entries(extra)) localStorage.setItem(k, v);
    },
    [who.pubkey, storage]
  );
  await goTo(d.page, `${BASE}${path}`);
}

/** Go to `path` inside the running app, with no reload. */
async function visit(page, path) {
  const there = new URL(path, BASE);
  // Nothing happens if the app isn't running yet, so press again.
  await until(async () => {
    // Or there's no page yet, while it's still loading.
    await page
      .evaluate((href) => {
        const link = document.createElement('a');
        link.href = href;
        document.body.append(link);
        link.click();
        link.remove();
      }, path)
      .catch(() => {});
    return page
      .waitForURL((url) => url.pathname === there.pathname, { timeout: 3000 })
      .then(
        () => true,
        () => false
      );
  }, `${path} opening`);
}

async function signOut({ page }) {
  await visit(page, '/settings#security');
  const buttons = page.getByRole('button', { name: 'Disconnect', exact: true });
  await until(async () => {
    if ((await buttons.count()) < 2) await buttons.first().click({ timeout: 5000 });
    return (await buttons.count()) > 1;
  }, 'being asked to confirm');
  await buttons.last().click();
  await page.waitForURL((url) => url.pathname === '/login');
}

/** Sign in on the page signOut left, with no reload in between. */
async function signIn({ page }, who) {
  await page.evaluate((pubkey) => {
    window.__account = pubkey;
    localStorage.setItem('qa_account', pubkey);
  }, who.pubkey);
  await page.getByRole('button', { name: 'Use a Nostr extension' }).click();
  await page.waitForURL((url) => url.pathname !== '/login');
}

async function until(done, what, ms = 20000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`never happened: ${what}`);
}

const stored = (page, text, ms) =>
  until(
    () => page.evaluate((t) => Object.values(localStorage).some((v) => v.includes(t)), text),
    `"${text}" saved in the browser`,
    ms
  );

const KINDS = {
  recipe: {
    path: (who) => `/user/${nip19.npubEncode(who.pubkey)}/drafts`,
    empty: 'No drafts saved yet',
    async write(d, text) {
      await visit(d.page, '/create');
      const box = d.page.getByPlaceholder('Recipe name').first();
      // Typed again if it was typed before the app was running.
      await until(async () => {
        await box.fill('');
        await box.pressSequentially(text);
        return stored(d.page, text, 4000).then(
          () => true,
          () => false
        );
      }, `"${text}" saved`);
    }
  },
  article: {
    path: () => '/drafts',
    empty: /No drafts yet/,
    async write(d, text) {
      await visit(d.page, '/drafts');
      const box = d.page.getByPlaceholder('Article title');
      // The button is on the page before the app is running, so one press may do nothing.
      await until(async () => {
        const soon = { timeout: 2000 };
        await d.page
          .getByRole('button', { name: 'New Read' })
          .click(soon)
          .catch(() => {});
        return box.waitFor(soon).then(
          () => true,
          () => false
        );
      }, 'the article editor opening');
      await box.fill(text);
      await d.page.keyboard.press('ControlOrMeta+s');
      await stored(d.page, text);
      // Close it: Escape asks about changes made since the save, if there are any.
      await until(async () => {
        await d.page.keyboard.press('Escape');
        await d.page.waitForTimeout(500);
        return !(await box.isVisible());
      }, 'the editor closing');
    }
  },
  post: {
    async write(d, text) {
      await openComposer(d.page);
      await d.page.keyboard.type(text);
      await stored(d.page, text);
      await d.page.keyboard.press('Escape');
      await composer(d.page).waitFor({ state: 'detached' });
    }
  }
};

const composer = (page) => page.locator('[data-placeholder][contenteditable=true]').first();
async function openComposer(page) {
  const box = composer(page);
  await until(async () => {
    if (await box.isVisible()) return true;
    const soon = { timeout: 1000 };
    const create = page.locator('button.create-trigger');
    try {
      if ((await create.getAttribute('aria-expanded', soon)) !== 'true') await create.click(soon);
      await page.getByRole('button', { name: 'New post' }).click(soon);
      await box.waitFor(soon);
      return true;
    } catch {
      return false;
    }
  }, 'the composer opening');
  await box.click();
}

/** What `who` finds: the draft `text`, or nothing. Says which page it was on if wrong. */
async function finds(d, kind, who, text, unwanted = []) {
  const { page } = d;
  const shown = (t) => page.getByText(t).first().isVisible();
  if (kind === 'post') {
    await openComposer(page);
    const now = async () => (await composer(page).innerText()).trim();
    await until(
      async () => (await now()) === (text ?? ''),
      `${who.name}'s composer saying "${text ?? ''}"`,
      5000
    ).catch(async () => {
      throw new Error(`${who.name} found "${await now()}" in the composer, not "${text ?? ''}"`);
    });
    return;
  }
  await visit(page, KINDS[kind].path(who));
  await until(
    async () =>
      (await shown(text ?? KINDS[kind].empty)) ||
      (await Promise.all(unwanted.map(shown))).includes(true),
    `${who.name}'s drafts page`
  );
  // Long enough for a sync to finish and change the list.
  await page.waitForTimeout(3000);
  for (const t of unwanted) if (await shown(t)) throw new Error(`${who.name} was shown "${t}"`);
  if (!(await shown(text ?? KINDS[kind].empty)))
    throw new Error(`${who.name} wasn't shown "${text ?? KINDS[kind].empty}"`);
}
function notUploadedAs(d, who, text) {
  if (uploaded(d, who).some((t) => t.includes(text)))
    throw new Error(`"${text}" was uploaded as ${who.name}`);
}

async function step(name, run) {
  const d = await device();
  try {
    await run(d);
    console.log(`PASS ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${String(e.message).split('\n')[0]}`);
    for (const who of [alice, bob])
      for (const { name } of [alice, bob])
        if (name !== who.name && uploaded(d, who).some((t) => t.includes(`${name} secret`)))
          console.log(`     ${name}'s draft was uploaded as ${who.name}`);
    if (process.env.SHOTS)
      await d.page.screenshot({ path: `${process.env.SHOTS}/${name.replace(/\W+/g, '-')}.png` });
  } finally {
    await d.context.close();
  }
}

const steps = [];
for (const kind of ['post', 'recipe', 'article']) {
  steps.push([
    `${kind}: signing out and in as someone else`,
    async (d) => {
      await openAs(d, alice, '/feed');
      await KINDS[kind].write(d, 'Alice secret');
      await signOut(d);
      if (await d.page.getByText('Alice secret').count()) throw new Error('shown while signed out');
      await signIn(d, bob);
      await finds(d, kind, bob, null, ['Alice secret']);
      notUploadedAs(d, bob, 'Alice secret');
    }
  ]);
  steps.push([
    `${kind}: switching accounts without signing out`,
    async (d) => {
      await openAs(d, alice, '/feed');
      await KINDS[kind].write(d, 'Alice secret');
      await openAs(d, bob, '/feed');
      await finds(d, kind, bob, null, ['Alice secret']);
      notUploadedAs(d, bob, 'Alice secret');
    }
  ]);
  steps.push([
    `${kind}: Bob writes too, then Alice comes back`,
    async (d) => {
      await openAs(d, alice, '/feed');
      await KINDS[kind].write(d, 'Alice secret');
      await signOut(d);
      await signIn(d, bob);
      if (kind === 'post') await finds(d, kind, bob, null);
      await KINDS[kind].write(d, 'Bob secret');
      await openAs(d, alice, '/feed');
      await finds(d, kind, alice, 'Alice secret', ['Bob secret']);
      notUploadedAs(d, bob, 'Alice secret');
      notUploadedAs(d, alice, 'Bob secret');
    }
  ]);
}

const at = Date.now() - 60000;
const OLD = {
  post: {
    key: 'zapcooking_note_draft',
    draft: { content: 'Alice secret', media: [], savedAt: at }
  },
  recipe: {
    key: 'zapcooking_recipe_drafts',
    draft: [
      {
        ...{ id: 'draft_old', title: 'Alice secret', images: [], tags: [], summary: '' },
        ...{ chefsnotes: '', preptime: '', cooktime: '', servings: '', ingredients: [] },
        ...{ directions: [], additionalMarkdown: '', createdAt: at, updatedAt: at }
      }
    ]
  },
  article: {
    key: 'zapcooking_article_drafts',
    draft: [
      {
        ...{ id: 'draft_old', title: 'Alice secret', subtitle: '', content: '', coverImage: '' },
        ...{ tags: [], createdAt: at, updatedAt: at }
      }
    ]
  }
};
for (const kind of ['post', 'recipe', 'article']) {
  const { key, draft } = OLD[kind];
  steps.push([
    // A note joins its account's drafts, which are kept on relays, encrypted to that account.
    `${kind}: one saved before this goes to the last account${kind === 'post' ? '' : ", and isn't uploaded"}`,
    async (d) => {
      await openAs(d, bob, '/feed', {
        [key]: JSON.stringify(draft),
        nostrcooking_lastUserPubkey: alice.pubkey
      });
      await finds(d, kind, bob, null, ['Alice secret']);
      await openAs(d, alice, '/feed');
      await finds(d, kind, alice, 'Alice secret');
      await d.page.waitForTimeout(6000); // past the wait before an upload
      if (kind !== 'post') notUploadedAs(d, alice, 'Alice secret');
      notUploadedAs(d, bob, 'Alice secret');
    }
  ]);
}
steps.push(
  [
    'article: Bob already has a synced one',
    async (d) => {
      await openAs(d, bob, '/feed');
      await KINDS.article.write(d, 'Bob secret');
      await until(() => uploaded(d, bob).length, "Bob's article being uploaded");
      await openAs(d, alice, '/feed');
      await KINDS.article.write(d, 'Alice secret');
      await openAs(d, bob, '/feed');
      await finds(d, 'article', bob, 'Bob secret');
      await d.page.waitForTimeout(6000);
      notUploadedAs(d, bob, 'Alice secret');
      await finds(d, 'article', bob, 'Bob secret', ['Alice secret']);
    }
  ],
  [
    'reply: listed on the drafts page only for its author',
    async (d) => {
      const reply = {
        ...{ targetId: 'e'.repeat(64), pubkey: alice.pubkey, text: 'Alice secret', media: [] },
        ...{ poll: null, preview: 'Alice secret', savedAt: Date.now() }
      };
      const replies = { zapcooking_reply_drafts: JSON.stringify({ [reply.targetId]: reply }) };
      await openAs(d, alice, '/drafts', replies);
      await d.page.getByText('Alice secret').first().waitFor();
      await openAs(d, bob, '/drafts');
      await d.page.locator('button.create-trigger').waitFor();
      await d.page.waitForTimeout(3000);
      if (await d.page.getByText('Alice secret').count()) throw new Error('shown to Bob');
    }
  ],
  [
    'recipe: signing out on the page, then in again, goes back to it',
    async (d) => {
      await openAs(d, alice, '/feed');
      await KINDS.recipe.write(d, 'Alice secret');
      const url = d.page.url();
      if (!url.includes('draft=')) throw new Error(`at ${url}`);
      await signOut(d);
      await signIn(d, alice);
      await finds(d, 'recipe', alice, 'Alice secret');
      await visit(d.page, url);
      await until(
        async () =>
          (await d.page.getByPlaceholder('Recipe name').first().inputValue()) === 'Alice secret',
        'the recipe opening'
      );
    }
  ]
);
for (const [kind, path] of [
  ['recipe', '/create'],
  ['post', '/feed']
])
  for (const next of [alice, bob])
    steps.push([
      `${kind}: signed out while writing, then ${next.name} signs in`,
      async (d) => {
        const { page } = d;
        const box = kind === 'recipe' ? page.getByPlaceholder('Recipe name').first() : composer(page);
        if (kind === 'recipe') {
          // The extension is still asking, and then says no: that signs Alice out.
          await openAs(d, alice, path, { qa_locked: '1' });
          await page.waitForFunction(() => window.__refuse);
          await page.waitForTimeout(1500);
          await box.fill('Alice secret');
          await page.evaluate(() => window.__refuse());
        } else {
          await openAs(d, alice, '/settings#security');
          const buttons = page.getByRole('button', { name: 'Disconnect', exact: true });
          await openComposer(page);
          await page.keyboard.type('Alice secret');
          // The composer covers the page, so press what's under it directly.
          await until(async () => {
            if ((await buttons.count()) < 2) await buttons.first().dispatchEvent('click');
            return (await buttons.count()) > 1;
          }, 'being asked to confirm');
          await buttons.last().dispatchEvent('click');
        }
        await box.waitFor({ state: 'detached' });
        await stored(page, 'Alice secret');
        if (await page.getByText('Alice secret').count()) throw new Error('still shown');
        await page.evaluate(() => localStorage.removeItem('qa_locked'));
        if (kind === 'recipe') {
          await page.waitForURL((url) => url.pathname === '/login');
          const back = page.url();
          await openAs(d, next, '/feed');
          await visit(page, new URL(back).searchParams.get('redirect'));
          const title = page.getByPlaceholder('Recipe name').first();
          await title.waitFor();
          await page.waitForTimeout(1000);
          const want = next === alice ? 'Alice secret' : '';
          if ((await title.inputValue()) !== want)
            throw new Error(`${next.name} found "${await title.inputValue()}"`);
        } else {
          await openAs(d, next, path);
          await finds(d, kind, next, next === alice ? 'Alice secret' : null);
        }
        notUploadedAs(d, bob, 'Alice secret');
      }
    ]);
steps.push([
  'recipe: reloading the page keeps it open',
  async (d) => {
    await openAs(d, alice, '/feed');
    await KINDS.recipe.write(d, 'Alice secret');
    await d.page.reload();
    await d.page.waitForTimeout(3000);
    const title = d.page.getByPlaceholder('Recipe name').first();
    if ((await title.inputValue()) !== 'Alice secret') throw new Error(`at ${d.page.url()}`);
  }
]);
for (const kind of ['recipe', 'article'])
  steps.push([
    `${kind}: one synced before this, deleted before relays have answered, stays deleted`,
    async (d) => {
      const { page } = d;
      await openAs(d, alice, '/feed');
      await KINDS[kind].write(d, 'Alice secret');
      await until(() => uploaded(d, alice).some((t) => t.includes('Alice secret')), 'an upload');
      const id = d.uploads[0].tags.find((t) => t[0] === 'd')[1];
      // As this browser was before: one list, with no author.
      await goTo(page, `${BASE}/qa-blank`);
      await page.evaluate(
        ([base, pubkey]) => {
          localStorage.setItem(base, localStorage.getItem(`${base}:${pubkey}`));
          localStorage.removeItem(`${base}:${pubkey}`);
          localStorage.setItem('nostrcooking_lastUserPubkey', pubkey);
        },
        [`zapcooking_${kind}_drafts`, alice.pubkey]
      );
      d.slow = 4000;
      await openAs(d, alice, KINDS[kind].path(alice));
      const shown = page.getByText('Alice secret').first();
      await shown.waitFor();
      if (kind === 'recipe') page.on('dialog', (dialog) => dialog.accept());
      await page.getByTitle('Delete draft').first().click();
      if (kind === 'article')
        await page.getByRole('button', { name: 'Delete', exact: true }).click();
      await shown.waitFor({ state: 'detached' });
      const newest = () =>
        d.uploads
          .filter((e) => e.tags.some((t) => t[0] === 'd' && t[1] === id))
          .sort((a, b) => b.created_at - a.created_at)[0];
      await until(() => newest().content === '', 'the deletion reaching the relay');
      await page.waitForTimeout(5000);
      if (await shown.count()) throw new Error('it came back');
      await openAs(d, alice, KINDS[kind].path(alice));
      await page.getByText(KINDS[kind].empty).waitFor();
      await page.waitForTimeout(6000);
      if (await shown.count()) throw new Error('it came back after a reload');
    }
  ]);
for (const kind of ['recipe', 'article'])
  steps.push([
    `${kind}: a relay that missed the deletion doesn't bring it back after a reload`,
    async (d) => {
      const { page } = d;
      await openAs(d, alice, '/feed');
      await KINDS[kind].write(d, 'Alice secret');
      await until(() => uploaded(d, alice).some((t) => t.includes('Alice secret')), 'an upload');
      await openAs(d, alice, KINDS[kind].path(alice));
      const shown = page.getByText('Alice secret').first();
      await shown.waitFor();
      if (kind === 'recipe') page.on('dialog', (dialog) => dialog.accept());
      await page.getByTitle('Delete draft').first().click();
      if (kind === 'article')
        await page.getByRole('button', { name: 'Delete', exact: true }).click();
      await shown.waitFor({ state: 'detached' });
      await until(() => d.uploads.some((e) => e.content === ''), 'the deletion reaching a relay');
      await page.waitForTimeout(1000);
      // Only relays that never got the deletion answer from now on.
      d.uploads = d.uploads.filter((e) => e.content);
      d.asked = 0;
      await openAs(d, alice, KINDS[kind].path(alice));
      await page.getByText(KINDS[kind].empty).waitFor();
      await until(() => d.asked, 'the relays being asked for drafts');
      await page.waitForTimeout(6000);
      if (await shown.count()) throw new Error('it came back');
    }
  ]);
const only = process.env.ONLY;
const wanted = steps.filter(([name]) => !only || name.includes(only));
while (wanted.length) await Promise.all(wanted.splice(0, 4).map((s) => step(...s)));

await browser.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
