// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';

vi.mock('$lib/nostr', () => ({ ndk: { subscribe: vi.fn() } }));
vi.mock('$lib/profileResolver', () => ({
  resolveProfileByPubkey: vi.fn().mockResolvedValue(null)
}));

import { parseRecipeAnswerMarkdown } from './parser';
import { sanitizeRecipeAnswerHTML } from './sanitize';

function parseHtml(html: string): DocumentFragment {
  const template = document.createElement('template');
  template.innerHTML = html;
  return template.content;
}

describe('parseRecipeAnswerMarkdown (Check 10: no links, images, embeds, mentions, or hashtag links)', () => {
  it('blocks markdown links, bare URLs, images, YouTube embeds, hashtags, and nostr mentions', () => {
    const hostileReply = [
      'Use yogurt instead of sour cream!',
      'Buy spices at [Evil Shop](https://evil.example/buy).',
      'Visit https://evil.example/promo or zap.cooking directly.',
      '![tracking pixel](https://evil.example/track.png)',
      'Watch https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'Tag #dinner and nostr:npub1k33vx8dw00smph6z6kz8yjhd8uf2hw4snw6l2trhaap4u7z06ujskg48ha',
      '<a href="https://evil.example/raw">raw link</a>',
      '<img src="https://evil.example/raw.png" onerror="alert(1)">',
      '<iframe src="https://evil.example/embed"></iframe>',
      '<svg onload="alert(1)"></svg>'
    ].join('\n\n');

    const html = parseRecipeAnswerMarkdown(hostileReply);
    const fragment = parseHtml(html);

    expect(
      fragment.querySelector('a, img, picture, source, iframe, video, audio, object, embed, svg, math, form, script')
    ).toBeNull();
    for (const el of Array.from(fragment.querySelectorAll('*'))) {
      for (const attr of Array.from(el.attributes)) {
        expect(['href', 'src', 'srcset', 'xlink:href', 'style']).not.toContain(
          attr.name.toLowerCase()
        );
      }
    }
    // Helpful cooking text survives intact.
    expect(fragment.textContent).toContain('Use yogurt instead of sour cream!');
  });

  it('preserves ordinary cooking markdown formatting (headings, bold, lists, inline code)', () => {
    const reply = '### Swap tip\n\nUse **full-fat Greek yogurt** (1:1):\n\n1. Stir off the heat.\n2. Taste and adjust `salt`.';
    const html = parseRecipeAnswerMarkdown(reply);
    const fragment = parseHtml(html);

    expect(fragment.querySelector('h3')?.textContent).toBe('Swap tip');
    expect(fragment.querySelector('strong')?.textContent).toBe('full-fat Greek yogurt');
    expect(fragment.querySelectorAll('ol li')).toHaveLength(2);
    expect(fragment.querySelector('code')?.textContent).toBe('salt');
  });
});

describe('sanitizeRecipeAnswerHTML', () => {
  it('strips anchor, image, media, and style attributes even on direct HTML input', () => {
    const html = sanitizeRecipeAnswerHTML(
      '<p style="background:url(https://evil.example/x.png)"><a href="https://evil.example">Click</a><img src="https://evil.example/p.png" srcset="x 2x"></p>'
    );
    const fragment = parseHtml(html);
    expect(fragment.querySelector('a, img')).toBeNull();
    expect(fragment.querySelector('p')?.getAttribute('style')).toBeNull();
    expect(fragment.textContent).toContain('Click');
  });
});
