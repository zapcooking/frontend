import { describe, expect, it } from 'vitest';
import { MAX_LINKS, isOnBlog, readLinks, readMore } from './links';

const link = (url: unknown, title: unknown = 'Soup', image: unknown = '') => ({
  title,
  image,
  url
});

describe('reading links from a record anyone could have written', () => {
  it('keeps the order, once each, and 50 at most', () => {
    const many = Array.from({ length: 60 }, (_, i) => link(`https://a.blog/${i}`));
    expect(readLinks([...many.slice(0, 2), ...many])).toEqual(many.slice(0, MAX_LINKS));
    expect(readMore(many)).toHaveLength(4);
  });

  it('takes plain https addresses only', () => {
    for (const bad of [
      'http://a.blog/',
      'javascript:alert(1)',
      'data:text/html,x',
      '//a.blog/',
      '/recipe/1',
      'https://user:pass@a.blog/',
      'https://a.blog:8443/',
      'https://localhost/',
      `https://a.blog/${'x'.repeat(500)}`,
      '',
      7,
      null
    ])
      expect([readLinks([link(bad)]), readMore([link(bad)])], String(bad)).toEqual([[], []]);
    expect(readLinks([link('  HTTPS://A.blog/Soup ')])[0].url).toBe('https://a.blog/Soup');
  });

  it('drops a photo it can’t use, and keeps the link', () => {
    expect(readLinks([link('https://a.blog/', 'Soup', 'javascript:alert(1)')])).toEqual([
      link('https://a.blog/')
    ]);
  });

  it('needs a title that can be seen, on one line, and shortens a long one', () => {
    const title = (t: unknown) => readLinks([link('https://a.blog/', t)])[0]?.title;
    for (const bad of ['', '  ', '\u200b\u202e', 5, null, {}]) expect(title(bad)).toBeUndefined();
    expect(title('  Soup\n\tof \u202ethe\u202c day ')).toBe('Soup of the day');
    expect(title('🍲'.repeat(200))).toBe(`${'🍲'.repeat(119)}…`);
    // Joined emoji and accents stay as they are.
    expect(title('👩‍🍳 Crème')).toBe('👩‍🍳 Crème');
  });

  it('reads nothing from anything else', () => {
    for (const odd of [undefined, null, 'https://a.blog/', {}, [null, 3, 'x', []]])
      expect([readLinks(odd), readMore(odd)]).toEqual([[], []]);
  });
});

it('knows what’s on a blog', () => {
  const on = (url: string) => isOnBlog(url, 'www.a.blog');
  expect(['https://a.blog/x', 'https://www.a.blog/', 'http://a.blog/'].map(on)).toEqual([
    true,
    true,
    true
  ]);
  for (const url of ['https://b.blog/', 'https://x.a.blog/', 'https://a.blog.b.example/', 'x', ''])
    expect(on(url), url).toBe(false);
  expect(isOnBlog('https://a.blog/', null)).toBe(false);
});
