import { describe, expect, it, vi } from 'vitest';
vi.mock('$app/environment', () => ({ browser: false, dev: false }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { userPublickey: writable(''), ndk: writable(null), ndkReady: Promise.resolve() };
});

const { findSuggestions, isTodayOrLater, parseDinnerRequest, sousChefServings } =
  await import('./suggest');
const { buildReview } = await import('./review');
const { createEmptyMealPlan } = await import('../schema');

const address = (d: string) => `30023:${'b'.repeat(64)}:${d}`;

describe('16: the request', () => {
  const profile = { weeknightMaxMinutes: 25, householdServings: 4 };

  it('uses the weeknight limit of the day being changed, not today', () => {
    vi.useFakeTimers();
    for (const today of ['2026-12-19T12:00:00', '2026-12-15T12:00:00']) {
      vi.setSystemTime(new Date(today)); // a Saturday, then a Tuesday
      expect(parseDinnerRequest('', profile, 'tue').maxMinutes).toEqual({
        value: 25,
        from: 'saved'
      });
      expect(parseDinnerRequest('', profile, 'sat').maxMinutes).toBeNull();
    }
    vi.useRealTimers();
  });

  it('what was typed wins, and "quick" keeps a shorter saved limit', () => {
    expect(parseDinnerRequest('Under 40 minutes, for two', profile, 'tue')).toEqual({
      meal: 'dinner',
      maxMinutes: { value: 40, from: 'request' },
      servings: { value: 2, from: 'request' }
    });
    expect(parseDinnerRequest('something quick', profile, 'sat').maxMinutes).toEqual({
      value: 25,
      from: 'saved'
    });
    expect(
      parseDinnerRequest('something quick', { weeknightMaxMinutes: 45 }, 'tue').maxMinutes
    ).toEqual({ value: 30, from: 'quick' });
  });
});

describe('16: suggestions', () => {
  const content = (title: string) =>
    `# ${title}\n\n## Details\n\n- ⏲️ Prep time: 5 min\n- 🍳 Cook time: 10 min\n- 🍽️ Servings: 4\n\n## Ingredients\n\n- 1 lb beef\n\n## Directions\n\n1. Cook it.\n`;
  const event = (d: string) => ({
    kind: 30023,
    pubkey: 'b'.repeat(64),
    content: content(d),
    created_at: 1,
    tags: [
      ['d', d],
      ['title', d],
      ['t', 'zapcooking'],
      ['t', 'zapcooking-dinner']
    ]
  });

  it('leaves out the current dinner and everything planned that week', async () => {
    const plan = createEmptyMealPlan('2026-W51');
    const slot = (d: string) => ({ type: 'recipe' as const, a: address(d), title: d });
    plan.days = {
      tue: { slots: { dinner: slot('Tuesday beef') } },
      thu: { slots: { lunch: slot('Thursday beef') } }
    };
    const names = ['Tuesday beef', 'Thursday beef', 'Keeper beef', 'New beef'];
    const { candidateFromEvent } = await import('$lib/services/recipeDiscoveryService');
    const deps = {
      fetchCurrent: async (wanted: string[]) =>
        new Map(
          names.filter((n) => wanted.includes(address(n))).map((n) => [address(n), event(n)])
        ),
      discoverCommunity: async () => names.map((n) => candidateFromEvent(event(n) as any)!),
      hash: async () => 'h'
    };
    const keepers = names.slice(0, 3).map((n) => ({ a: address(n), hash: 'h', on: '2026-12-01' }));
    const request = parseDinnerRequest('', {}, 'tue');
    const found = findSuggestions(keepers, request, plan, deps);
    expect(found.saved).toBe(1);
    expect((await found.keepers).matches.map((m) => m.title)).toEqual(['Keeper beef']);
    expect((await found.others).map((r) => r.title)).toEqual(['New beef']);
  });
});

describe('17: which days', () => {
  it('offers today and later, not past days', () => {
    const now = new Date(2026, 11, 16, 23, 30); // Wednesday of 2026-W51
    expect(isTodayOrLater('2026-W51', 'tue', now)).toBe(false);
    expect(isTodayOrLater('2026-W51', 'wed', now)).toBe(true);
    expect(isTodayOrLater('2026-W51', 'thu', now)).toBe(true);
    expect(isTodayOrLater('2026-W50', 'sun', now)).toBe(false);
    expect(isTodayOrLater('2026-W52', 'mon', now)).toBe(true);
  });
});

describe('18: what Sous Chef opens at', () => {
  const reviewed = (
    servings: string | null,
    household: number | null,
    asked: number | null,
    { on = true, a = address('beef') } = {}
  ) => {
    // The modal's own route to the serving count: what was typed, with the saved profile.
    const profile = household === null ? {} : { householdServings: household };
    const request = parseDinnerRequest(asked === null ? '' : `for ${asked}`, profile, 'tue');
    const review = buildReview({
      weekId: '2026-W51',
      day: 'tue',
      plan: createEmptyMealPlan('2026-W51'),
      list: { id: 'l', title: 'L', items: [], recipeLinks: [], createdAt: 1, updatedAt: 1 },
      replaced: null,
      next: { a, title: 'Beef', servings, lines: ['1 lb beef'] },
      planned: request.servings?.value ?? null,
      pantry: []
    });
    return { review, opensAt: sousChefServings(review, household, on) };
  };
  const line = (...args: Parameters<typeof reviewed>) => reviewed(...args).opensAt;

  it('nothing typed: groceries are for the saved household, as Sous Chef’s are', () => {
    const { review, opensAt } = reviewed('4', 2, null);
    expect(review.scaling).toMatchObject({ status: 'scaled', planned: 2 });
    expect(review.rows.map((row) => [row.name, row.to])).toEqual([['Beef', '1/2 lb']]);
    expect(opensAt).toBeNull();
  });

  it('is said whenever it differs from the groceries', () => {
    expect(line('4', 4, 2)).toBe(4);
    expect(line('4', 4, 4)).toBeNull();
    expect(line('4', 2, 4)).toBe(2);
    expect(line('6', null, 4)).toBe(6);
    expect(line('6', null, null)).toBeNull();
  });

  it('is left out with no single serving count, or when Sous Chef can’t open it', () => {
    expect(line(null, 4, 2)).toBeNull();
    expect(line('4-6', 4, 2)).toBeNull();
    expect(line('4', 4, 2, { on: false })).toBeNull();
    expect(line('4', 4, 2, { a: `35000:${'b'.repeat(64)}:beef` })).toBeNull();
  });
});
