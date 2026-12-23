import { describe, it, expect } from 'vitest';
import { describeDraftValue, parseKetoDinnerRequest, resolveKetoDraftSettings } from './request';

const MONDAY = new Date(2026, 11, 14, 9);

describe('parseKetoDinnerRequest', () => {
  for (const m of [
    'Keto-friendly dinners this week',
    'Can you plan low-carb dinners for the week?',
    'I want keto dinners Mon-Fri',
    'ketogenic suppers this coming week'
  ]) {
    it(`recognizes "${m}"`, () => {
      expect(parseKetoDinnerRequest(m)).toMatchObject({ week: 'this', netCarbsMentioned: false });
    });
  }

  it('next week', () => {
    expect(parseKetoDinnerRequest('keto dinners next week')).toMatchObject({ week: 'next' });
  });

  for (const m of [
    'Keto dinner tonight', // not a week
    'Dinners this week', // not keto
    'Is keto healthy?', // no dinners, no week
    'not keto dinners this week please',
    'Remember that I eat keto'
  ]) {
    it(`ignores "${m}"`, () => {
      expect(parseKetoDinnerRequest(m)).toBeNull();
    });
  }

  it('reads one-time servings, time and a total-carb limit', () => {
    expect(parseKetoDinnerRequest('Keto dinners for 6 this week, under 20g carbs, within 30 minutes')).toEqual({
      week: 'this',
      servings: 6,
      maxMinutes: 30,
      carbLimit: 20,
      netCarbsMentioned: false
    });
    expect(parseKetoDinnerRequest('low carb dinners this week for two people under an hour')).toMatchObject({
      servings: 2,
      maxMinutes: 60
    });
  });

  it('a duration or a gram count is never read as servings', () => {
    const ask = parseKetoDinnerRequest('keto dinners this week, cook for 20 minutes, 15 grams of carbs')!;
    expect(ask.servings).toBeUndefined();
    expect(ask.maxMinutes).toBeUndefined(); // "for 20 minutes" isn't a limit
    expect(ask.carbLimit).toBe(15);
  });

  it('net carbs are not used as a limit (total carbs only)', () => {
    expect(parseKetoDinnerRequest('keto dinners this week under 20g net carbs')).toEqual({
      week: 'this',
      netCarbsMentioned: true
    });
  });

  it('out-of-range values are dropped, not clamped', () => {
    const ask = parseKetoDinnerRequest('keto dinners this week under 2g carbs for 40 people')!;
    expect(ask.carbLimit).toBeUndefined();
    expect(ask.servings).toBeUndefined();
  });
});

describe('resolveKetoDraftSettings: one-week override vs saved preferences', () => {
  const saved = {
    householdServings: 4,
    weeknightMaxMinutes: 45,
    dietaryGoal: { id: 'keto' as const, maxCarbsPerServing: 25 }
  };

  it('saved values fill in what the message leaves out', () => {
    const s = resolveKetoDraftSettings(parseKetoDinnerRequest('keto dinners this week')!, saved, MONDAY);
    expect(s.servings).toEqual({ value: 4, from: 'saved' });
    expect(s.maxMinutes).toEqual({ value: 45, from: 'saved' });
    expect(s.carbLimit).toEqual({ value: 25, from: 'saved', atMost: false });
  });

  it('the message wins for this week only', () => {
    const s = resolveKetoDraftSettings(
      parseKetoDinnerRequest('keto dinners for 6 this week under 15g carbs')!,
      saved,
      MONDAY
    );
    expect(s.servings).toEqual({ value: 6, from: 'request' });
    expect(s.carbLimit).toEqual({ value: 15, from: 'request', atMost: false });
    expect(s.maxMinutes).toEqual({ value: 45, from: 'saved' });
    expect(describeDraftValue('servings', s.servings, 4)).toBe(
      '6 servings (this week only; your saved value 4 stays)'
    );
    expect(describeDraftValue('maxMinutes', s.maxMinutes, 45)).toBe('under 45 minutes (from your preferences)');
  });

  it('with nothing saved and nothing stated, values are unset', () => {
    const s = resolveKetoDraftSettings(parseKetoDinnerRequest('keto dinners this week')!, {}, MONDAY);
    expect(s).toMatchObject({ servings: null, maxMinutes: null, carbLimit: null });
  });
});

describe('carb limit operators', () => {
  const cases: Array<[string, number, boolean]> = [
    ['keto dinners this week under 15g carbs', 15, false],
    ['keto dinners this week, less than 15 g carbs', 15, false],
    ['keto dinners this week <15g carbs', 15, false],
    ['keto dinners this week, at most 15g carbs', 15, true],
    ['keto dinners this week, no more than 15 grams of carbs', 15, true],
    ['keto dinners this week ≤ 15g carbs', 15, true],
    ['keto dinners this week, 15g carbs max', 15, true]
  ];
  for (const [m, grams, atMost] of cases) {
    it(`"${m}" → ${atMost ? '≤' : '<'} ${grams}`, () => {
      const ask = parseKetoDinnerRequest(m)!;
      expect(ask.carbLimit).toBe(grams);
      expect(ask.carbLimitAtMost === true).toBe(atMost);
      const s = resolveKetoDraftSettings(ask, {}, MONDAY);
      expect(s.carbLimit).toEqual({ value: grams, from: 'request', atMost });
      expect(describeDraftValue('carbLimit', s.carbLimit)).toBe(
        `${atMost ? 'at most' : 'under'} ${grams} g total carbs per serving (this week only)`
      );
    });
  }

  it('a saved "at most" goal keeps its operator', () => {
    const s = resolveKetoDraftSettings(parseKetoDinnerRequest('keto dinners this week')!, {
      dietaryGoal: { id: 'keto', maxCarbsPerServing: 20, carbLimitAtMost: true }
    }, MONDAY);
    expect(s.carbLimit).toEqual({ value: 20, from: 'saved', atMost: true });
  });
});
