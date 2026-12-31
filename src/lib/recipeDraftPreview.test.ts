import { describe, expect, it, vi } from 'vitest';

vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable(null), userPublickey: writable('') };
});

import { recipeDraftPreviewEvent } from './recipeDraftPreview';
import type { RecipeDraft } from './draftStore';
import { extractAndGroupDirections, extractRecipeDetails } from './parser';
import { recipeCategories } from './recipeAddress';

const PUBKEY = 'a'.repeat(64);
const draft = (over: Partial<RecipeDraft> = {}): RecipeDraft => ({
  id: 'draft_1700000000000_abc1234',
  title: 'Tomato soup',
  images: ['https://example.com/soup.jpg'],
  imageAlts: { 'https://example.com/soup.jpg': 'A bowl of soup' },
  tags: [{ title: 'Soup' }],
  summary: 'Warm.',
  chefsnotes: 'Use ripe tomatoes.',
  preptime: '10 min',
  cooktime: '30 min',
  servings: '4',
  ingredients: ['1 kg tomatoes', ''],
  directions: ['Chop.', 'Simmer.'],
  additionalMarkdown: '',
  createdAt: 1,
  updatedAt: 2,
  ...over
});
const tag = (e: { tags: string[][] }, name: string) => e.tags.find((t) => t[0] === name)?.[1];

describe('recipeDraftPreviewEvent', () => {
  it('holds what the recipe page reads', () => {
    const e = recipeDraftPreviewEvent(draft(), PUBKEY);
    expect(e.kind).toBe(30023);
    expect(tag(e, 'title')).toBe('Tomato soup');
    expect(tag(e, 'summary')).toBe('Warm.');
    expect(tag(e, 'image')).toBe('https://example.com/soup.jpg');
    expect(recipeCategories(e.tags).map((t) => t.title)).toEqual(['Soup']);
    expect(extractRecipeDetails(e.content)).toMatchObject({ prepTime: '10 min', servings: '4' });
    expect(extractAndGroupDirections(e.content).directions[0].steps).toHaveLength(2);
    expect(e.content).toContain('- 1 kg tomatoes');
  });

  it('is not signed', () => {
    expect(recipeDraftPreviewEvent(draft(), PUBKEY).sig).toBeFalsy();
  });

  it('shows a published recipe being edited at its own address', () => {
    const e = recipeDraftPreviewEvent(draft({ address: `30023:${PUBKEY}:old-soup` }), PUBKEY);
    expect(tag(e, 'd')).toBe('old-soup');
  });

  it('copes with a draft that has barely been started', () => {
    const e = recipeDraftPreviewEvent(
      draft({ title: '', images: [], tags: [], ingredients: [], directions: [], preptime: '', cooktime: '', servings: '' }),
      PUBKEY
    );
    expect(tag(e, 'title')).toBe('Untitled recipe');
    expect(extractAndGroupDirections(e.content).directions).toEqual([]);
  });
});
