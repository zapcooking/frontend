import { describe, it, expect } from 'vitest';
import {
  MAX_PICKS,
  emptySignals,
  kitchenSignalsStorageKey,
  readAndPruneKitchenSignals,
  withdrawWeeknightDinnerPick,
  readKitchenSignals,
  recordWeeknightDinnerPick,
  sanitizeSignals,
  weeknightLimitSuggestion,
  weeknightSuggestionReason,
  writeKitchenSignals,
  type KitchenSignals
} from './signals';

const TODAY = '2026-12-14';
const PK = 'ab'.repeat(32);

function picks(...entries: Array<[string, number]>): KitchenSignals {
  let s = emptySignals();
  for (const [slot, minutes] of entries) {
    const [weekId, day] = slot.split(':');
    s = recordWeeknightDinnerPick(s, { weekId, day, slot: 'dinner', minutes }, TODAY);
  }
  return s;
}

function memStorage() {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k)
  };
}

describe('recording deliberate picks', () => {
  it('keeps only Monday–Friday dinners with a known time', () => {
    let s = emptySignals();
    s = recordWeeknightDinnerPick(s, { weekId: '2026-W51', day: 'sat', slot: 'dinner', minutes: 20 }, TODAY);
    s = recordWeeknightDinnerPick(s, { weekId: '2026-W51', day: 'mon', slot: 'lunch', minutes: 20 }, TODAY);
    s = recordWeeknightDinnerPick(s, { weekId: '2026-W51', day: 'tue', slot: 'dinner', minutes: null }, TODAY);
    expect(s.picks).toEqual([]);
    s = recordWeeknightDinnerPick(s, { weekId: '2026-W51', day: 'tue', slot: 'dinner', minutes: 25 }, TODAY);
    expect(s.picks).toEqual([{ slot: '2026-W51:tue', minutes: 25, on: TODAY }]);
  });

  it('stores no recipe identity: slot key, minutes and day only', () => {
    const s = picks(['2026-W51:mon', 20]);
    expect(Object.keys(s.picks[0]).sort()).toEqual(['minutes', 'on', 'slot']);
  });

  it('re-picking the same slot replaces it, so swaps do not inflate the count', () => {
    const s = picks(['2026-W51:mon', 20], ['2026-W51:mon', 25], ['2026-W51:mon', 30]);
    expect(s.picks).toEqual([{ slot: '2026-W51:mon', minutes: 30, on: TODAY }]);
  });

  it('drops picks older than the window and caps the count', () => {
    const old = sanitizeSignals(
      { picks: [{ slot: '2026-W40:mon', minutes: 20, on: '2026-10-01' }] },
      TODAY
    );
    expect(old.picks).toEqual([]);
    const many = picks(
      ...Array.from({ length: 30 }, (_, i) => [`2026-W${String(10 + i).padStart(2, '0')}:mon`, 20] as [string, number])
    );
    expect(many.picks).toHaveLength(MAX_PICKS);
  });

  it('junk in storage never widens what is kept', () => {
    const s = sanitizeSignals(
      {
        picks: [
          { slot: '2026-W51:mon', minutes: 20, on: TODAY, title: 'Secret Stew', a: '30023:x:y' },
          { slot: 'not-a-slot', minutes: 20, on: TODAY },
          { slot: '2026-W51:sat', minutes: 20, on: TODAY }
        ],
        transcript: 'hello'
      },
      TODAY
    );
    expect(s).toEqual({ picks: [{ slot: '2026-W51:mon', minutes: 20, on: TODAY }] });
  });
});

describe('weeknight limit suggestion', () => {
  const three = picks(['2026-W50:mon', 20], ['2026-W50:wed', 30], ['2026-W51:tue', 25]);

  it('suggests after three quick weeknight dinner picks, rounded up to 5 minutes', () => {
    const s = weeknightLimitSuggestion({}, picks(['2026-W50:mon', 20], ['2026-W50:wed', 32], ['2026-W51:tue', 25]));
    expect(s).toMatchObject({ minutes: 35, quickPicks: 3, totalPicks: 3, fastest: 20, slowest: 32 });
    expect(weeknightSuggestionReason(s!)).toBe(
      'You picked 3 weeknight dinners that take 20–32 minutes for your meal plans in the last 45 days.'
    );
  });

  it('two picks are not enough', () => {
    expect(weeknightLimitSuggestion({}, picks(['2026-W50:mon', 20], ['2026-W50:wed', 30]))).toBeNull();
  });

  it('not when slow dinners are a big share of the picks', () => {
    const mixed = picks(
      ['2026-W50:mon', 20],
      ['2026-W50:tue', 25],
      ['2026-W50:wed', 30],
      ['2026-W50:thu', 90],
      ['2026-W50:fri', 75]
    );
    expect(weeknightLimitSuggestion({}, mixed)).toBeNull();
  });

  it('never when a weeknight limit is already saved (no silent overwrite)', () => {
    expect(weeknightLimitSuggestion({ weeknightMaxMinutes: 45 }, three)).toBeNull();
  });

  it('never after the cook dismissed it', () => {
    expect(weeknightLimitSuggestion({}, { ...three, dismissedWeeknightLimit: TODAY })).toBeNull();
  });
});

describe('storage is per account', () => {
  it('round-trips under the account key and ignores other accounts', () => {
    const st = memStorage();
    const s = picks(['2026-W51:mon', 20]);
    expect(writeKitchenSignals(st, PK, s, TODAY)).toBe(true);
    expect(st.m.has(kitchenSignalsStorageKey(PK)!)).toBe(true);
    expect(readKitchenSignals(st, PK, TODAY)).toEqual(s);
    expect(readKitchenSignals(st, 'cd'.repeat(32), TODAY)).toEqual(emptySignals());
    expect(kitchenSignalsStorageKey('not-a-pubkey')).toBeNull();
  });

  it('empty signals remove the entry', () => {
    const st = memStorage();
    writeKitchenSignals(st, PK, picks(['2026-W51:mon', 20]), TODAY);
    writeKitchenSignals(st, PK, emptySignals(), TODAY);
    expect(st.m.size).toBe(0);
  });
});

describe('PR #1067 review: replaced, withdrawn and expired picks', () => {
  it('replacing a timed pick with an untimed recipe removes the old pick', () => {
    let s = picks(['2026-W50:mon', 20], ['2026-W50:wed', 30], ['2026-W51:tue', 25]);
    expect(weeknightLimitSuggestion({}, s)).not.toBeNull();
    s = recordWeeknightDinnerPick(s, { weekId: '2026-W51', day: 'tue', slot: 'dinner', minutes: null }, TODAY);
    expect(s.picks.map((p) => p.slot)).toEqual(['2026-W50:mon', '2026-W50:wed']);
    expect(weeknightLimitSuggestion({}, s)).toBeNull();
  });

  it('withdrawing a slot removes only that pick; unknown slots are a no-op', () => {
    const s = picks(['2026-W50:mon', 20], ['2026-W50:wed', 30]);
    expect(withdrawWeeknightDinnerPick(s, { weekId: '2026-W50', day: 'mon' }, TODAY).picks).toEqual([
      { slot: '2026-W50:wed', minutes: 30, on: TODAY }
    ]);
    expect(withdrawWeeknightDinnerPick(s, { weekId: '2026-W50', day: 'fri' }, TODAY)).toBe(s);
  });

  it('expired picks are deleted from storage on read, and an emptied entry is removed', () => {
    const st = memStorage();
    const key = kitchenSignalsStorageKey(PK)!;
    st.setItem(key, JSON.stringify({ v: 1, picks: [
      { slot: '2026-W40:mon', minutes: 20, on: '2026-10-01' },
      { slot: '2026-W51:mon', minutes: 25, on: TODAY }
    ] }));
    expect(readAndPruneKitchenSignals(st, PK, TODAY).picks).toHaveLength(1);
    expect(JSON.parse(st.getItem(key)!).picks).toEqual([{ slot: '2026-W51:mon', minutes: 25, on: TODAY }]);
    readAndPruneKitchenSignals(st, PK, '2027-03-01');
    expect(st.m.has(key)).toBe(false);
  });

  it('an entry with nothing expired is left byte-for-byte as is', () => {
    const st = memStorage();
    writeKitchenSignals(st, PK, picks(['2026-W51:mon', 20]), TODAY);
    const before = st.getItem(kitchenSignalsStorageKey(PK)!);
    let writes = 0;
    const counting = { ...st, setItem: (k: string, v: string) => { writes++; st.setItem(k, v); } };
    readAndPruneKitchenSignals(counting, PK, TODAY);
    expect(writes).toBe(0);
    expect(st.getItem(kitchenSignalsStorageKey(PK)!)).toBe(before);
  });
});
