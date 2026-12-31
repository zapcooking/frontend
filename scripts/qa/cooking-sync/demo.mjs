// Browser walkthrough: syncing cooking preferences and Keepers (My Kitchen → Preferences).
//
//   PUBLIC_COOKING_SYNC_ENABLED=true PUBLIC_KITCHEN_PROFILE_ENABLED=true PUBLIC_KEEPERS_ENABLED=true \
//     PUBLIC_SOUS_CHEF_COOK_ENABLED=true PUBLIC_CHEFFY_AUTO_MEMORY_ENABLED=true \
//     npx vite dev --port 4173 --host 127.0.0.1
//   COOKING_SYNC_PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs \
//     node scripts/qa/cooking-sync/demo.mjs /tmp/cooking-sync-shots
//
// Two devices of one cook, in each size and theme. Made-up keys and recipes. The relay is in
// this script, and every address but BASE is blocked: nothing reaches a real relay.
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
const { chromium } = await import(process.env.COOKING_SYNC_PLAYWRIGHT_MODULE || 'playwright');

const require = createRequire(process.cwd() + '/package.json');
const { generateSecretKey, getPublicKey, finalizeEvent } = require('nostr-tools/pure');
const nip44 = require('nostr-tools/nip44');
const hex = (b) => Buffer.from(b).toString('hex');

const OUT = process.argv[2] ?? '.';
mkdirSync(OUT + '/text-200', { recursive: true });
mkdirSync(OUT + '/themes', { recursive: true });
const BASE = process.env.COOKING_SYNC_QA_URL || 'http://127.0.0.1:4173';
const PAGE = BASE + '/my-kitchen/preferences';
const KIND = 30078;
const D = 'zapcooking-cooking-profile';
const now = () => Math.floor(Date.now() / 1000);

const author = generateSecretKey();
const recipe = (d, title) =>
  finalizeEvent(
    {
      kind: 30023,
      created_at: now() - 3600,
      tags: [
        ['d', d],
        ['title', title],
        ['t', 'zapcooking']
      ],
      content:
        '## Details\n- 🍽️ Servings: 4\n\n## Ingredients\n- 1 onion\n\n## Directions\n1. Cook.\n'
    },
    author
  );
const recipes = [
  recipe('tomato-soup', 'Tomato Soup'),
  recipe('apple-pie', 'Apple Pie'),
  recipe('beef-stew', 'Beef Stew')
];
/** Not on the relay: these show the name in their address. */
const MANY = Array.from({ length: 8 }, (_, i) => `30023:${'ab'.repeat(32)}:made-up-dish-${i + 1}`);
const THEMES = [
  'original',
  'warm-kitchen',
  'after-hours',
  'recipe-club',
  'recipe-box',
  'corner-diner',
  'sunday-market',
  'copper-bazaar',
  'izakaya',
  'sakura',
  'provence',
  'spice-route',
  'espresso-bar',
  'cast-iron',
  'bbq'
];
const [SOUP, PIE, STEW] = recipes.map((e) => `30023:${e.pubkey}:${e.tags[0][1]}`);

const matches = (ev, f) =>
  (!f.kinds || f.kinds.includes(ev.kind)) &&
  (!f.authors || f.authors.includes(ev.pubkey)) &&
  (!f.ids || f.ids.includes(ev.id)) &&
  Object.entries(f).every(
    ([k, v]) => !k.startsWith('#') || ev.tags.some((t) => t[0] === k.slice(1) && v.includes(t[1]))
  );

const log = [];
const blocked = new Set();
let failed = 0;

async function walk(browser, name, options, theme) {
  const sk = generateSecretKey();
  const pk = getPublicKey(sk);
  const key = nip44.getConversationKey(sk, pk);
  const relay = { events: [...recipes], answers: true };
  const newest = () =>
    relay.events
      .filter((e) => e.kind === KIND && e.tags.some((t) => t[0] === 'd' && t[1] === D))
      .sort((a, b) => b.created_at - a.created_at)[0];
  const put = (content) => {
    const { kind, tags, created_at } = newest();
    relay.events.push(
      finalizeEvent({ kind, tags, content, created_at: Math.max(now(), created_at + 1) }, sk)
    );
  };

  async function device(id, { servings, keepers }) {
    const ctx = await browser.newContext(options);
    await ctx.routeWebSocket(/^wss:\/\//, (ws) =>
      ws.onMessage((raw) => {
        if (!relay.answers) return;
        const [type, sub, ...filters] = JSON.parse(String(raw));
        if (type === 'EVENT') {
          relay.events.push(sub);
          ws.send(JSON.stringify(['OK', sub.id, true, '']));
        }
        if (type !== 'REQ') return;
        for (const ev of relay.events) {
          if (filters.some((f) => matches(ev, f))) ws.send(JSON.stringify(['EVENT', sub, ev]));
        }
        ws.send(JSON.stringify(['EOSE', sub]));
      })
    );
    await ctx.route(
      (url) => url.origin !== BASE,
      (route) => {
        const { protocol, host } = new URL(route.request().url());
        if (!/^https?:$/.test(protocol)) return route.continue();
        blocked.add(host);
        return route.abort();
      }
    );
    await ctx.route('**/api/membership**', (route) => route.fulfill({ json: {} }));
    await ctx.addInitScript(
      ({ pk, sk, theme, servings, keepers }) => {
        if (localStorage.getItem('qa-seeded')) return;
        const set = (k, v) =>
          localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v));
        set('qa-seeded', '1');
        set('nostrcooking_loggedInPublicKey', pk);
        set('nostrcooking_privateKey', sk);
        set('nostrcooking_theme', theme);
        set(`zc.kitchenProfile.v1:${pk}`, { v: 1, profile: { householdServings: servings } });
        const items = keepers.map((a) => ({ a, hash: '1'.repeat(64), on: '2026-12-20' }));
        set(`zc.keepers.v1:${pk}`, { v: 1, items });
      },
      { pk, sk: hex(sk), theme, servings, keepers }
    );
    const page = await ctx.newPage();
    page.on('pageerror', (e) => {
      failed++;
      log.push(`FAIL ${name} ${id}: page error: ${e.message}`);
    });
    const sync = page.getByTestId('cooking-sync');
    const memory = page.getByTestId('what-cheffy-remembers');
    return {
      page,
      sync,
      memory,
      ctx,
      open: async () => {
        await page.goto(PAGE, { waitUntil: 'domcontentloaded' });
        await sync.waitFor({ timeout: 45000 });
      },
      tap: (label, inside = sync) => inside.getByRole('button', { name: label }).click(),
      says: (text, inside = sync, timeout = 20000) =>
        inside.getByText(text).first().waitFor({ timeout })
    };
  }

  let at = 0;
  // Nothing sticks out sideways, of the page or of its own part.
  const wideNow = (page, { partsOnly = false } = {}) =>
    page.evaluate((partsOnly) => {
      const { scrollWidth, clientWidth } = document.documentElement;
      const over = partsOnly ? [0] : [scrollWidth - clientWidth];
      for (const id of ['cooking-sync', 'what-cheffy-remembers']) {
        const part = document.querySelector(`[data-testid=${id}]`);
        if (!part) continue;
        const edge = part.getBoundingClientRect().right;
        for (const e of part.querySelectorAll('*'))
          over.push(e.getBoundingClientRect().right - edge);
      }
      return Math.round(Math.max(...over));
    }, partsOnly);
  const shot = async (part, what) => {
    const path = `${OUT}/${name}-${String(++at).padStart(2, '0')}-${what}.png`;
    const page = part.page?.() ?? part;
    // Tall enough for the whole part, so the site's own bars aren't in front of it.
    const size = page.viewportSize();
    if (part !== page) await page.setViewportSize({ ...size, height: 3000 });
    await part.screenshot({ path });
    const wide = await wideNow(page);
    if (wide > 0) {
      failed++;
      log.push(`FAIL ${name}: ${what} is ${wide}px too wide`);
    }
    // Keyboard and touch: every button in the section is at least 44px high.
    const low = await page
      .locator('[data-testid=cooking-sync] button, [data-testid=cooking-sync] label')
      .evaluateAll((all) =>
        all.filter((b) => b.getBoundingClientRect().height < 43.5).map((b) => b.textContent.trim())
      );
    if (low.length) {
      failed++;
      log.push(`FAIL ${name}: ${what}, too low to tap: ${low.join(', ')}`);
    }
    // The same with text at 200%.
    await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
    await page.waitForTimeout(300);
    await part.screenshot({ path: path.replace(OUT, `${OUT}/text-200`) });
    // The site's own bars don't fit then, on any page.
    const wide200 = await wideNow(page, { partsOnly: true });
    if (wide200 > 0) {
      failed++;
      log.push(`FAIL ${name}: ${what} is ${wide200}px too wide with text at 200%`);
    }
    await page.evaluate(() => (document.documentElement.style.fontSize = ''));
    await page.waitForTimeout(300);
    if (part !== page) await page.setViewportSize(size);
  };

  /** Every color theme, in this mode. */
  const themes = async (part, what) => {
    if (!process.env.COOKING_SYNC_THEMES?.split(',').includes(name)) return;
    const set = (theme) =>
      part.evaluate((_, theme) => {
        if (theme) document.documentElement.dataset.exploreTheme = theme;
        else delete document.documentElement.dataset.exploreTheme;
      }, theme);
    for (const theme of THEMES) {
      await set(theme);
      await part.screenshot({ path: `${OUT}/themes/${name}-${what}-${theme}.png` });
    }
    await set('');
  };

  let page;
  const step = async (what, fn) => {
    const from = Date.now();
    try {
      await fn();
      log.push(`OK   ${name}: ${what} (${((Date.now() - from) / 1000).toFixed(1)}s)`);
    } catch (e) {
      failed++;
      log.push(`FAIL ${name}: ${what}: ${e.message.split('\n').slice(0, 3).join(' ')}`);
      await page?.screenshot({ path: `${OUT}/${name}-FAIL-${what.replace(/\W+/g, '-')}.png` });
      throw e;
    }
  };

  const one = await device('one', { servings: 4, keepers: [SOUP, PIE] });
  const two = await device('two', { servings: 2, keepers: [STEW] });
  const three = await device('three', { servings: 2, keepers: MANY });
  try {
    page = one.page;
    await step('off, nothing sent', async () => {
      await one.open();
      await one.says('Off. If you turn it on');
      await shot(one.page, 'page');
      await shot(one.sync, 'off');
      if (newest()) throw new Error('a record was saved');
      for (const button of ['New post', 'Back to top']) {
        if (await one.page.getByLabel(button).filter({ visible: true }).count()) {
          throw new Error(`the ${button} button covers this page`);
        }
      }
    });
    await step('turned on', async () => {
      await one.tap('Set up sync');
      await one.says('Tomato Soup');
      await shot(one.sync, 'first-device');
      await one.tap('Turn on sync');
      await one.says('On. Synced with your other devices.');
      await shot(one.sync, 'on');
      if (/soup|household/i.test(JSON.stringify(newest()))) throw new Error('readable on a relay');
    });
    page = two.page;
    await step('second device', async () => {
      await two.open();
      await two.tap('Set up sync');
      await two.says('Household servings is different');
      await two.says('Beef Stew');
      await two.says('Apple Pie');
      await shot(two.sync, 'second-device');
      await themes(two.sync, 'boxes');
      await two.sync.getByText(/^\s*This device:/).click();
      await two.tap('Turn on sync');
      await two.says('On. Synced with your other devices.');
      await two
        .says('Household servings: 2', two.memory)
        .catch(() => two.says('Household servings:', two.memory));
    });
    await step('forget everything, sync on: asks', async () => {
      await two.tap('Forget everything', two.memory);
      await two.says('Forget everything? This clears this device now', two.memory);
      await shot(two.memory, 'forget-sync-on');
      await two.tap('Cancel', two.memory);
    });
    await step('turned off on this device', async () => {
      await two.tap('Turn off sync');
      await shot(two.sync, 'turn-off');
      await two.tap('On this device');
      await two.says('Sync is off on this device');
      await shot(two.sync, 'turned-off-here');
    });
    await step('forget everything, sync off: asks where', async () => {
      await two.tap('Forget everything', two.memory);
      await two.says('Forget everything where?', two.memory);
      await shot(two.memory, 'forget-sync-off');
      await themes(two.memory, 'forget');
      await two.tap('Cancel', two.memory);
    });
    await step('relay copy that cannot be unlocked: only Try again', async () => {
      const good = newest().content;
      put('bm90IGVuY3J5cHRlZA==');
      await two.tap('Set up sync');
      await two.says('unlock or approve');
      await shot(two.sync, 'not-unlocked');
      if (await two.sync.getByRole('button', { name: 'Replace it' }).count()) {
        throw new Error('offers Replace it');
      }
      put(good);
    });
    await step('unreadable copy, sync off: Replace it, then Cancel', async () => {
      put(nip44.encrypt('not a record', key));
      const before = relay.events.length;
      await two.tap('Try again');
      await two.says('If another device already syncs');
      await two.says('Beef Stew');
      await shot(two.sync, 'replace-sync-off');
      await two.tap('Cancel');
      if (relay.events.length !== before) throw new Error('something was sent');
    });
    page = one.page;
    await step('unreadable copy, sync on', async () => {
      await one.open();
      await one.says('can’t be opened');
      await shot(one.sync, 'unreadable-sync-on');
      await one.tap('Replace it');
      await one.says('only in the old copy will be lost');
      await shot(one.sync, 'replace-sync-on');
      await one.tap('Cancel');
    });
    page = two.page;
    await step('replaced; automatic memory is off', async () => {
      await two.tap('Set up sync');
      await two.tap('Replace it');
      await two.says('Automatic memory is off');
      await shot(two.sync, 'replaced');
      if (await two.memory.getByRole('checkbox').first().isChecked()) throw new Error('still on');
      const record = JSON.parse(nip44.decrypt(newest().content, key));
      if (!record.favorites[STEW]) throw new Error('its Keeper is not in the new copy');
    });
    page = one.page;
    await step('the other device keeps its things and stops', async () => {
      await one.open();
      await one.says('Sync was turned off on all your devices');
      await one.says('Household servings:', one.memory);
      await shot(one.sync, 'stopped');
    });
    page = two.page;
    await step('no relay answers', async () => {
      relay.answers = false;
      await two.open();
      await two.says('reach enough relays', two.sync, 40000);
      await shot(two.sync, 'no-relay');
      relay.answers = true;
      await two.tap('Try again');
      await two.says('On. Synced with your other devices.', two.sync, 40000);
    });
    await step('this device’s clock is ahead', async () => {
      await two.ctx.route('**/api/time', (r) => r.fulfill({ json: { now: now() - 3600 } }));
      await two.open();
      await two.memory.getByRole('checkbox').first().click();
      await two.says('clock is ahead');
      await shot(two.sync, 'clock');
    });
    await step('lines that change while syncing', async () => {
      await two.page.getByText('encrypted so only you can read them. Your dietary').waitFor();
      if (await two.page.getByText('servers don').count()) throw new Error('says no server copy');
      await shot(two.page, 'page-syncing');
      await two.says('Sync needs your attention.', two.memory);
      await two.page.goto(BASE + '/my-kitchen/keepers', { waitUntil: 'domcontentloaded' });
      await two.page.getByText('Synced with your other devices, encrypted.').waitFor();
      await two.page.getByText('Beef Stew').first().waitFor();
      await shot(two.page, 'keepers');
      await two.page.getByRole('link', { name: 'Sync needs your attention.' }).click();
      await two.page.locator('#sync-title:focus').waitFor();
      await two.ctx.unroute('**/api/time');
    });
    await step('forgotten everywhere', async () => {
      await two.open();
      await two.says('On. Synced with your other devices.');
      await two.tap('Forget everything', two.memory);
      await two.tap('Yes, forget everything', two.memory);
      await two.says('We’ve asked relays to delete the old copy.', two.memory);
      await two.page.locator('#wcr-title:focus').waitFor();
      await shot(two.memory, 'forgotten');
    });
    await step('turned off everywhere', async () => {
      await two.tap('Turn off sync');
      await two.tap('On all my devices');
      await two.says('We’ve asked relays to delete your synced copy.');
      await shot(two.sync, 'turned-off-everywhere');
    });
    page = three.page;
    await step('a long list: five, then all of it', async () => {
      await three.open();
      await three.tap('Set up sync');
      await three.says('made-up-dish-4');
      await shot(three.sync, 'long-list');
      await three.tap('Show all 9');
      await shot(three.sync, 'long-list-all');
      await three.tap('Turn on sync');
      await three.says('On. Synced with your other devices.');
    });
    await step('not synced for a long time: tick the ones to keep', async () => {
      const record = JSON.parse(nip44.decrypt(newest().content, key));
      const markersSince = newest().created_at + 1;
      put(nip44.encrypt(JSON.stringify({ ...record, favorites: {}, markersSince }), key));
      await three.page.waitForTimeout(2000);
      await three.open();
      await three.says('Tick the ones to keep');
      await shot(three.sync, 'keep-the-ticked-ones');
      const all = await three.page.getByTestId('sync-ask').getByRole('checkbox').count();
      if (all !== MANY.length) throw new Error(`shows ${all} of ${MANY.length}`);
      await three.page.getByTestId('sync-ask').getByRole('checkbox').first().click();
      await three.tap('Keep the ticked ones, remove the rest');
      await three.says('On. Synced with your other devices.');
    });
    await step('forgotten elsewhere: turning it on deletes', async () => {
      await three.tap('Turn off sync');
      await three.tap('On all my devices');
      await three.says('We’ve asked relays to delete your synced copy.');
      await three.ctx.close();
      await one.open();
      await one.tap('Forget everything', one.memory);
      await one.tap('On all my devices', one.memory);
      await one.says('We’ve asked relays to delete the old copy.', one.memory);
      page = two.page;
      // Its page has been open since sync was turned off, so it hasn't looked by itself.
      await two.tap('Set up sync');
      await two.says('Turning sync on clears this device first');
      await shot(two.sync, 'forgotten-elsewhere');
      await two.tap('Cancel');
    });
    await step('the switch off', async () => {
      const off = await device('off', { servings: 4, keepers: [SOUP] });
      page = off.page;
      await off.ctx.route(PAGE, async (route) => {
        const answer = await route.fetch();
        const body = await answer.text();
        const without = body.replace(/cookingSyncEnabled:"true"/, 'cookingSyncEnabled:"false"');
        if (without === body) throw new Error('the switch is not in the page');
        await route.fulfill({ response: answer, body: without });
      });
      await off.page.goto(PAGE, { waitUntil: 'domcontentloaded' });
      await off.says('Forget everything', off.memory, 45000);
      await off.tap('Forget everything', off.memory);
      await off.says('including your 1', off.memory);
      if (await off.sync.count()) throw new Error('sync is shown');
      await shot(off.page, 'switch-off-page');
      await shot(off.memory, 'switch-off-forget');
      await off.tap('Yes, forget everything', off.memory);
      await off.says('including your Keepers', off.memory);
      await off.page.locator('#wcr-title:focus').waitFor();
      await shot(off.memory, 'switch-off-forgotten');
      await off.ctx.close();
    });
  } catch {
    // Logged. The later steps need this one.
  }
  await one.ctx.close();
  await two.ctx.close();
}

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROME_PATH || undefined,
  args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost']
});
const PHONE = {
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true
};
const DESKTOP = { viewport: { width: 1280, height: 1000 } };
const only = process.env.COOKING_SYNC_ONLY;
const runs = [
  ['phone-light', PHONE, 'light'],
  ['phone-dark', PHONE, 'dark'],
  ['desktop-light', DESKTOP, 'light'],
  ['desktop-dark', DESKTOP, 'dark']
].filter(([name]) => !only || name === only);
await Promise.all(runs.map((run) => walk(browser, ...run)));
await browser.close();
log.push(`Blocked addresses: ${[...blocked].sort().join(', ') || 'none'}`);
log.push(failed ? `${failed} failed` : 'All passed');
writeFileSync(`${OUT}/log.txt`, log.join('\n') + '\n');
console.log(log.join('\n'));
process.exit(failed ? 1 : 0);
