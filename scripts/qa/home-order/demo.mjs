// Browser check: the order of the home page, with the theme picker at the bottom.
//
//   pnpm build && PUBLIC_APP_BANNER_ENABLED=true pnpm preview --port 4173 --host 127.0.0.1
//   PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs node scripts/qa/home-order/demo.mjs
//   # another host: QA_URL=https://…   Safari's engine: BROWSER=webkit   Screenshots: SHOTS=<folder>
//
// Signed out, reading only. The recipes are whatever the site shows today.
const playwright = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const BASE = process.env.QA_URL || 'http://127.0.0.1:4173';
const shots = process.env.SHOTS;
const engine = process.env.BROWSER || 'chromium';
const browser = await playwright[engine].launch({
  executablePath: process.env.CHROME_PATH || undefined
});
const PHONE =
  'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36';
let failed = 0;

const ensure = (ok, what) => {
  if (!ok) throw new Error(what);
};
async function step(name, size, run) {
  const phone = size[0] < 768;
  const context = await browser.newContext({
    viewport: { width: size[0], height: size[1] },
    ...(phone ? { userAgent: PHONE, hasTouch: true } : {})
  });
  context.setDefaultTimeout(20000);
  const page = await context.newPage();
  try {
    const note = await run(page);
    console.log(`PASS ${name}${note ? ` (${note})` : ''}`);
  } catch (error) {
    failed++;
    console.log(`FAIL ${name}\n     ${error.message.split('\n')[0]}`);
  }
  if (shots) await page.screenshot({ path: `${shots}/${engine}-${name.replace(/\W+/g, '-')}.png` });
  await context.close();
}

const picker = (page) => page.locator('.magazine [data-explore-theme-control]');
const select = (page) => picker(page).locator('select');
/** The membership section above the picker fills in once the app knows nobody is signed in. */
async function settled(page) {
  await page.locator('[data-landing-guest]').first().waitFor();
  await select(page).waitFor();
}
async function open(page, path = '/explore') {
  await page.goto(`${BASE}${path}`);
  if (path === '/explore') await settled(page);
  await page.evaluate(() => document.fonts.ready);
}
const box = (locator) => locator.first().evaluate((el) => el.getBoundingClientRect().toJSON());
const style = (page) => page.locator('html').getAttribute('data-explore-theme');

for (const [width, height, last] of [
  [390, 844, '.recipe-grid .landing-img, .lead .landing-img'],
  [375, 667, '#recipes-heading, .cover-top']
])
  await step(
    `${width} x ${height}: the food is above the app banner`,
    [width, height],
    async (page) => {
      await open(page);
      const banner = page.getByTestId('app-banner');
      await banner.waitFor();
      // It slides in: wait until it stops.
      await banner.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
      const top = (await box(banner)).top;
      const heading = await box(page.locator('h1'));
      const food = await box(page.locator(last));
      ensure(heading.bottom <= top, `headline ends at ${heading.bottom}, banner starts at ${top}`);
      ensure(food.height > 0 && food.bottom <= top, `ends at ${food.bottom}, banner at ${top}`);
      return `headline at ${Math.round(heading.top)}, food ends at ${Math.round(food.bottom)}, banner at ${Math.round(top)}`;
    }
  );

for (const width of [320, 375, 390, 768, 1280])
  await step(
    `${width} wide: order, picker layout and no sideways scrolling`,
    [width, 800],
    async (page) => {
      await open(page);
      const wide = await page.evaluate(() => {
        const limit = document.documentElement.clientWidth;
        const scroller = document.getElementById('app-scroll');
        return (
          document.documentElement.scrollWidth > limit ||
          (scroller && scroller.scrollWidth > scroller.clientWidth)
        );
      });
      ensure(!wide, 'scrolls sideways');
      const order = await page.evaluate(() =>
        [...document.querySelectorAll('.magazine > *')].map(
          (el) => el.id || el.getAttribute('aria-labelledby') || el.classList[0]
        )
      );
      ensure(order[0] === 'community-headline', `starts with ${order[0]}`);
      ensure(order.at(-2) === 'membership' && order.at(-1) === 'themes', `ends ${order.slice(-2)}`);
      const tagline = await box(page.locator('.tagline'));
      const headline = await box(page.locator('h1'));
      ensure(
        Math.round(headline.top - tagline.bottom) === 20,
        `gap ${headline.top - tagline.bottom}`
      );
      await select(page).scrollIntoViewIfNeeded();
      const middle = (b) => Math.round(b.top + b.height / 2);
      const label = await box(picker(page).locator('label > span'));
      const menu = await box(select(page));
      const gallery = await box(picker(page).getByRole('link', { name: 'Theme Gallery' }));
      const first = await box(page.locator('.masthead'));
      ensure(Math.abs(label.left - first.left) <= 1, 'not aligned left');
      if (width >= 375) ensure(Math.abs(middle(label) - middle(menu)) <= 2, 'label and menu split');
      if (width >= 768) ensure(Math.abs(middle(gallery) - middle(menu)) <= 2, 'gallery wrapped');
      return order.join(' > ');
    }
  );

const works = async (page) => {
  await select(page).scrollIntoViewIfNeeded();
  const before = await style(page);
  ensure(before === 'original', `starts as ${before}`);
  await select(page).selectOption('recipe-box');
  ensure((await style(page)) === 'recipe-box', `became ${await style(page)}`);
  ensure(await select(page).isVisible(), 'picker gone');
  const at = await box(select(page));
  const height = page.viewportSize().height;
  ensure(at.top >= 0 && at.bottom <= height, `the menu moved off the screen, to ${at.top}`);
  await select(page).selectOption('corner-diner');
  ensure((await style(page)) === 'recipe-box', 'a locked style was used');
  const said = await picker(page).getByRole('status').textContent();
  ensure(said === 'Corner Diner is locked. Unlock it in the Theme Gallery.', `said "${said}"`);
  await page.reload();
  await settled(page);
  ensure((await style(page)) === 'recipe-box', 'the choice was lost');
  ensure((await select(page).inputValue()) === 'recipe-box', 'the menu shows something else');
};
await step('the picker works on a fresh load', [1280, 800], async (page) => {
  await open(page);
  await works(page);
});
await step('the picker works after arriving from another page', [1280, 800], async (page) => {
  await open(page, '/recipes');
  await page.evaluate(() => (window.__samePage = true));
  const link = page.locator('a[href="/explore"]').first();
  await link.waitFor();
  await page.waitForLoadState('load');
  // The link may be pressed before the app is running, which loads the page afresh.
  await page.waitForTimeout(2000);
  await link.click();
  await page.waitForURL((url) => url.pathname === '/explore');
  ensure(await page.evaluate(() => window.__samePage), 'it was a fresh load');
  await settled(page);
  await works(page);
});

await step(
  'keyboard order: the picker, then the gallery, then the footer',
  [1280, 800],
  async (page) => {
    await open(page);
    const order = await page.evaluate(() => {
      const all = [...document.querySelectorAll('a[href], button, select, input')].filter(
        (el) => el.tabIndex >= 0 && el.checkVisibility()
      );
      const at = all.findIndex((el) => el.matches('.magazine [data-explore-theme-select]'));
      const where = (el) =>
        el?.closest('footer')
          ? 'footer'
          : el?.closest('#membership')
            ? 'membership'
            : el?.textContent;
      return [where(all[at - 1]), where(all[at + 1])?.trim(), where(all[at + 2])];
    });
    ensure(order.join() === 'membership,Theme Gallery,footer', order.join(', '));
  }
);

await step('the label is readable in every style', [1280, 800], async (page) => {
  await open(page);
  const worst = await picker(page).evaluate((el) => {
    const label = el.querySelector('label > span');
    const canvas = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });
    const light = (colors) => {
      canvas.clearRect(0, 0, 1, 1);
      for (const color of colors) {
        canvas.fillStyle = color;
        canvas.fillRect(0, 0, 1, 1);
      }
      const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data].map((v) =>
        v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4
      );
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    document.head.insertAdjacentHTML('beforeend', '<style>*{transition:none!important}</style>');
    const results = [];
    for (const { value } of el.querySelectorAll('option'))
      for (const dark of [false, true]) {
        document.documentElement.setAttribute('data-explore-theme', value);
        document.documentElement.classList.toggle('dark', dark);
        const behind = [];
        for (let at = label; at; at = at.parentElement)
          behind.unshift(getComputedStyle(at).backgroundColor);
        const a = light(behind);
        const b = light([...behind, getComputedStyle(label).color]);
        results.push([(Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05), value, dark]);
      }
    return results.sort((x, y) => x[0] - y[0])[0];
  });
  ensure(worst[0] >= 4.5, worst.join(' '));
  return `worst ${worst[0].toFixed(1)} to 1, ${worst[1]} ${worst[2] ? 'dark' : 'light'}`;
});

if (shots)
  for (const size of [
    [390, 844],
    [1280, 800]
  ])
    for (const look of ['original light', 'original dark', 'corner-diner light'])
      await step(`picture ${size[0]} ${look}`, size, async (page) => {
        await open(page);
        const [value, mode] = look.split(' ');
        await page.evaluate(
          ([v, dark]) => {
            document.documentElement.setAttribute('data-explore-theme', v);
            document.documentElement.classList.toggle('dark', dark);
          },
          [value, mode === 'dark']
        );
        await page.screenshot({ path: `${shots}/${engine}-top-${size[0]}-${value}-${mode}.png` });
        await picker(page).evaluate((el) => el.scrollIntoView({ block: 'center' }));
      });

await browser.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
