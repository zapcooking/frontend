import { describe, expect, it } from 'vitest';
import {
  readableLongformText,
  structuredContentMarkdown,
  structuredContentText
} from './structuredLongform';
import { getRecipeOgMeta } from './recipeOgMeta';
import { longformCard } from './landing/content';
import { storySummary } from './landing/storyEligibility';

// Shaped like a GrubSeal venue listing as published to relays.
const COVER = 'https://image.nostr.build/cover.jpg';
const listing = (fields: Record<string, unknown> = {}) =>
  JSON.stringify({
    name: 'The Duo Coffee & Cocktail bar',
    neighborhood: 'Flushing',
    city: 'New York',
    location: 'New York, Flushing',
    address: '',
    cuisine: ['Coffee', 'cocktails'],
    category: 'food',
    priceRange: '$$',
    photo: COVER,
    photos: [COVER, 'https://image.nostr.build/inside.jpg'],
    video: '',
    description: 'Really interesting place with a nice ambiance.',
    website: '#',
    acceptsBtc: false,
    ...fields
  });

describe('structuredContentText', () => {
  it('reads the description, then the location', () => {
    expect(structuredContentText(listing())).toBe('Really interesting place with a nice ambiance.');
    expect(structuredContentText(listing({ description: '' }))).toBe('New York, Flushing');
    expect(structuredContentText(JSON.stringify({ name: 'x' }))).toBe('');
    // GrubSeal writes this when the author leaves the description blank
    expect(structuredContentText(listing({ description: 'No description available' }))).toBe(
      'New York, Flushing'
    );
  });

  it('leaves markdown and broken JSON alone', () => {
    expect(structuredContentText('# Pancakes\n\nFluffy.')).toBeNull();
    expect(structuredContentText('{"name": "cut off')).toBeNull();
    expect(structuredContentText('[1, 2]')).toBeNull();
    expect(readableLongformText('# Pancakes')).toBe('# Pancakes');
  });
});

describe('structuredContentMarkdown', () => {
  it('renders a listing as description, details and extra photos', () => {
    const md = structuredContentMarkdown(listing({ acceptsBtc: true }), [COVER]);
    expect(md).toBe(
      [
        'Really interesting place with a nice ambiance.',
        '- **Location:** New York, Flushing\n- **Cuisine:** Coffee, cocktails\n- **Price:** $$\n- **Accepts bitcoin**',
        '![](https://image.nostr.build/inside.jpg)'
      ].join('\n\n')
    );
    expect(md).not.toContain('{');
  });

  it('links a real website and skips placeholders like "#"', () => {
    expect(structuredContentMarkdown(listing({ website: 'https://duo.example/menu' }))).toContain(
      '- **Website:** [duo.example/menu](https://duo.example/menu)'
    );
    expect(structuredContentMarkdown(listing())).not.toContain('Website');
  });

  it('returns null for markdown content', () => {
    expect(structuredContentMarkdown('# Pancakes\n\nFluffy.')).toBeNull();
  });
});

describe('listing surfaces', () => {
  const event = {
    id: 'a'.repeat(64),
    pubkey: 'b'.repeat(64),
    kind: 30023,
    created_at: 1_800_000_000,
    sig: '',
    content: listing(),
    tags: [
      ['d', 'the-duo'],
      ['title', 'The Duo Coffee & Cocktail bar'],
      ['t', 'grubseal-venue'],
      ['t', 'food'],
      ['image', COVER]
    ]
  };

  it('share previews describe the venue instead of printing JSON', () => {
    expect(getRecipeOgMeta(event).description).toBe(
      'Really interesting place with a nice ambiance.'
    );
  });

  it('landing story cards summarize the venue instead of printing JSON', () => {
    const card = longformCard(event);
    expect(card?.summary).toBe('Really interesting place with a nice ambiance.');
    expect(storySummary(card!)).toBe('Really interesting place with a nice ambiance.');

    const bare = longformCard({ ...event, content: JSON.stringify({ name: 'Chick Chick' }) });
    expect(bare?.summary).toBeUndefined();
    expect(storySummary(bare!)).toBeUndefined();
  });
});
