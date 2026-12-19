// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { markProseImages, proseImageLightbox, proseImageUrls } from './proseImageLightbox';

function body(html: string): HTMLElement {
  const el = document.createElement('div');
  el.innerHTML = html;
  document.body.appendChild(el);
  return el;
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('markProseImages', () => {
  it('marks bare images as keyboard-reachable buttons and skips linked ones', () => {
    const el = body(
      '<p><img src="https://a.test/1.jpg" alt="Crust"></p>' +
        '<a href="https://b.test"><img src="https://a.test/2.jpg"></a>' +
        '<img src="https://a.test/3.jpg">'
    );
    expect(markProseImages(el)).toBe(2);
    const [first, linked, third] = Array.from(el.querySelectorAll('img'));
    expect(first.getAttribute('role')).toBe('button');
    expect(first.tabIndex).toBe(0);
    expect(first.hasAttribute('aria-label')).toBe(false); // alt names it
    expect(third.getAttribute('aria-label')).toBe('View image');
    expect(linked.hasAttribute('role')).toBe(false);
    expect(proseImageUrls(el)).toEqual(['https://a.test/1.jpg', 'https://a.test/3.jpg']);
  });

  it('does not re-mark images', () => {
    const el = body('<img src="https://a.test/1.jpg">');
    markProseImages(el);
    expect(markProseImages(el)).toBe(0);
  });
});

describe('proseImageLightbox', () => {
  it('opens on click and on Enter/Space, not on other keys or text', () => {
    const el = body('<p>Some text <img src="https://a.test/1.jpg"></p>');
    const open = vi.fn();
    const action = proseImageLightbox(el, open);
    const img = el.querySelector('img')!;

    img.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    img.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    img.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    img.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    el.querySelector('p')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(open).toHaveBeenCalledTimes(3);
    expect(open).toHaveBeenCalledWith('https://a.test/1.jpg');
    action.destroy();
  });

  it('marks images added after mount (translation, re-render)', async () => {
    const el = body('<p>Loading</p>');
    const open = vi.fn();
    const action = proseImageLightbox(el, open);
    el.innerHTML = '<img src="https://a.test/late.jpg">';
    await new Promise((r) => setTimeout(r, 0));
    el.querySelector('img')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(open).toHaveBeenCalledWith('https://a.test/late.jpg');
    action.destroy();
  });

  it('stops listening after destroy', () => {
    const el = body('<img src="https://a.test/1.jpg">');
    const open = vi.fn();
    proseImageLightbox(el, open).destroy();
    el.querySelector('img')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(open).not.toHaveBeenCalled();
  });
});
