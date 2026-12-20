/** Reading a blog's homepage and finding a proof in it. Every blog here is made up. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { blogAddress, blogCode, codeHtml, linkHtml } from './blogAddress';
import { findProof, looksLikeChallenge, readHomepage } from './blogPage.server';

describe('the address someone types', () => {
  it('is turned into a homepage', () => {
    for (const typed of [
      'made-up.blog',
      ' Made-Up.blog ',
      'https://made-up.blog/',
      'https://made-up.blog/?a=1#b'
    ])
      expect(blogAddress(typed)).toEqual({
        ok: true,
        url: 'https://made-up.blog/',
        host: 'made-up.blog',
        site: 'made-up.blog'
      });
    expect(blogAddress('http://www.made-up.blog')).toMatchObject({
      url: 'http://www.made-up.blog/',
      site: 'made-up.blog'
    });
    expect(blogAddress('www.blog')).toMatchObject({ site: 'www.blog' });
  });
  it('is refused when it isn’t a blog of its own', () => {
    for (const typed of [
      '',
      'blog',
      'localhost',
      'localhost.',
      'made-up.blog.',
      '127.0.0.1',
      '8.8.8.8',
      '2130706433',
      '[::1]',
      'made-up.blog:8080',
      'user:pass@made-up.blog',
      'ftp://made-up.blog',
      'javascript:alert(1)'
    ])
      expect(blogAddress(typed), typed).toEqual({ ok: false, reason: 'invalid' });
    for (const typed of ['site.com/@name', 'https://made-up.blog/about'])
      expect(blogAddress(typed), typed).toEqual({ ok: false, reason: 'path' });
  });
});

describe('finding the proof', () => {
  const link = 'https://zap.cooking/kitchen/testcook';
  const code = 'c0de'.repeat(8);
  const START = '<!doctype html><html><head><title>Blog</title></head><body>';
  const find = (body: string, head = '') =>
    findProof(
      `<!doctype html><html><head><title>Blog</title>${head}</head><body>${body}</body></html>`,
      {
        link,
        code
      }
    );

  it('accepts the two lines we give out, anywhere they belong', () => {
    expect(find(`<footer><p>Hi ${linkHtml('testcook')}</p></footer>`)).toBe('link');
    expect(find('', codeHtml(code))).toBe('code');
    expect(find(`<A REL="nofollow ME noopener" HREF=" ${link} ">x</A>`)).toBe('link');
    expect(find(`<a href="https&#58;//zap.cooking/kitchen/testcook" rel=me>x</a>`)).toBe('link');
    // Left out tags, as many real pages have.
    expect(findProof(`${codeHtml(code)}<p>Hi`, { link, code })).toBe('code');
  });

  const no: Record<string, string> = {
    'a plain link': `<a href="${link}">x</a>`,
    'another rel': `<a href="${link}" rel="menu nofollow">x</a>`,
    'someone else’s link': '<a href="https://zap.cooking/kitchen/other" rel="me">x</a>',
    'a name that starts with theirs': `<a href="${link}2" rel="me">x</a>`,
    'a page below theirs': `<a href="${link}/x" rel="me">x</a>`,
    'extra after the address': `<a href="${link}?a=1" rel="me">x</a>`,
    'another website': '<a href="https://zap.cooking.evil.example/kitchen/testcook" rel="me">x</a>',
    http: `<a href="http://zap.cooking/kitchen/testcook" rel="me">x</a>`,
    'another kind of tag': `<link href="${link}" rel="me"><svg><a href="${link}" rel="me">x</a></svg>`,
    'a comment': `<!-- <a href="${link}" rel="me">x</a> -->`,
    'a script': `<script>const x = '<a href="${link}" rel="me">x</a>'</script>`,
    'a template': `<template><a href="${link}" rel="me">x</a></template>`,
    noscript: `<noscript><a href="${link}" rel="me">x</a></noscript>`,
    'a text box': `<textarea><a href="${link}" rel="me">x</a></textarea>`,
    'written as text': `&lt;a href="${link}" rel="me"&gt;`,
    'inside an attribute': `<p title='<a href="${link}" rel="me">x</a>'>x</p>`,
    'the code in the body': codeHtml(code),
    'the code as text': code
  };
  for (const [what, body] of Object.entries(no))
    it(`doesn't accept ${what}`, () => expect(find(body)).toBeNull());

  it('doesn’t accept a different code, or one hidden in the header', () => {
    for (const head of [
      codeHtml('d'.repeat(32)),
      codeHtml(`${code}0`),
      `<!-- ${codeHtml(code)} -->`,
      `<template>${codeHtml(code)}</template>`,
      `<noscript>${codeHtml(code)}</noscript>`,
      `<meta name="description" content="${code}">`
    ])
      expect(find('', head), head).toBeNull();
  });

  it('doesn’t look for a link when the account has no name', () =>
    expect(findProof(linkHtml('testcook'), { link: null, code })).toBeNull());

  describe('gives up quickly on a page made to be slow', () => {
    const names = (n: number, from = 0) =>
      Array.from({ length: n }, (_, i) => `a${(from + i).toString(36)}`).join(' ');
    const pages: [string, () => string][] = [
      ['too deep', () => '<div>'.repeat(500_000)],
      ['links in a table', () => '<table><a>'.repeat(500_000)],
      ['bold in paragraphs', () => '<p><b>'.repeat(500_000)],
      ['paragraphs that only close', () => '</p>'.repeat(500_000)],
      ['tags that never close', () => '<br>'.repeat(500_000)],
      ['those in a table', () => '<table>' + 'a<br>'.repeat(500_000)],
      ['one tag with very many attributes', () => `<b ${names(500_000)}>`],
      ['a closing tag with them', () => `</b ${names(500_000)}>`],
      ['comments', () => `<b><p>${'<!>'.repeat(500_000)}</b>`],
      ['the body again and again', () => '<body>'.repeat(500_000)],
      ['closing tags for nothing, deep down', () => '<x>'.repeat(490) + '</y>'.repeat(1_000_000)],
      [
        // Each time fills one piece exactly, so it's never deep between two pieces.
        'the same, going in and out',
        () =>
          ' '.repeat(4096 - START.length) +
          `${'<x>'.repeat(490)}${'</x>'.repeat(490)}`.padEnd(4096).repeat(300)
      ],
      ['a short page that is too deep', () => '<x>'.repeat(600)],
      [
        'the same tag again and again, each with new ones',
        () => Array.from({ length: 5000 }, (_, i) => `<body ${names(100, i * 100)}>`).join('')
      ]
    ];
    for (const [what, page] of pages)
      it(what, () => {
        const body = page();
        const started = Date.now();
        expect(() => find(body)).toThrow('too much to read');
        expect(Date.now() - started).toBeLessThan(3000);
      });
  });

  it('reads a long page with one deep part', () => {
    const deep = '<div>'.repeat(490) + '</div>'.repeat(490);
    expect(find(deep + 'A long story. '.repeat(150_000) + linkHtml('testcook'))).toBe('link');
  });

  it('moves very many elements quickly', () => {
    const started = Date.now();
    expect(find(`<b><p>${'<br>'.repeat(90_000)}${linkHtml('testcook')}</b>`)).toBe('link');
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('reads an ordinary page with a very full tag', () => {
    const full = Array.from({ length: 300 }, (_, i) => `data-a${i}="x"`).join(' ');
    expect(find(`<div ${full}>${linkHtml('testcook')}</div>`)).toBe('link');
  });

  it('finds the proof wherever it is in the page', () => {
    // The page is read in pieces, so a proof can be cut anywhere.
    const line = linkHtml('testcook');
    for (let before = 4096 - line.length - 120; before < 4100; before++)
      expect(find(`${' '.repeat(before)}${line}`), String(before)).toBe('link');
    expect(find(`<table>${line}<tr><td>x</td></tr></table>`)).toBe('link');
    expect(find(`<p><b>x<p>${line}</b>y`)).toBe('link');
  });

  it('reads a very long page', () =>
    expect(find('<p><a href="/x">A recipe</a></p>'.repeat(20_000) + linkHtml('testcook'))).toBe(
      'link'
    ));

  it('has a different code for each account and each blog', async () => {
    const codes = await Promise.all([
      blogCode('a'.repeat(64), 'one.blog'),
      blogCode('a'.repeat(64), 'two.blog'),
      blogCode('b'.repeat(64), 'one.blog'),
      blogCode('a'.repeat(64), 'one.blog')
    ]);
    expect(new Set(codes).size).toBe(3);
    expect(codes[0]).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('opening the homepage', () => {
  const opened: { url: string; init: RequestInit }[] = [];
  /** Answers by address. Anything else isn't there. */
  function web(pages: Record<string, () => Response>) {
    opened.length = 0;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      opened.push({ url, init });
      if (!pages[url]) throw new Error(`nothing at ${url}`);
      return pages[url]();
    });
  }
  afterEach(() => vi.unstubAllGlobals());

  const page = (text = '<p>Hi</p>', init: ResponseInit = {}) =>
    new Response(text, { headers: { 'Content-Type': 'text/html; charset=utf-8' }, ...init });
  const to =
    (location: string, status = 301) =>
    () =>
      new Response(null, { status, headers: { Location: location } });

  it('reads one page, and says who it is', async () => {
    web({ 'https://made-up.blog/': () => page() });
    expect(await readHomepage('https://made-up.blog/')).toEqual({
      state: 'page',
      url: 'https://made-up.blog/',
      html: '<p>Hi</p>'
    });
    expect(opened).toHaveLength(1);
    expect((opened[0].init.headers as Record<string, string>)['User-Agent']).toBe(
      'ZapCookingBot/1.0 (+https://zap.cooking)'
    );
  });

  it('follows http to https, and between plain and www', async () => {
    web({
      'http://made-up.blog/': to('https://made-up.blog/'),
      'https://made-up.blog/': to('https://www.made-up.blog/'),
      'https://www.made-up.blog/': () => page()
    });
    expect(await readHomepage('http://made-up.blog/')).toMatchObject({
      state: 'page',
      url: 'https://www.made-up.blog/'
    });
    web({
      'https://www.made-up.blog/': to('//made-up.blog'),
      'https://made-up.blog/': () => page()
    });
    expect(await readHomepage('https://www.made-up.blog/')).toMatchObject({ state: 'page' });
  });

  for (const elsewhere of [
    'https://other.blog/',
    'https://blog.made-up.blog/',
    'https://made-up.blog.evil.example/',
    'https://made-up.blog/en/',
    'https://made-up.blog/?page=2',
    'https://made-up.blog:8443/',
    'https://a:b@made-up.blog/',
    'http://made-up.blog/',
    'http://www.made-up.blog/'
  ])
    it(`doesn't open ${elsewhere} when sent there`, async () => {
      web({ 'https://made-up.blog/': to(elsewhere), [elsewhere]: () => page() });
      expect((await readHomepage('https://made-up.blog/')).state).toBe('moved');
      expect(opened).toHaveLength(1);
    });

  for (const inside of [
    'http://127.0.0.1/',
    'http://10.0.0.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://localhost/',
    'file:///etc/passwd'
  ])
    it(`never opens ${inside}`, async () => {
      web({ 'https://made-up.blog/': to(inside), [inside]: () => page() });
      expect((await readHomepage('https://made-up.blog/')).state).toBe('failed');
      expect(opened).toHaveLength(1);
      expect((await readHomepage(inside)).state).toBe('failed');
      expect(opened).toHaveLength(1);
    });

  it('knows a block from a page that didn’t load', async () => {
    const state = async (answer: () => Response) => {
      web({ 'https://made-up.blog/': answer });
      return (await readHomepage('https://made-up.blog/')).state;
    };
    for (const status of [401, 403, 429])
      expect(await state(() => page('', { status })), String(status)).toBe('blocked');
    const challenge = { 'Content-Type': 'text/html', 'cf-mitigated': 'challenge' };
    expect(await state(() => page('', { status: 503, headers: challenge }))).toBe('blocked');
    expect(await state(to('/.well-known/sgcaptcha/?r=%2F', 302))).toBe('blocked');
    for (const status of [404, 410, 500, 503])
      expect(await state(() => page('', { status })), String(status)).toBe('failed');
    expect(await state(() => page('{}', { headers: { 'Content-Type': 'application/json' } }))).toBe(
      'failed'
    );
    expect(await state(to('https://made-up.blog/'))).toBe('failed');
    expect(
      await state(() => {
        throw new TypeError('no such host');
      })
    ).toBe('failed');
  });

  it('stops at 5 MB', async () => {
    const limit = 5 * 1024 * 1024;
    web({ 'https://made-up.blog/': () => page('a'.repeat(limit)) });
    expect((await readHomepage('https://made-up.blog/')).state).toBe('page');
    let sent = 0;
    const endless = new ReadableStream({
      pull(c) {
        sent += 65536;
        c.enqueue(new Uint8Array(65536));
      }
    });
    web({
      'https://made-up.blog/': () =>
        new Response(endless, { headers: { 'Content-Type': 'text/html' } })
    });
    expect((await readHomepage('https://made-up.blog/')).state).toBe('failed');
    expect(sent).toBeLessThan(limit + 200_000);
  });

  it('stops after 20 seconds, however slowly the blog answers', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());
    vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
      init.signal?.throwIfAborted();
      return page();
    });
    expect((await readHomepage('https://made-up.blog/')).state).toBe('failed');
    expect(timeout).toHaveBeenCalledWith(20_000);
    timeout.mockRestore();
  });

  it('only takes a small page for a challenge', () => {
    const marker = '<script src="/_Incapsula_Resource?x=1"></script>';
    expect(looksLikeChallenge(marker)).toBe(true);
    expect(looksLikeChallenge(marker + 'a recipe '.repeat(10_000))).toBe(false);
    expect(looksLikeChallenge('<p>Hi</p>')).toBe(false);
  });
});
