import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { writable, get } from 'svelte/store';
import { createEmptyMealPlan } from '$lib/mealplan/schema';

// ── Mocks (hoisted above imports by vitest) ──

vi.mock('$app/environment', () => ({ browser: true }));

vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { userPublickey: writable('a'.repeat(64)) };
});

vi.mock('$lib/services/plannerService', () => ({
  fetchMealPlans: vi.fn(),
  checkMealPlan: vi.fn(),
  signMealPlan: vi.fn(),
  publishMealPlan: vi.fn(),
  deleteMealPlan: vi.fn()
}));
vi.mock('$lib/services/pantryService', () => ({ signerAsks: () => true }));

import { userPublickey } from '$lib/nostr';
import * as plannerService from '$lib/services/plannerService';
import { registerMealPlanGrocerySync } from '$lib/grocery/hooks';
import { plannerCurrentWeekStale, plannerStore } from './plannerStore';

const mockPubkey = userPublickey as unknown as ReturnType<typeof writable<string>>;
const fetchMealPlans = vi.mocked(plannerService.fetchMealPlans);
const signMealPlan = vi.mocked(plannerService.signMealPlan);
const deleteMealPlan = vi.mocked(plannerService.deleteMealPlan);

const W28 = '2026-W28';
const W29 = '2026-W29';
const W30 = '2026-W30';
const W31 = '2026-W31';

function okResult(weekId: string, overrides: Record<string, unknown> = {}) {
  return {
    status: 'ok',
    weekId,
    plan: createEmptyMealPlan(weekId),
    readOnly: false,
    event: null,
    encryptionMethod: 'nip44',
    ...overrides
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  fetchMealPlans.mockReset().mockResolvedValue(new Map());
  signMealPlan.mockReset().mockResolvedValue({ created_at: 50, id: 'saved' } as any);
  vi.mocked(plannerService.checkMealPlan).mockReset().mockResolvedValue({ status: 'same' });
  vi.mocked(plannerService.publishMealPlan).mockReset().mockResolvedValue();
  deleteMealPlan.mockReset().mockResolvedValue();
  mockPubkey.set('a'.repeat(64));
  plannerStore.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('prefetch batching and no-refetch', () => {
  it('loads the visible week plus both neighbors in ONE service call', async () => {
    await plannerStore.goToWeek(W29);
    expect(fetchMealPlans).toHaveBeenCalledTimes(1);
    expect(new Set(fetchMealPlans.mock.calls[0][0])).toEqual(new Set([W28, W29, W30]));
  });

  it('does not refetch already-loaded weeks on navigation', async () => {
    await plannerStore.goToWeek(W29); // loads W28,W29,W30
    fetchMealPlans.mockClear();

    await plannerStore.nextWeek(); // W30 visible; only W31 missing
    expect(fetchMealPlans).toHaveBeenCalledTimes(1);
    expect(fetchMealPlans.mock.calls[0][0]).toEqual([W31]);

    fetchMealPlans.mockClear();
    await plannerStore.prevWeek(); // back to W29 — everything loaded
    expect(fetchMealPlans).not.toHaveBeenCalled();
  });

  it('only Retry lets the signer be asked again', async () => {
    await plannerStore.goToWeek(W29);
    await plannerStore.refresh();
    expect(fetchMealPlans.mock.calls.map((call: unknown[]) => call[1])).toEqual([
      undefined,
      undefined
    ]);
    await plannerStore.retry();
    expect(fetchMealPlans.mock.calls[2][1]).toMatchObject({ weekId: W29 });
    expect(fetchMealPlans.mock.calls[2][1]?.again).toBeTruthy();
  });

  it('refresh() force-refetches the neighborhood', async () => {
    await plannerStore.goToWeek(W29);
    fetchMealPlans.mockClear();

    await plannerStore.refresh();
    expect(fetchMealPlans).toHaveBeenCalledTimes(1);
    expect(new Set(fetchMealPlans.mock.calls[0][0])).toEqual(new Set([W28, W29, W30]));
  });
});

describe('debounced saves', () => {
  it('coalesces N mutations into one save', async () => {
    await plannerStore.goToWeek(W29);

    expect(plannerStore.setSlot(W29, 'mon', 'dinner', { type: 'text', text: 'Tacos' })).toBe(true);
    plannerStore.setSlot(W29, 'tue', 'lunch', { type: 'text', text: 'Leftovers' });
    plannerStore.setDayNotes(W29, 'mon', 'prep ahead');
    plannerStore.setWeekNotes(W29, 'busy week');
    plannerStore.clearSlot(W29, 'tue', 'lunch');

    expect(signMealPlan).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);

    expect(signMealPlan).toHaveBeenCalledTimes(1);
    const savedPlan = signMealPlan.mock.calls[0][0];
    expect(savedPlan.days.mon.slots.dinner).toEqual({ type: 'text', text: 'Tacos' });
    expect(savedPlan.days.mon.notes).toBe('prep ahead');
    expect(savedPlan.notes).toBe('busy week');
    expect(savedPlan.days.tue.slots.lunch).toBeUndefined();
  });

  it('saveNow flushes without waiting for the debounce', async () => {
    await plannerStore.goToWeek(W29);
    plannerStore.setSlot(W29, 'wed', 'breakfast', { type: 'recipe', a: '30023:pk:oats' });

    await plannerStore.saveNow();
    expect(signMealPlan).toHaveBeenCalledTimes(1);

    // Timer was cancelled — advancing does not double-save
    await vi.advanceTimersByTimeAsync(3000);
    expect(signMealPlan).toHaveBeenCalledTimes(1);
  });

  it('mutations on different weeks save independently', async () => {
    await plannerStore.goToWeek(W29);
    plannerStore.setSlot(W29, 'mon', 'dinner', { type: 'text', text: 'A' });
    plannerStore.setSlot(W30, 'mon', 'dinner', { type: 'text', text: 'B' });

    await vi.advanceTimersByTimeAsync(2000);
    expect(signMealPlan).toHaveBeenCalledTimes(2);
    const weeks = signMealPlan.mock.calls.map((c: unknown[]) => (c[0] as { week: string }).week);
    expect(new Set(weeks)).toEqual(new Set([W29, W30]));
  });
});

describe('decrypt-failed preservation', () => {
  it('keeps decrypt-failed distinct from empty and rejects mutations', async () => {
    fetchMealPlans.mockResolvedValue(
      new Map([[W29, { status: 'decrypt-failed', weekId: W29, event: null, error: 'denied' }]])
    );

    await plannerStore.goToWeek(W29);
    const state = get(plannerStore);

    expect(state.weeks[W29]).toEqual({ status: 'decrypt-failed', error: 'denied' });
    // Neighbors had no events: loaded as empty editable plans, NOT decrypt-failed
    expect(state.weeks[W28].status).toBe('ok');
    expect(state.weeks[W30].status).toBe('ok');

    expect(plannerStore.setSlot(W29, 'mon', 'dinner', { type: 'text', text: 'X' })).toBe(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(signMealPlan).not.toHaveBeenCalled();
  });
});

describe('read-only enforcement', () => {
  it('rejects mutations on schemaVersion > 1 weeks', async () => {
    fetchMealPlans.mockResolvedValue(new Map([[W29, okResult(W29, { readOnly: true })]]));

    await plannerStore.goToWeek(W29);
    expect((get(plannerStore).weeks[W29] as any).readOnly).toBe(true);

    expect(plannerStore.setSlot(W29, 'mon', 'dinner', { type: 'text', text: 'X' })).toBe(false);
    expect(plannerStore.setWeekNotes(W29, 'nope')).toBe(false);
    expect(plannerStore.clearSlot(W29, 'mon', 'dinner')).toBe(false);

    await vi.advanceTimersByTimeAsync(3000);
    expect(signMealPlan).not.toHaveBeenCalled();
  });

  it('rejects mutations on not-yet-loaded weeks', () => {
    expect(plannerStore.setSlot('2031-W02', 'mon', 'dinner', { type: 'text', text: 'X' })).toBe(
      false
    );
  });
});

describe('logout clear', () => {
  it('clears all state when the pubkey goes falsy', async () => {
    plannerStore.init();
    await plannerStore.goToWeek(W29);
    plannerStore.setSlot(W29, 'mon', 'dinner', { type: 'text', text: 'Tacos' });
    expect(Object.keys(get(plannerStore).weeks).length).toBeGreaterThan(0);

    mockPubkey.set('');

    const state = get(plannerStore);
    expect(state.weeks).toEqual({});
    expect(state.initialized).toBe(false);

    // Pending save timer was cancelled by clear()
    await vi.advanceTimersByTimeAsync(3000);
    expect(signMealPlan).not.toHaveBeenCalled();
  });
});

describe('deleteWeek', () => {
  it('deletes via the service and resets to an empty editable week', async () => {
    fetchMealPlans.mockResolvedValue(
      new Map([[W29, okResult(W29, { event: { created_at: 100 } })]])
    );
    await plannerStore.goToWeek(W29);
    plannerStore.setSlot(W29, 'mon', 'dinner', { type: 'text', text: 'Tacos' });

    await plannerStore.deleteWeek(W29);

    expect(deleteMealPlan).toHaveBeenCalledWith(W29, { pubkey: 'a'.repeat(64), at: 100 });
    const weekState = get(plannerStore).weeks[W29];
    expect(weekState.status).toBe('ok');
    expect((weekState as any).plan.days).toEqual({});

    // The pending mutation save was cancelled
    await vi.advanceTimersByTimeAsync(3000);
    expect(signMealPlan).not.toHaveBeenCalled();
  });
});

describe('dirty-week protection', () => {
  it('refresh never clobbers a week with a pending debounced save', async () => {
    await plannerStore.goToWeek(W29);
    plannerStore.setSlot(W29, 'mon', 'dinner', { type: 'text', text: 'Tacos' });

    // Relay knows nothing about W29 yet — a refetch would return absent
    fetchMealPlans.mockResolvedValue(new Map());
    await plannerStore.refresh();

    // refresh() flushed the pending save first (edit published, not lost)...
    expect(signMealPlan).toHaveBeenCalledTimes(1);
    expect(signMealPlan.mock.calls[0][0].days.mon.slots.dinner).toEqual({
      type: 'text',
      text: 'Tacos'
    });

    // ...and the local edit survives the force-refetch either way
    const weekState = get(plannerStore).weeks[W29];
    expect(weekState.status).toBe('ok');

    // No stale timer fires a second, reverted save afterwards
    await vi.advanceTimersByTimeAsync(3000);
    expect(signMealPlan).toHaveBeenCalledTimes(1);
  });

  it('navigation prefetch skips weeks with pending saves', async () => {
    await plannerStore.goToWeek(W29);
    plannerStore.setSlot(W30, 'mon', 'dinner', { type: 'text', text: 'Soup' });
    fetchMealPlans.mockClear();

    // W30 has a pending save; navigating must not refetch/clobber it
    await plannerStore.nextWeek(); // -> W30 visible, W31 the only fetch target
    expect(fetchMealPlans).toHaveBeenCalledTimes(1);
    expect(fetchMealPlans.mock.calls[0][0]).toEqual([W31]);

    await vi.advanceTimersByTimeAsync(2000);
    expect(signMealPlan.mock.calls[0][0].days.mon.slots.dinner.text).toBe('Soup');
  });
});

describe('applyGeneratedPlan', () => {
  it('writes every meal in one scheduled save', async () => {
    await plannerStore.goToWeek(W29);

    expect(
      plannerStore.applyGeneratedPlan(W29, [
        { day: 'mon', slot: 'dinner', a: '30023:pk:salmon', title: 'Salmon' },
        { day: 'tue', slot: 'dinner', a: '30023:pk:pasta', title: 'Pasta' }
      ])
    ).toBe(true);

    expect(signMealPlan).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(signMealPlan).toHaveBeenCalledTimes(1);
    const saved = signMealPlan.mock.calls[0][0];
    expect(saved.days.mon.slots.dinner).toEqual({
      type: 'recipe',
      a: '30023:pk:salmon',
      title: 'Salmon'
    });
    expect(saved.days.tue.slots.dinner).toEqual({
      type: 'recipe',
      a: '30023:pk:pasta',
      title: 'Pasta'
    });
  });

  it('fill-empty skips occupied slots and replace-selected overwrites them', async () => {
    await plannerStore.goToWeek(W29);
    plannerStore.setSlot(W29, 'mon', 'dinner', { type: 'text', text: 'Leftovers' });

    expect(
      plannerStore.applyGeneratedPlan(
        W29,
        [
          { day: 'mon', slot: 'dinner', a: '30023:pk:salmon', title: 'Salmon' },
          { day: 'tue', slot: 'dinner', a: '30023:pk:pasta', title: 'Pasta' }
        ],
        'fill-empty'
      )
    ).toBe(true);

    let week = get(plannerStore).weeks[W29];
    expect(week.status).toBe('ok');
    if (week.status !== 'ok') return;
    expect(week.plan.days.mon?.slots?.dinner).toEqual({ type: 'text', text: 'Leftovers' });
    expect(week.plan.days.tue?.slots?.dinner).toEqual({
      type: 'recipe',
      a: '30023:pk:pasta',
      title: 'Pasta'
    });

    expect(
      plannerStore.applyGeneratedPlan(
        W29,
        [{ day: 'mon', slot: 'dinner', a: '30023:pk:salmon', title: 'Salmon' }],
        'replace-selected'
      )
    ).toBe(true);
    week = get(plannerStore).weeks[W29];
    if (week.status !== 'ok') return;
    expect(week.plan.days.mon?.slots?.dinner).toEqual({
      type: 'recipe',
      a: '30023:pk:salmon',
      title: 'Salmon'
    });
  });

  it('returns false when every selected slot is already filled under fill-empty', async () => {
    await plannerStore.goToWeek(W29);
    plannerStore.setSlot(W29, 'mon', 'dinner', { type: 'text', text: 'Tacos' });

    expect(
      plannerStore.applyGeneratedPlan(
        W29,
        [{ day: 'mon', slot: 'dinner', a: '30023:pk:salmon', title: 'Salmon' }],
        'fill-empty'
      )
    ).toBe(false);
  });
});

// A save replaces the whole week, so a week that didn't load must never look empty.
describe('a week that did not load', () => {
  const TACOS = { type: 'text' as const, text: 'Tacos' };
  const SOUP = { mon: { slots: { dinner: { type: 'text' as const, text: 'Soup' } } } };
  const loaded = (weekId: string, created_at = 100) =>
    okResult(weekId, {
      plan: { ...createEmptyMealPlan(weekId), days: SOUP },
      event: { created_at }
    });
  const unavailable = (...weekIds: string[]) =>
    new Map(weekIds.map((weekId) => [weekId, { status: 'unavailable', weekId }]));
  const week = (weekId: string) => get(plannerStore).weeks[weekId] as any;
  const sync = vi.fn();

  beforeEach(() => {
    sync.mockReset();
    registerMealPlanGrocerySync(sync);
  });
  afterEach(() => registerMealPlanGrocerySync(null));

  const failures: [string, () => Promise<any>][] = [
    ['a timeout', async () => unavailable(W28, W29, W30)],
    ['an error', async () => Promise.reject(new Error('relay down'))]
  ];
  for (const [what, fail] of failures) {
    it(`after ${what}, nothing can edit, save, delete or sync it, until Retry works`, async () => {
      fetchMealPlans.mockImplementationOnce(fail);
      await plannerStore.goToWeek(W29);
      expect(week(W29)).toEqual({ status: 'load-failed' });

      const meal = { day: 'mon' as const, slot: 'dinner' as const, a: '30023:a:b', title: 'T' };
      expect(plannerStore.setSlot(W29, 'mon', 'dinner', TACOS)).toBe(false);
      expect(plannerStore.clearSlot(W29, 'mon', 'dinner')).toBe(false);
      expect(plannerStore.setDayNotes(W29, 'mon', 'x')).toBe(false);
      expect(plannerStore.setWeekNotes(W29, 'x')).toBe(false);
      expect(plannerStore.applyGeneratedPlan(W29, [meal], 'replace-selected')).toBe(false);
      await plannerStore.deleteWeek(W29);
      await plannerStore.saveNow();
      await vi.advanceTimersByTimeAsync(3000);
      expect(signMealPlan).not.toHaveBeenCalled();
      expect(deleteMealPlan).not.toHaveBeenCalled();
      expect(sync).not.toHaveBeenCalled();

      fetchMealPlans.mockResolvedValue(new Map([[W29, loaded(W29)]]) as any);
      await plannerStore.refresh();
      expect(plannerStore.setSlot(W29, 'tue', 'dinner', TACOS)).toBe(true);
      await plannerStore.saveNow();
      expect(signMealPlan.mock.calls[0][0].days).toEqual({
        ...SOUP,
        tue: { slots: { dinner: TACOS } }
      });
    });

    it(`a refresh that ends in ${what} keeps the week on screen`, async () => {
      fetchMealPlans.mockResolvedValueOnce(new Map([[W29, loaded(W29)]]) as any);
      await plannerStore.goToWeek(W29);
      fetchMealPlans.mockImplementationOnce(fail);
      await plannerStore.refresh();
      expect(week(W29).plan.days).toEqual(SOUP);
      expect(get(plannerCurrentWeekStale)).toBe(true);
      await plannerStore.refresh();
      expect(get(plannerCurrentWeekStale)).toBe(false);
    });
  }

  it('when only some weeks come back, only those can be edited', async () => {
    fetchMealPlans.mockResolvedValueOnce(
      new Map<string, any>([[W29, loaded(W29)], ...unavailable(W28, W30)])
    );
    await plannerStore.goToWeek(W29);
    expect([W28, W29, W30].map((w) => week(w).status)).toEqual([
      'load-failed',
      'ok',
      'load-failed'
    ]);
    expect(plannerStore.setSlot(W30, 'mon', 'dinner', TACOS)).toBe(false);
    expect(plannerStore.setSlot(W29, 'tue', 'dinner', TACOS)).toBe(true);

    // Going to a week that didn't load tries it again.
    fetchMealPlans.mockClear();
    await plannerStore.goToWeek(W30);
    expect(fetchMealPlans.mock.calls[0][0]).toEqual([W30, W31]);
    expect(week(W30).status).toBe('ok');
  });

  it('an older answer, or none, does not replace a newer week on screen', async () => {
    fetchMealPlans.mockResolvedValueOnce(new Map([[W29, loaded(W29, 200)]]) as any);
    await plannerStore.goToWeek(W29);
    for (const answer of [
      new Map(),
      new Map([[W29, okResult(W29, { event: { created_at: 1 } })]])
    ]) {
      fetchMealPlans.mockResolvedValueOnce(answer as any);
      await plannerStore.refresh();
      expect(week(W29).plan.days).toEqual(SOUP);
    }
  });

  it('an edit made during a refresh is not undone by it', async () => {
    fetchMealPlans.mockResolvedValueOnce(new Map([[W29, loaded(W29)]]) as any);
    await plannerStore.goToWeek(W29);
    let answer!: (v: any) => void;
    fetchMealPlans.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const refresh = plannerStore.refresh();
    await vi.advanceTimersByTimeAsync(0);
    plannerStore.setSlot(W29, 'tue', 'dinner', TACOS);
    answer(new Map([[W29, loaded(W29)]]));
    await refresh;
    await plannerStore.saveNow();
    expect(signMealPlan.mock.calls[0][0].days.tue.slots.dinner).toEqual(TACOS);
  });

  it('switching accounts clears the weeks and drops a load under way', async () => {
    plannerStore.init();
    let answer!: (v: any) => void;
    fetchMealPlans.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const load = plannerStore.goToWeek(W29);
    mockPubkey.set('b'.repeat(64));
    answer(new Map([[W29, loaded(W29)]]));
    await load;
    expect(get(plannerStore).weeks).toEqual({});
  });

  it('a save waiting on the signer is refused for, and unseen by, the next account', async () => {
    plannerStore.init();
    fetchMealPlans.mockResolvedValueOnce(new Map([[W29, loaded(W29)]]) as any);
    await plannerStore.goToWeek(W29);
    let refuse!: (error: Error) => void;
    signMealPlan.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
    plannerStore.setSlot(W29, 'tue', 'dinner', TACOS);
    const save = plannerStore.saveNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(signMealPlan.mock.calls[0][1]).toEqual({ pubkey: 'a'.repeat(64), after: 100 });

    mockPubkey.set('b'.repeat(64));
    refuse(new Error('The signed-in account changed'));
    await save;
    expect(get(plannerStore)).toMatchObject({ weeks: {}, error: null, saving: false });
    expect(signMealPlan).toHaveBeenCalledTimes(1);
  });
});

describe('closing or hiding the page', () => {
  const ALICE = 'a'.repeat(64);
  const BOB = 'b'.repeat(64);
  let page: EventTarget;
  let doc: EventTarget & { visibilityState: string };
  const hide = () => {
    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
  };
  const asks = () => !page.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  const plan = (text: string, week = W29) =>
    plannerStore.setSlot(week, 'mon', 'dinner', { type: 'text', text });
  const sent = () =>
    signMealPlan.mock.calls.map(
      ([p]: any[]) => (p.days.mon?.slots?.dinner as { text: string })?.text
    );
  /** The next save waits, as it does while a signer asks. */
  function slowSave() {
    let finish!: (createdAt: number) => void;
    let refuse!: (error: Error) => void;
    signMealPlan.mockReturnValueOnce(
      new Promise((resolve, reject) => {
        finish = (created_at) => resolve({ created_at } as any);
        refuse = reject;
      })
    );
    return { finish, refuse };
  }
  const settled = () => vi.advanceTimersByTimeAsync(0);

  beforeEach(async () => {
    page = new EventTarget();
    doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    vi.stubGlobal('window', page);
    vi.stubGlobal('document', doc);
    plannerStore.init();
    await plannerStore.goToWeek(W29);
  });

  afterEach(() => {
    plannerStore.destroy();
    vi.unstubAllGlobals();
  });

  it('saves at once when the page is hidden, and only once', async () => {
    plan('Tacos');
    hide();
    await settled();
    expect(sent()).toEqual(['Tacos']);
    page.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent()).toEqual(['Tacos']);
  });

  it('saves at once on pagehide, for browsers that skip the hidden step', async () => {
    plan('Tacos');
    page.dispatchEvent(new Event('pagehide'));
    await settled();
    expect(sent()).toEqual(['Tacos']);
  });

  it('starts every waiting week, without one waiting for another', async () => {
    slowSave();
    plan('Tacos');
    plan('Soup', W30);
    hide();
    await settled();
    expect(sent()).toEqual(['Tacos', 'Soup']);
  });

  it('does nothing when the page comes back, or when nothing is waiting', async () => {
    hide();
    expect(signMealPlan).not.toHaveBeenCalled();
    plan('Tacos');
    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(signMealPlan).not.toHaveBeenCalled();
  });

  it('asks before leaving only while something is unsaved, and starts the save', async () => {
    expect(asks()).toBe(false);
    const save = slowSave();
    plan('Tacos');
    expect(asks()).toBe(true);
    await settled();
    expect(sent()).toEqual(['Tacos']);
    // Still waiting on the signer.
    expect(asks()).toBe(true);
    expect(sent()).toEqual(['Tacos']);
    save.finish(100);
    await settled();
    expect(asks()).toBe(false);
  });

  it('keeps asking after a refused save, and does not ask the signer again by itself', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    signMealPlan.mockRejectedValueOnce(new Error('declined'));
    plan('Tacos');
    hide();
    await settled();
    expect(asks()).toBe(true);
    hide();
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent()).toEqual(['Tacos']);
    expect(get(plannerStore.notices)[W29]).toEqual({ why: 'refused' });

    // Pulling to refresh does try again.
    await plannerStore.refresh();
    expect(sent()).toEqual(['Tacos', 'Tacos']);
    expect(asks()).toBe(false);
  });

  it('an edit made while a save is under way gets its own save, dated after it', async () => {
    const save = slowSave();
    plan('Tacos');
    await vi.advanceTimersByTimeAsync(2000);
    plan('Soup');
    await vi.advanceTimersByTimeAsync(2000);
    expect(sent()).toEqual(['Tacos']);
    save.finish(100);
    await settled();
    expect(sent()).toEqual(['Tacos', 'Soup']);
    expect(signMealPlan.mock.calls[1][1]).toEqual({ pubkey: ALICE, after: 100 });
    expect(asks()).toBe(false);
    expect(get(plannerStore).saving).toBe(false);
  });

  it('hiding the page during a save also sends the newer edit', async () => {
    const save = slowSave();
    plan('Tacos');
    await vi.advanceTimersByTimeAsync(2000);
    plan('Soup');
    hide();
    save.finish(100);
    await settled();
    expect(sent()).toEqual(['Tacos', 'Soup']);
  });

  it('saveNow waits for the newer edit too', async () => {
    const save = slowSave();
    plan('Tacos');
    await vi.advanceTimersByTimeAsync(2000);
    plan('Soup');
    const done = plannerStore.saveNow();
    save.finish(100);
    await done;
    expect(sent()).toEqual(['Tacos', 'Soup']);
    expect(asks()).toBe(false);
  });

  for (const ask of ['refresh', 'retry'] as const) {
    it(`${ask} during a save does not ask the signer for the same change again`, async () => {
      const save = slowSave();
      plan('Tacos');
      await vi.advanceTimersByTimeAsync(2000);
      // It doesn't wait for the signer either.
      await plannerStore[ask]();
      await plannerStore[ask]();
      save.finish(100);
      await vi.advanceTimersByTimeAsync(5000);
      expect(sent()).toEqual(['Tacos']);
      expect(asks()).toBe(false);
      expect(get(plannerStore).saving).toBe(false);
    });

    it(`${ask} during a save the cook then declines asks again only when tapped again`, async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const save = slowSave();
      plan('Tacos');
      await vi.advanceTimersByTimeAsync(2000);
      await plannerStore[ask]();
      save.refuse(new Error('declined'));
      await vi.advanceTimersByTimeAsync(5000);
      expect(sent()).toEqual(['Tacos']);
      expect(asks()).toBe(true);

      await plannerStore[ask]();
      expect(sent()).toEqual(['Tacos', 'Tacos']);
      expect(asks()).toBe(false);
    });

    it(`${ask} during a save still sends a newer edit, and another week's failed one`, async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      signMealPlan.mockRejectedValueOnce(new Error('declined'));
      plan('Curry', W30);
      await vi.advanceTimersByTimeAsync(2000);
      const save = slowSave();
      plan('Tacos');
      await vi.advanceTimersByTimeAsync(2000);
      plan('Soup');
      const done = plannerStore[ask]();
      save.finish(100);
      await done;
      expect(sent()).toEqual(['Curry', 'Tacos', 'Curry', 'Soup']);
      await vi.advanceTimersByTimeAsync(5000);
      expect(sent()).toHaveLength(4);
      expect(asks()).toBe(false);
    });
  }

  it('deleting the week leaves nothing to warn about', async () => {
    plan('Tacos');
    await plannerStore.deleteWeek(W29);
    expect(asks()).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(signMealPlan).not.toHaveBeenCalled();
  });

  it('a delete that fails still saves the edit that was waiting', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    deleteMealPlan.mockRejectedValueOnce(new Error('declined'));
    plan('Curry');
    await vi.advanceTimersByTimeAsync(2000);
    plan('Tacos');
    await plannerStore.deleteWeek(W29);
    expect(asks()).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(sent()).toEqual(['Curry', 'Tacos']);
  });

  it('switching accounts drops the edits: nothing is sent or asked for the next one', async () => {
    const save = slowSave();
    plan('Tacos');
    await vi.advanceTimersByTimeAsync(2000);
    plan('Soup');
    await vi.advanceTimersByTimeAsync(2000); // due, behind the save under way
    plan('Soup', W30);
    mockPubkey.set(BOB);
    expect(asks()).toBe(false);
    hide();
    page.dispatchEvent(new Event('pagehide'));
    save.finish(100);
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent()).toEqual(['Tacos']);
    expect(signMealPlan.mock.calls[0][1]).toMatchObject({ pubkey: ALICE });
    expect(get(plannerStore)).toMatchObject({ weeks: {}, saving: false });
  });

  it("the last account's save ending does not disturb the next account's", async () => {
    const alices = slowSave();
    plan('Tacos');
    await vi.advanceTimersByTimeAsync(2000);
    mockPubkey.set(BOB);
    await plannerStore.goToWeek(W29);
    const bobs = slowSave();
    plan('Curry');
    hide();
    await settled();
    plan('Dal');
    await vi.advanceTimersByTimeAsync(2000); // due, behind Bob's save
    alices.finish(100);
    await settled();
    expect(sent()).toEqual(['Tacos', 'Curry']);
    expect(get(plannerStore).saving).toBe(true);
    expect(asks()).toBe(true);
    bobs.finish(200);
    await settled();
    expect(sent()).toEqual(['Tacos', 'Curry', 'Dal']);
    expect(signMealPlan.mock.calls[1][1]).toMatchObject({ pubkey: BOB });
    expect(asks()).toBe(false);
  });

  for (const declined of [false, true]) {
    it(`an edit sent by the second save is not sent again (first one ${declined ? 'declined' : 'approved'})`, async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const save = slowSave();
      plan('A');
      await vi.advanceTimersByTimeAsync(2000);
      plan('B');
      await vi.advanceTimersByTimeAsync(2500); // due, behind the save under way
      plan('C');
      await vi.advanceTimersByTimeAsync(1000);
      if (declined) save.refuse(new Error('declined'));
      else save.finish(100);
      await vi.advanceTimersByTimeAsync(10000);
      hide();
      await settled();
      expect(sent()).toEqual(['A', 'C']);
      expect(asks()).toBe(false);
    });
  }

  it('an edit made after the second save starts is still saved', async () => {
    const first = slowSave();
    plan('A');
    await vi.advanceTimersByTimeAsync(2000);
    plan('B');
    await vi.advanceTimersByTimeAsync(2500);
    plan('C');
    const second = slowSave();
    first.finish(100);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()).toEqual(['A', 'C']);
    plan('D');
    await vi.advanceTimersByTimeAsync(500);
    second.finish(101);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent()).toEqual(['A', 'C']);
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent()).toEqual(['A', 'C', 'D']);
    expect(asks()).toBe(false);
  });

  it("saving one week leaves another week's timer alone", async () => {
    plan('A');
    await vi.advanceTimersByTimeAsync(1000);
    plan('Curry', W30);
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent()).toEqual(['A', 'Curry']);
  });

  it('a second save waiting for the last account is not made for the next one', async () => {
    slowSave();
    plan('Tacos');
    await vi.advanceTimersByTimeAsync(2000);
    plan('Soup');
    await vi.advanceTimersByTimeAsync(2000); // due, behind the save under way
    mockPubkey.set(BOB);
    await plannerStore.goToWeek(W29);
    plan('Curry');
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent()).toEqual(['Tacos', 'Curry']);
  });

  it('signing out drops the edits', async () => {
    plan('Tacos');
    mockPubkey.set('');
    expect(asks()).toBe(false);
    hide();
    await vi.advanceTimersByTimeAsync(5000);
    expect(signMealPlan).not.toHaveBeenCalled();
  });
});

describe('save status', () => {
  const status = () => get(plannerStore.saveStatus);
  const plan = (text: string, week = W29) =>
    plannerStore.setSlot(week, 'mon', 'dinner', { type: 'text', text });
  const publish = vi.mocked(plannerService.publishMealPlan);
  const NONE = { saving: [], failed: [], saved: null };

  beforeEach(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await plannerStore.goToWeek(W29);
  });
  afterEach(() => vi.restoreAllMocks());

  it('is saving from the edit until a relay takes it, then saved for 2 seconds', async () => {
    let taken!: () => void;
    publish.mockReturnValueOnce(new Promise<void>((resolve) => (taken = resolve)));
    expect(status()).toEqual(NONE);
    plan('Tacos');
    expect(status()).toEqual({ ...NONE, saving: [W29] });
    await vi.advanceTimersByTimeAsync(9000);
    expect(status()).toEqual({ ...NONE, saving: [W29] });
    taken();
    await vi.advanceTimersByTimeAsync(0);
    expect(status()).toEqual({ ...NONE, saved: W29 });
    await vi.advanceTimersByTimeAsync(1999);
    expect(status().saved).toBe(W29);
    await vi.advanceTimersByTimeAsync(1);
    expect(status()).toEqual(NONE);
  });

  it('does not say saved while an edit made during the save is waiting', async () => {
    const seen: (string | null)[] = [];
    let taken!: () => void;
    publish.mockReturnValueOnce(new Promise<void>((resolve) => (taken = resolve)));
    plan('Tacos');
    await vi.advanceTimersByTimeAsync(2000);
    const stop = plannerStore.saveStatus.subscribe((s) => seen.push(s.saved));
    plan('Soup');
    taken();
    await vi.advanceTimersByTimeAsync(0);
    expect(status()).toEqual({ ...NONE, saving: [W29] });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(seen.every((s) => s === null)).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(status()).toEqual({ ...NONE, saved: W29 });
    stop();
  });

  it('does not say saved while another week is waiting', async () => {
    plan('Tacos');
    await vi.advanceTimersByTimeAsync(1000);
    plan('Soup', W30);
    await vi.advanceTimersByTimeAsync(1000);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(status()).toEqual({ ...NONE, saving: [W30] });
    await vi.advanceTimersByTimeAsync(1000);
    expect(status()).toEqual({ ...NONE, saved: W30 });
  });

  it('a new edit takes "Saved" away at once', async () => {
    plan('Tacos');
    await vi.advanceTimersByTimeAsync(2500);
    expect(status().saved).toBe(W29);
    plan('Soup');
    expect(status()).toEqual({ ...NONE, saving: [W29] });
  });

  it('stays failed while it is sent again by itself, and is saving after Retry', async () => {
    publish.mockRejectedValue(new Error('refused'));
    const seen: unknown[] = [];
    plan('Tacos');
    await vi.advanceTimersByTimeAsync(2000);
    expect(status()).toEqual({ ...NONE, failed: [W29] });
    const stop = plannerStore.saveStatus.subscribe((s) => seen.push(s));
    await vi.advanceTimersByTimeAsync(5000);
    expect(publish).toHaveBeenCalledTimes(2);
    // Only the first, from subscribing: nothing changed, so nothing is read out again.
    expect(seen).toHaveLength(1);
    stop();

    let refuse!: (error: Error) => void;
    publish.mockReturnValueOnce(new Promise((_resolve, reject) => (refuse = reject)));
    const retry = plannerStore.retrySave(W29);
    expect(status()).toEqual({ ...NONE, saving: [W29] });
    await vi.advanceTimersByTimeAsync(0);
    refuse(new Error('refused'));
    await retry;
    expect(status()).toEqual({ ...NONE, failed: [W29] });

    publish.mockReset().mockResolvedValue();
    await plannerStore.retrySave(W29);
    expect(status()).toEqual({ ...NONE, saved: W29 });
  });

  it('lists failed weeks oldest first, apart from the ones still saving', async () => {
    publish.mockRejectedValue(new Error('refused'));
    plan('Tacos');
    plan('Soup', W28);
    await vi.advanceTimersByTimeAsync(2000);
    plan('Rice', W30);
    expect(status()).toEqual({ saving: [W30], failed: [W28, W29], saved: null });
  });

  it('says nothing after a sign-out, or after deleting a week with a waiting edit', async () => {
    plan('Tacos');
    await plannerStore.deleteWeek(W29);
    expect(status()).toEqual(NONE);
    plan('Tacos');
    mockPubkey.set('');
    plannerStore.clear();
    expect(status()).toEqual(NONE);
    await vi.advanceTimersByTimeAsync(5000);
    expect(status()).toEqual(NONE);
  });
});
