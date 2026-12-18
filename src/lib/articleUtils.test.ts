import { describe, expect, it, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: false }));

import { generatePreview } from './articleUtils';

const venue = (fields: Record<string, unknown>) =>
  JSON.stringify({
    name: 'Wildberry Pancakes & Cafe',
    neighborhood: 'New Eastside',
    city: 'Chicago',
    cuisine: ['Brunch'],
    photos: ['https://image.nostr.build/abc.jpg'],
    acceptsBtc: false,
    ...fields
  });

describe('generatePreview', () => {
  it('previews the description of a JSON venue listing, not the raw JSON', () => {
    const preview = generatePreview(venue({ description: 'Great pancakes, long line on weekends' }));
    expect(preview).toBe('Great pancakes, long line on weekends');
  });

  it('falls back to the location when a JSON listing has no description', () => {
    expect(generatePreview(venue({ description: '', location: 'Chicago, New Eastside' }))).toBe(
      'Chicago, New Eastside'
    );
    expect(generatePreview(venue({ description: '' }))).toBe('New Eastside, Chicago');
  });

  it('returns nothing rather than JSON when a listing has no readable text', () => {
    expect(generatePreview(JSON.stringify({ name: 'Chick Chick', acceptsBtc: false }))).toBe('');
  });

  it('still previews markdown, including content that only starts with a brace', () => {
    expect(generatePreview('# Title\n\nFirst **real** paragraph.')).toBe('Title');
    expect(generatePreview('{not json} but a sentence')).toBe('{not json} but a sentence');
  });
});
