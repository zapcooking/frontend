import { describe, expect, it, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', () => ({ ndk: { subscribe: () => () => {} } }));

import { advancedSearchFilters, containsSecretKey, dateToUnix } from './advancedSearch';
import { HOUSE_OBSERVER } from './nameSearch';

const form = { words: '', exclude: '', since: '', until: '', author: null };
const observer = `observer:${HOUSE_OBSERVER}`;
const author = 'a'.repeat(64);

describe('advancedSearchFilters', () => {
  it('asks for notes and both recipe kinds, all carrying the observer', () => {
    const filters = advancedSearchFilters({ ...form, words: 'bread' }, 100)!;
    expect(filters.map((f) => f.kinds)).toEqual([[1, 1111], [30023], [35000]]);
    expect(filters[1]['#t']).toEqual(['zapcooking', 'nostrcooking']);
    for (const f of filters) {
      expect(f.search).toBe(`bread ${observer}`);
      expect(f.limit).toBe(100);
      expect(f).not.toHaveProperty('since');
      expect(f).not.toHaveProperty('until');
      expect(f).not.toHaveProperty('authors');
    }
  });

  it('puts dates and author on every filter, never in the search string', () => {
    const filters = advancedSearchFilters(
      { ...form, words: 'bread', since: '2025-01-01', until: '2025-06-30', author },
      100
    )!;
    for (const f of filters) {
      expect(f.search).toBe(`bread ${observer}`);
      expect(f.since).toBe(dateToUnix('2025-01-01', false));
      expect(f.until).toBe(dateToUnix('2025-06-30', true));
      expect(f.authors).toEqual([author]);
    }
  });

  it('accepts a date or an author without words', () => {
    for (const only of [{ since: '2025-01-01' }, { until: '2025-01-01' }, { author }]) {
      expect(advancedSearchFilters({ ...form, ...only }, 100)![0].search).toBe(observer);
    }
  });

  it('negates excluded words', () => {
    const [notes] = advancedSearchFilters({ ...form, words: 'bread', exclude: 'butter, jam' }, 100)!;
    expect(notes.search).toBe(`bread -butter -jam ${observer}`);
  });

  it('returns nothing for an empty form', () => {
    expect(advancedSearchFilters({ ...form, words: '  ' }, 100)).toBeNull();
  });

  it('refuses a secret key anywhere in the text fields', () => {
    const nsec = 'nsec1' + 'q'.repeat(58);
    expect(advancedSearchFilters({ ...form, words: nsec }, 100)).toBeNull();
    expect(advancedSearchFilters({ ...form, words: `bread ${nsec}` }, 100)).toBeNull();
    expect(advancedSearchFilters({ ...form, words: 'bread', exclude: `jam,${nsec}` }, 100)).toBeNull();
    expect(containsSecretKey(`nostr:${nsec}`)).toBe(true);
    expect(containsSecretKey('bread', 'npub1abc')).toBe(false);
  });
});
