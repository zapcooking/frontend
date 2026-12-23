/** The blog reader keeps to its limits. Nothing here goes online, and every blog is made up. */
import { describe, expect, it } from 'vitest';
import { mayRead, parseRobots, readBlog } from './reader.mjs';

const HOME = 'https://made-up.blog/';
type Page = string | (() => Response) | undefined;

/** A pretend blog and clock. Each request takes 100 ms. */
function blog(pages: Record<string, Page>) {
  let clock = 0;
  const asked: { path: string; at: number; init: RequestInit }[] = [];
  return {
    asked,
    paths: () => asked.map((a) => a.path),
    run: (options: object = {}) =>
      readBlog({
        home: HOME,
        use: (text: string) =>
          text.includes('recipe') ? { state: 'read' } : { state: 'not a recipe' },
        now: () => clock,
        wait: async (ms: number) => void (clock += ms),
        fetch: async (url: string, init: RequestInit) => {
          asked.push({ path: url.replace(/^https:\/\/made-up\.blog/, ''), at: clock, init });
          clock += 100;
          const page = pages[url.replace(/^https:\/\/made-up\.blog/, '')];
          if (page === undefined) return new Response('', { status: 404 });
          return typeof page === 'string' ? new Response(page) : page();
        },
        ...options
      } as never)
  };
}
const status = (code: number) => () => new Response('', { status: code });
const to = (url: string) => () => new Response(null, { status: 301, headers: { Location: url } });
const sitemap = (...urls: string[]) =>
  `<urlset>${urls.map((u, i) => `<url><loc>${HOME}${u}</loc><lastmod>2020-01-${String(i + 1).padStart(2, '0')}</lastmod></url>`).join('')}</urlset>`;
const list = (...paths: string[]) => paths.map((p) => ({ url: HOME + p }));

describe('robots.txt', () => {
  const rules = (text: string) => parseRobots(text);
  const may = (text: string, path: string) => mayRead(rules(text), HOME + path);
  it('is followed, longest rule first', () => {
    const text =
      'User-agent: *\nDisallow: /private\nAllow: /private/cake\nDisallow: /*?print=\nDisallow: /*.pdf$';
    expect(may(text, 'cake')).toBe(true);
    expect(may(text, 'private/x')).toBe(false);
    expect(may(text, 'private/cake')).toBe(true);
    expect(may(text, 'cake?print=1')).toBe(false);
    expect(may(text, 'a.pdf')).toBe(false);
    expect(may(text, 'a.pdf.html')).toBe(true);
    expect(may('User-agent: *\nDisallow: /', 'cake')).toBe(false);
    expect(may('User-agent: *\nDisallow:', 'cake')).toBe(true);
    expect(may('User-agent: *\nDisallow: /a\nAllow: /a', 'a')).toBe(true);
    expect(may('User-agent: *\nAllow: /private/cake\nDisallow: /private', 'private/cake')).toBe(
      true
    );
    expect(may('User-agent: *\nDisallow: /a$', 'a')).toBe(false);
    expect(may('User-agent: *\nDisallow: /a$', 'ab')).toBe(true);
  });
  it('uses our own group when there is one', () => {
    const text =
      'User-agent: *\nDisallow:\n\nUser-agent: other\nUser-agent: ZapCookingBot\nDisallow: /\nCrawl-delay: 9';
    const ours = 'User-agent: ZapCookingBot\nUser-agent: other\nDisallow: /';
    expect(may(ours, 'cake')).toBe(false);
    expect(may(text, 'cake')).toBe(false);
    expect(rules(text).pauseMs).toBe(9000);
    expect(may('User-agent: GPTBot\nDisallow: /', 'cake')).toBe(true);
  });
});

describe('reading a blog', () => {
  it('reads robots.txt, the sitemap, then each page, and says what each was', async () => {
    const b = blog({
      '/robots.txt': `Sitemap: ${HOME}all.xml`,
      '/all.xml': `<sitemapindex><sitemap><loc>${HOME}posts.xml</loc></sitemap></sitemapindex>`,
      '/posts.xml': sitemap('old', 'about', 'gone', 'category/cakes', 'new').replace(
        '</urlset>',
        '<url><loc>https://other.blog/x</loc></url><url><loc><![CDATA[https://www.made-up.blog/]]></loc></url></urlset>'
      ),
      '/old': 'recipe',
      '/new': 'recipe',
      '/about': 'hello'
    });
    const result = await b.run();
    expect(b.paths()).toEqual([
      '/robots.txt',
      '/all.xml',
      '/posts.xml',
      '/new',
      '/gone',
      '/about',
      '/old'
    ]);
    expect(result.pages).toEqual([
      { url: `${HOME}new`, state: 'read' },
      { url: `${HOME}gone`, state: "couldn't read", why: 'status 404' },
      { url: `${HOME}about`, state: 'not a recipe' },
      { url: `${HOME}old`, state: 'read' }
    ]);
    expect(result.stopped).toBe('');
  });
  it('gives each page its date from the sitemap', async () => {
    const dates: unknown[] = [];
    const b = blog({ '/sitemap.xml': sitemap('cake'), '/cake': 'recipe' });
    await b.run({
      use: (_: string, page: { date: string }) => (dates.push(page.date), { state: 'read' })
    });
    expect(dates).toEqual(['2020-01-01']);
  });
  it('uses the feed when there’s no sitemap', async () => {
    const b = blog({
      '/feed/': `<rss><channel><link>${HOME}</link><item><title>x</title><link>${HOME}cake</link></item></channel></rss>`,
      '/cake': 'recipe'
    });
    expect((await b.run()).pages).toEqual([{ url: `${HOME}cake`, state: 'read' }]);
  });
  it('says who it is, and waits between pages', async () => {
    const b = blog({ '/a': 'recipe', '/b': to('/c'), '/c': 'recipe' });
    await b.run({ pages: list('a', 'b') });
    for (const { init } of b.asked) {
      // It checks each new address itself, and never waits for good.
      expect(init.redirect).toBe('manual');
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(init.headers).toEqual({ 'User-Agent': 'ZapCookingBot/1.0 (+https://zap.cooking)' });
    }
    expect(b.paths()).toEqual(['/robots.txt', '/a', '/b', '/c']);
    const gaps = b.asked.slice(1).map((a, i) => a.at - b.asked[i].at);
    for (const gap of gaps) expect(gap).toBe(1600);
  });
  it('waits longer if the blog asks', async () => {
    const b = blog({ '/robots.txt': 'User-agent: *\nCrawl-delay: 30', '/a': 'recipe' });
    await b.run({ pages: list('a') });
    expect(b.asked[1].at - b.asked[0].at).toBe(30_100);
  });
  it('never opens a page robots.txt forbids, even when sent there', async () => {
    const b = blog({
      '/robots.txt': 'User-agent: *\nDisallow: /no',
      '/no': 'recipe',
      '/sent': to('/no'),
      '/away': to('https://other.blog/')
    });
    const { pages } = await b.run({ pages: list('no', 'sent', 'away') });
    expect(pages.map((p: { why?: string }) => p.why)).toEqual([
      'not allowed by robots.txt',
      'not allowed by robots.txt',
      'on another website'
    ]);
    expect(b.paths()).toEqual(['/robots.txt', '/sent', '/away']);
  });
  it('reads nothing when it can’t tell what’s allowed', async () => {
    for (const code of [401, 403, 429, 500, 503]) {
      const b = blog({ '/robots.txt': status(code), '/a': 'recipe' });
      expect((await b.run({ pages: list('a') })).stopped).toMatch(/robots\.txt/);
      expect(b.paths()).toEqual(['/robots.txt']);
    }
  });
  it('stops when the blog refuses', async () => {
    const slow = blog({ '/a': status(429), '/b': 'recipe' });
    expect((await slow.run({ pages: list('a', 'b') })).stopped).toBe('the blog refused us');
    expect(slow.paths()).not.toContain('/b');

    const pages = { '/a': status(403), '/b': status(403), '/c': status(403), '/d': 'recipe' };
    expect((await blog(pages).run({ pages: list('a', 'b', 'c', 'd') })).pages).toHaveLength(3);
    expect((await blog(pages).run({ pages: list('a', 'd', 'b', 'c') })).stopped).toBe('');
  });
  it('stops when the blog refuses its sitemaps or feed', async () => {
    const index = `<sitemapindex>${Array.from({ length: 60 }, (_, i) => `<sitemap><loc>${HOME}s${i}.xml</loc></sitemap>`).join('')}</sitemapindex>`;
    const refusing = (code: number) =>
      Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`/s${i}.xml`, status(code)]));
    for (const [code, asked] of [
      [429, 3],
      [403, 5]
    ]) {
      const b = blog({ '/robots.txt': '', '/sitemap.xml': index, ...refusing(code) });
      expect(await b.run()).toMatchObject({ stopped: 'the blog refused us', found: 0, pages: [] });
      expect(b.paths()).toHaveLength(asked);
    }
    // Pages it did tell us about aren't read either.
    const some = blog({
      '/robots.txt': `Sitemap: ${HOME}a.xml\nSitemap: ${HOME}b.xml`,
      '/a.xml': sitemap('cake'),
      '/b.xml': status(429),
      '/cake': 'recipe'
    });
    expect(await some.run()).toMatchObject({ stopped: 'the blog refused us', pages: [] });
    expect(some.paths()).not.toContain('/cake');
    const feed = blog({ '/robots.txt': '', '/feed/': status(429) });
    expect((await feed.run()).stopped).toBe('the blog refused us');
  });
  it('stops at 200 pages', async () => {
    const result = await blog({}).run({
      pages: list(...Array.from({ length: 201 }, (_, i) => `p${i}`))
    });
    expect(result.pages).toHaveLength(200);
    expect(result).toMatchObject({ found: 201, stopped: 'stopped at 200 pages' });
  });
  it('gives up on a page over 5 MB, or one that never answers', async () => {
    const b = blog({
      '/big': () => new Response('a'.repeat(5 * 1024 * 1024 + 1)),
      '/fits': () => new Response('recipe'.padEnd(5 * 1024 * 1024)),
      '/slow': () => {
        throw Object.assign(new Error(), { name: 'TimeoutError' });
      },
      '/loop': to('/loop')
    });
    const { pages } = await b.run({ pages: list('big', 'fits', 'slow', 'loop') });
    expect(pages.map((p: { why?: string }) => p.why)).toEqual([
      'over 5 MB',
      undefined,
      'over 20 seconds',
      'too many redirects'
    ]);
  });
});
