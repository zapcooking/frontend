// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import BellIcon from './BellIcon.svelte';
import BookmarkIcon from './BookmarkIcon.svelte';
import CommentIcon from './CommentIcon.svelte';
import HeartIcon from './HeartIcon.svelte';
import MentionIcon from './MentionIcon.svelte';
import RefreshIcon from './RefreshIcon.svelte';
import RepostIcon from './RepostIcon.svelte';
import ZapIcon from './ZapIcon.svelte';

const solid = { BellIcon, BookmarkIcon, CommentIcon, HeartIcon, ZapIcon };
const lines = { MentionIcon, RefreshIcon, RepostIcon };
function draw(Icon: any, props = {}) {
  document.body.replaceChildren();
  new Icon({ target: document.body, props });
  return document.querySelector('svg')!;
}
afterEach(() => document.body.replaceChildren());

for (const [name, Icon] of Object.entries(solid)) {
  it(`${name} is hollow until it is filled`, () => {
    expect(draw(Icon).getAttribute('fill')).toBe('none');
    expect(draw(Icon, { weight: 'fill', color: '#f00' }).getAttribute('fill')).toBe('#f00');
  });
}

for (const [name, Icon] of Object.entries(lines)) {
  it(`${name}, all lines, gets heavier and is never filled in`, () => {
    const usual = Number(draw(Icon).getAttribute('stroke-width'));
    const svg = draw(Icon, { weight: 'fill' });
    expect(svg.getAttribute('fill')).toBe('none');
    expect(Number(svg.getAttribute('stroke-width'))).toBeGreaterThan(usual);
  });
}

for (const [name, Icon] of Object.entries({ ...solid, ...lines })) {
  it(`${name} adds no text and takes a class`, () => {
    const svg = draw(Icon, { size: 16, class: 'animate-spin' });
    expect(document.body.textContent).toBe('');
    expect([svg.getAttribute('width'), svg.getAttribute('class')]).toEqual(['16', 'animate-spin']);
  });
}
