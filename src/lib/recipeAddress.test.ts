import { describe, expect, it, vi } from 'vitest';
import {
  recipeAddress,
  recipeCategories,
  recipeNameTag,
  recipePublishedAt,
  recipeSourceUrl
} from './recipeAddress';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);

describe('where a recipe is published', () => {
  it('a new one never shares an address, even with the same title', () => {
    const made = Array.from({ length: 200 }, () => recipeAddress(undefined, A, 'Onion Soup'));
    expect(new Set(made.map((m) => m.address)).size).toBe(200);
    for (const { address, identifier } of made) {
      expect(identifier).toMatch(/^onion-soup-[a-z0-9]{8}$/);
      expect(address).toBe(`30023:${A}:${identifier}`);
    }
  });

  it('publishing again keeps the address, whatever the title is now', () => {
    const first = recipeAddress(undefined, A, 'Soup');
    expect(recipeAddress(first.address, A, 'Leek Soup')).toEqual(first);
  });

  it('every copy of one draft gets the same, and other drafts get another', () => {
    const id = 'draft_1797707526123_k3j9x2a';
    const { identifier } = recipeAddress(undefined, A, 'Soup', id);
    expect(identifier).toBe('soup-123k3j9x2a');
    expect(recipeAddress(undefined, A, 'Soup', id).identifier).toBe(identifier);
    expect(recipeAddress(undefined, A, 'Soup', id.replace('k3', 'k4')).identifier).not.toBe(
      identifier
    );
    expect(recipeAddress(`30023:${A}:stew`, A, 'Soup', id).identifier).toBe('stew');
  });

  for (const identifier of ['soup', 'pasta:-weeknight', 'https://example.com/a?b=c:d', 'Süppe']) {
    it(`an edit keeps the address it already has: ${identifier}`, () => {
      const address = `30023:${A}:${identifier}`;
      expect(recipeAddress(address, A, 'New title')).toEqual({ address, identifier });
    });
  }

  for (const [what, existing] of [
    ["another cook's", `30023:${B}:soup`],
    ['another kind', `35000:${A}:soup`],
    ['one with no name', `30023:${A}:`],
    ['something unreadable', 'soup']
  ]) {
    it(`gets a new address instead of ${what}`, () => {
      expect(recipeAddress(existing, A, 'Soup').address).toMatch(
        new RegExp(`^30023:${A}:soup-[a-z0-9]{8}$`)
      );
    });
  }

  it('works for a title with a colon, spaces around it, or nothing usable', () => {
    expect(recipeAddress(undefined, A, ' Pasta: Weeknight ').identifier).toMatch(
      /^pasta-weeknight-[a-z0-9]{8}$/
    );
    expect(recipeAddress(undefined, A, ':').identifier).toMatch(/^[a-z0-9]{8}$/);
  });

  it('fills the random part even when some bytes are unusable', () => {
    let calls = 0;
    const spy = vi.spyOn(crypto, 'getRandomValues').mockImplementation((array: unknown) => {
      (array as Uint8Array).fill(calls++ ? 1 : 255);
      return array;
    });
    try {
      expect(recipeAddress(undefined, A, 'Soup').identifier).toBe('soup-bbbbbbbb');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('the categories on a recipe', () => {
  const titles = (d: string, title: string, ...t: string[]) =>
    recipeCategories([
      ['d', d],
      ['title', title],
      ['t', 'zapcooking'],
      ...t.map((v) => ['t', v])
    ]).map((c) => c.title.toLowerCase());

  it('a new recipe: all of them, without its name', () => {
    const { identifier } = recipeAddress(undefined, A, 'Soup');
    expect(
      titles(
        identifier,
        'Soup',
        recipeNameTag(identifier)[1],
        'zapcooking-soup',
        'zapcooking-vegan'
      )
    ).toEqual(['soup', 'vegan']);
  });

  it('an older one whose name tag is not its address', () => {
    const tags = ['zapcooking-vegan', 'zapcooking-main-course'];
    const want = ['vegan', 'main course'];
    // The colon was dropped from the address only.
    expect(
      titles('pasta-weeknight', 'Pasta: Weeknight', 'zapcooking-pasta:-weeknight', ...tags)
    ).toEqual(want);
    // Edited: the title moved on, the address stayed.
    expect(titles('soup', 'Leek Soup', 'zapcooking-leek-soup', ...tags)).toEqual(want);
    expect(titles('https://example.com/soup', 'Soup', 'zapcooking-soup', ...tags)).toEqual(want);
  });

  it('an older one with no name tag, or with it further down', () => {
    expect(titles('abc', 'Soup', 'zapcooking-vegan')).toEqual(['vegan']);
    expect(titles('abc', 'Soup', 'zapcooking-vegan', 'zapcooking-abc')).toEqual(['vegan']);
  });

  it('tagged with both prefixes: each once', () => {
    expect(
      titles(
        'soup',
        'Soup',
        'zapcooking-soup',
        'nostrcooking-soup',
        'zapcooking-vegan',
        'nostrcooking-vegan'
      )
    ).toEqual(['vegan']);
  });

  it('ignores tags that are not ours, and empty ones', () => {
    expect(titles('abc', '', 'food', 'zapcooking-', 'zapcooking-vegan')).toEqual(['vegan']);
  });
});

describe('what an edit keeps about where a recipe came from', () => {
  it('its first date, if it has a real one', () => {
    expect(recipePublishedAt([['published_at', '1425463200']])).toBe(1425463200);
    for (const bad of ['', '0', '-5', '1.5', 'soon', 'Infinity'])
      expect(recipePublishedAt([['published_at', bad]])).toBeUndefined();
    expect(recipePublishedAt([['published_at']])).toBeUndefined();
    expect(recipePublishedAt([])).toBeUndefined();
  });
  it('the page it was imported from, if that is a web address', () => {
    expect(recipeSourceUrl([['r', 'https://made-up.blog/soup/']])).toBe(
      'https://made-up.blog/soup/'
    );
    expect(recipeSourceUrl([['r', 'javascript:alert(1)']])).toBeUndefined();
    expect(recipeSourceUrl([['r']])).toBeUndefined();
    expect(recipeSourceUrl([])).toBeUndefined();
  });
});
