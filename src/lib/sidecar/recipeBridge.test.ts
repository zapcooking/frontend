import { describe, expect, it, vi } from 'vitest';
import type { NDKEvent } from '@nostr-dev-kit/ndk';

vi.mock('$app/environment', () => ({ browser: false, dev: false, building: false }));

import {
  MAX_RECIPE_IMAGES,
  buildRecipeEventTags,
  buildRecipeMarkdown,
  createEmptyRecipeState,
  filterRecipeTagSuggestions,
  normalizeRecipeTag,
  recipeDraftInputFromState,
  recipeStateFromDraft,
  recipeStateFromEvent,
  splitPastedLines
} from './recipeBridge';

describe('recipeBridge', () => {
  it('normalizes tags against the built-in 150+ catalog and filters suggestions', () => {
    const italian = normalizeRecipeTag('#italian');
    expect(italian?.title.toLowerCase()).toBe('italian');
    expect(italian?.emoji).toBeTruthy();

    const custom = normalizeRecipeTag('Grandma Secret');
    expect(custom).toEqual({ title: 'Grandma Secret' });

    const suggestions = filterRecipeTagSuggestions('ita', italian ? [italian] : []);
    expect(suggestions.every((t) => t.title.toLowerCase() !== 'italian')).toBe(true);
  });

  it('splits multi-line pasted ingredients and directions cleanly', () => {
    expect(
      splitPastedLines('- 2 cups flour\n• 1 tsp salt\n1. Mix well\n2) Bake 20m\n\n* Serve warm')
    ).toEqual(['2 cups flour', '1 tsp salt', 'Mix well', 'Bake 20m', 'Serve warm']);
  });

  it('builds NIP-23 recipe markdown and tags preserving source imeta, alt text, sourceUrl, and otherSections', () => {
    const state = {
      ...createEmptyRecipeState(),
      title: 'Garlic Pasta',
      summary: 'Quick weeknight pasta',
      images: ['https://cdn.example/cover.jpg', 'https://cdn.example/step2.jpg'],
      imageAlts: {
        'https://cdn.example/cover.jpg': 'Updated bowl of garlic pasta',
        'https://cdn.example/step2.jpg': 'Simmering garlic oil'
      },
      sourceImetaTags: new Map([
        [
          'https://cdn.example/cover.jpg',
          [
            'imeta',
            'url https://cdn.example/cover.jpg',
            'm image/jpeg',
            'dim 1200x800',
            'alt Old alt'
          ]
        ]
      ]),
      tags: [{ title: 'Italian', emoji: '🇮🇹' }, { title: 'Quick' }],
      preptime: '10 min',
      cooktime: '15 min',
      servings: '2',
      chefsnotes: 'Use fresh garlic.',
      ingredients: ['200g spaghetti', '4 cloves garlic'],
      directions: ['Boil pasta', 'Toss with garlic oil'],
      additionalMarkdown: 'Great with parmesan.',
      sourceUrl: 'https://example.com/garlic-pasta',
      publishedAt: 1_700_000_000,
      otherSections: [{ after: 'Directions' as const, text: '## Storage\n\nKeeps 3 days refrigerated.' }]
    };

    const md = buildRecipeMarkdown(state);
    expect(md).toContain('## Ingredients');
    expect(md).toContain('- 200g spaghetti');
    expect(md).toContain('## Directions');
    expect(md).toContain('1. Boil pasta');
    expect(md).toContain('## Storage');
    expect(md).toContain('Keeps 3 days refrigerated.');
    expect(md).toContain('https://example.com/garlic-pasta');

    const tags = buildRecipeEventTags(state, 'garlic-pasta-abc12345');
    expect(tags).toContainEqual(['d', 'garlic-pasta-abc12345']);
    expect(tags).toContainEqual(['title', 'Garlic Pasta']);
    expect(tags).toContainEqual(['r', 'https://example.com/garlic-pasta']);
    expect(tags).toContainEqual(['published_at', '1700000000']);
    expect(tags).toContainEqual(['t', 'zapcooking']);
    expect(tags).toContainEqual(['t', 'zapcooking-garlic-pasta-abc12345']);
    expect(tags).toContainEqual(['t', 'zapcooking-italian']);
    expect(tags).toContainEqual(['t', 'zapcooking-quick']);
    expect(tags).toContainEqual(['summary', 'Quick weeknight pasta']);
    expect(tags).toContainEqual(['image', 'https://cdn.example/cover.jpg']);
    expect(tags).toContainEqual(['image', 'https://cdn.example/step2.jpg']);

    // Existing source imeta preserves m & dim while replacing alt
    const coverImeta = tags.find(
      (t) => t[0] === 'imeta' && t.includes('url https://cdn.example/cover.jpg')
    );
    expect(coverImeta).toContain('m image/jpeg');
    expect(coverImeta).toContain('dim 1200x800');
    expect(coverImeta).toContain('alt Updated bowl of garlic pasta');

    // New image gets fresh alt-only imeta row
    const step2Imeta = tags.find(
      (t) => t[0] === 'imeta' && t.includes('url https://cdn.example/step2.jpg')
    );
    expect(step2Imeta).toEqual([
      'imeta',
      'url https://cdn.example/step2.jpg',
      'alt Simmering garlic oil'
    ]);
  });

  it('preserves >MAX_RECIPE_IMAGES existing pictures and scopes publishedAt/sourceUrl to own recipes', () => {
    const many = Array.from({ length: 15 }, (_, i) => `https://cdn.example/${i}.jpg`);
    expect(many.length).toBeGreaterThan(MAX_RECIPE_IMAGES);
    const draftState = recipeStateFromDraft(
      {
        id: 'draft_1',
        title: 'Soup',
        images: many,
        imageAlts: { 'https://cdn.example/0.jpg': 'Bowl' },
        tags: [{ title: 'Soup' }],
        summary: 'Warm',
        chefsnotes: '',
        preptime: '5m',
        cooktime: '20m',
        servings: '4',
        ingredients: ['Water'],
        directions: ['Boil'],
        additionalMarkdown: '',
        publishedAt: 1_710_000_000,
        createdAt: 1,
        updatedAt: 2
      },
      'a'.repeat(64)
    );
    expect(draftState.images).toHaveLength(15);
    expect(draftState.publishedAt).toBe(1_710_000_000);
    expect(draftState.address).toContain(`30023:${'a'.repeat(64)}:`);
    const roundTrippedDraft = recipeDraftInputFromState(draftState);
    expect(roundTrippedDraft.images).toHaveLength(15);
    expect(roundTrippedDraft.publishedAt).toBe(1_710_000_000);
    expect(buildRecipeEventTags(draftState, 'soup').filter((t) => t[0] === 'image')).toHaveLength(15);

    const mockEvent = {
      kind: 30023,
      pubkey: 'a'.repeat(64),
      content:
        '## Ingredients\n\n- 1 egg\n\n## Directions\n\n1. Fry egg\n\n## Custom\n\nKeep me.',
      tags: [
        ['d', 'fried-egg'],
        ['title', 'Fried Egg'],
        ['r', 'https://blog.example/fried-egg'],
        ['published_at', '1705000000'],
        ['t', 'zapcooking'],
        ['t', 'zapcooking-fried-egg'],
        ['t', 'zapcooking-breakfast'],
        ...many.map((url) => ['image', url]),
        ['imeta', 'url https://cdn.example/0.jpg', 'm image/png', 'alt Sunny side up']
      ],
      tagValue: (name: string) => (name === 'd' ? 'fried-egg' : undefined)
    } as unknown as NDKEvent;

    // Own recipe preserves otherSections, publishedAt, sourceUrl, and all 15 existing images
    const ownParsed = recipeStateFromEvent(mockEvent, 'a'.repeat(64));
    expect('error' in ownParsed).toBe(false);
    if (!('error' in ownParsed)) {
      expect(ownParsed.title).toBe('Fried Egg');
      expect(ownParsed.images).toHaveLength(15);
      expect(ownParsed.imageAlts['https://cdn.example/0.jpg']).toBe('Sunny side up');
      expect(ownParsed.sourceImetaTags?.has('https://cdn.example/0.jpg')).toBe(true);
      expect(ownParsed.otherSections?.length).toBe(1);
      expect(ownParsed.publishedAt).toBe(1_705_000_000);
      expect(ownParsed.sourceUrl).toBe('https://blog.example/fried-egg');
    }

    // Somebody else's recipe drops otherSections, publishedAt, and sourceUrl so a fork starts fresh
    const otherParsed = recipeStateFromEvent(mockEvent, 'b'.repeat(64));
    expect('error' in otherParsed).toBe(false);
    if (!('error' in otherParsed)) {
      expect(otherParsed.images).toHaveLength(15);
      expect(otherParsed.otherSections).toBeUndefined();
      expect(otherParsed.publishedAt).toBeUndefined();
      expect(otherParsed.sourceUrl).toBe('');
    }
  });
});
