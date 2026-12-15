import { describe, it, expect } from 'vitest';
import { readPreferenceStatements, refusesMemory } from './preferenceStatements';
import { detectAutoMemory } from './autoMemory';
import { detectRememberSuggestions } from './cheffy';

const read = (m: string) => readPreferenceStatements(m);
const servings = (m: string) => read(m).find((s) => s.field === 'householdServings')?.value;

describe('PR #1072 review: reproduced detection failures (regression)', () => {
  it('“I usually cook for 15 minutes.” is a duration, not 15 servings', () => {
    expect(read('I usually cook for 15 minutes.')).toEqual([]);
  });

  it('“I cook for 10 minutes on weeknights.” saves neither 10 servings nor a 10-minute limit', () => {
    expect(read('I cook for 10 minutes on weeknights.')).toEqual([]);
  });

  it('“I cook for two every Tuesday.” is day-specific, not the household size', () => {
    expect(read('I cook for two every Tuesday.')).toEqual([]);
  });

  it('“I cook for 2 people tonight and usually 4.” never saves 2; the habit half reads 4', () => {
    expect(read('I cook for 2 people tonight and usually 4.')).toEqual([
      { field: 'householdServings', value: 4 }
    ]);
  });

  it('“If we cook for six, how much rice?” offers and saves nothing', () => {
    expect(read('If we cook for six, how much rice?')).toEqual([]);
    expect(detectRememberSuggestions('If we cook for six, how much rice?')).toEqual([]);
  });

  it('“I usually cook for 2 to 4 people.” offers and saves nothing', () => {
    expect(read('I usually cook for 2 to 4 people.')).toEqual([]);
    expect(detectRememberSuggestions('I usually cook for 2 to 4 people.')).toEqual([]);
  });

  it('“I usually cook for four, but tonight it’s just two.” reads 4 (two is for tonight only)', () => {
    expect(read("I usually cook for four, but tonight it's just two.")).toEqual([
      { field: 'householdServings', value: 4 }
    ]);
  });
});

describe('similar mistakes', () => {
  const none: Array<[string, string]> = [
    // durations and measurements
    ['duration', 'We cook for 4 hours on Sundays'],
    ['duration', 'I cook for 20 mins most nights'],
    ['duration', 'I usually cook for 45 seconds per side'],
    ['more time', 'I cook for 4 more minutes'],
    ['measurement', 'I usually cook for 2 lbs of chicken'],
    ['measurement', 'We cook for 350 degrees'],
    ['quantity', 'I usually make 6 servings of soup'],
    // guests and occasions
    ['guests', 'We usually cook for 8 guests'],
    ['guests', 'We cook for 10 when we have company'],
    ['occasion', 'We cook for 12 at Thanksgiving'],
    ['occasion', 'I cook for six on weekends'],
    ['occasion', 'On Sundays we cook for 8'],
    ['occasion', 'I usually cook for 4 for parties'],
    ['meal prep', 'I meal prep for 5 days'],
    // negation and change
    ['negation', 'We no longer cook for 4'],
    ['negation', "I don't keep weeknight dinners under 30 minutes"],
    ['negation', "We aren't a family of five"],
    // ambiguous and conflicting
    ['ambiguous', 'We cook for 3, sometimes 4'],
    ['ambiguous', 'Usually 3 or 4 of us'],
    ['ambiguous', 'We usually cook for four-ish'],
    ['conflict', "We're a family of 4. I usually cook for 6."],
    ['conflict', 'Weeknight dinners under 30 minutes. I keep weeknight dinners under 45 minutes.'],
    ['question', 'We usually cook for 4, is that normal?'],
    ['question', 'Can you keep weeknight dinners under 30 minutes'],
    ['hypothetical', 'We would cook for 6 if we had room'],
    ['someone else', 'My sister usually cooks for 5'],
    ['someone else', 'My mom keeps weeknight dinners under 20 minutes'],
    ['past', 'We used to be a household of five'],
    ['bare imperative', 'Keep weeknight dinners under 25 minutes'],
    ['one-time', 'Keep this week’s dinners under 25 minutes'],
    ['one-time', 'Dinner for two tonight']
  ];
  for (const [why, m] of none) {
    it(`${why}: “${m}” → nothing`, () => {
      expect(read(m)).toEqual([]);
    });
  }

  const ok: Array<[string, number]> = [
    ['I usually cook for four', 4],
    ['We’re a household of three now', 3],
    ['We usually cook for 4 people', 4],
    ['Our family is 5', 5],
    ['There are 6 of us', 6],
    ['From now on, plan for 3 people', 3],
    ['We usually cook for 4, but on Sundays we cook for 8', 4],
    ['Dinner for 6 tonight. We usually cook for 4', 4]
  ];
  for (const [m, v] of ok) {
    it(`“${m}” → ${v}`, () => {
      expect(servings(m)).toBe(v);
    });
  }

  it('weeknight limits', () => {
    expect(read('I try to keep weeknight dinners under 30 minutes')).toEqual([
      { field: 'weeknightMaxMinutes', value: 30 }
    ]);
    expect(read('From now on keep weeknight dinners under 30 minutes')).toEqual([
      { field: 'weeknightMaxMinutes', value: 30 }
    ]);
    expect(read('Weeknight dinners need to be done in 25 minutes')).toEqual([]);
  });
});

describe('the card and automatic memory always agree on household size and time', () => {
  const messages = [
    'I usually cook for 15 minutes.',
    'I cook for 2 people tonight and usually 4.',
    'If we cook for six, how much rice?',
    'I usually cook for 2 to 4 people.',
    'I usually cook for four',
    'I try to keep weeknight dinners under 30 minutes',
    'Do we usually cook for 5?',
    'We usually cook for 3 or 4'
  ];
  for (const m of messages) {
    it(m, () => {
      const card = detectRememberSuggestions(m).filter(
        (s) => s.field === 'householdServings' || s.field === 'weeknightMaxMinutes'
      );
      expect(card).toEqual(detectAutoMemory(m));
    });
  }
});

describe('dietary goals: natural statements are offered, never inferred beyond keto', () => {
  it('reads the supported goal with a total-carb limit', () => {
    expect(read('I eat keto, under 20g carbs per serving')).toEqual([
      { field: 'dietaryGoal', value: { id: 'keto', maxCarbsPerServing: 20 } }
    ]);
  });

  it('a dietary goal is never part of automatic memory', () => {
    expect(detectAutoMemory('I eat keto. I usually cook for four.')).toEqual([
      { field: 'householdServings', value: 4 }
    ]);
  });

  it('with the flag off only an explicit ask is read', () => {
    expect(readPreferenceStatements('I eat keto', { naturalDiet: false })).toEqual([]);
    expect(readPreferenceStatements('Remember that I eat keto', { naturalDiet: false })).toEqual([
      { field: 'dietaryGoal', value: { id: 'keto' } }
    ]);
  });
});

describe('PR #1072 second review: an explicit refusal covers the whole message', () => {
  for (const m of [
    "I usually cook for four. Please don't save this.",
    "Don't remember this: I usually cook for six.",
    "I usually cook for four, but don't remember that.",
    'I usually cook for four. No need to remember that.',
    'We’re a household of three now, don’t store that',
    "I eat keto, but don't save it",
    "Don't add this to your memory. I try to keep weeknight dinners under 30 minutes.",
    'Never remember this. We usually cook for 4'
  ]) {
    it(`“${m}” → no automatic save, no card`, () => {
      expect(read(m)).toEqual([]);
      expect(detectRememberSuggestions(m)).toEqual([]);
      expect(detectRememberSuggestions(m, { naturalDiet: false })).toEqual([]);
      expect(detectAutoMemory(m)).toEqual([]);
      expect(refusesMemory(m)).toBe(true);
    });
  }

  it('“don’t forget” and “I don’t remember” are not refusals', () => {
    expect(refusesMemory("Don't forget I usually cook for four")).toBe(false);
    // Not a refusal, but its "don't" still counts as a negation: conservative, nothing saved.
    expect(read("Don't forget I usually cook for four")).toEqual([]);
    expect(refusesMemory("I don't remember the recipe. I usually cook for four.")).toBe(false);
    expect(read("I don't remember the recipe. I usually cook for four.")).toEqual([
      { field: 'householdServings', value: 4 }
    ]);
  });
});

describe('PR #1072 second review: decimals are never a household size', () => {
  for (const m of [
    'I usually cook for 1.5 hours.',
    'I usually cook for 2.5 hours on Sundays.',
    'I usually cook for 1.5 hours',
    'I usually cook for 1,5 hours.',
    'I usually cook for 2.5.',
    'We usually cook for 3.5 people',
    'I usually cook for 0.5 hours. Thanks!',
    'Weeknight dinners: I keep them under 22.5 minutes'
  ]) {
    it(`“${m}” → nothing`, () => {
      expect(read(m)).toEqual([]);
      expect(detectRememberSuggestions(m)).toEqual([]);
    });
  }

  it('a decimal elsewhere does not break sentence splitting', () => {
    expect(read('I bought 2.5 lbs of rice. I usually cook for four.')).toEqual([
      { field: 'householdServings', value: 4 }
    ]);
    expect(read('I usually cook for 4. I eat 1.5 cups of rice.')).toEqual([
      { field: 'householdServings', value: 4 }
    ]);
  });
});

describe('PR #1072 third review: refusals, colons and conflicting values', () => {
  for (const m of [
    "I usually cook for four. I don't want you to remember this.",
    'I usually cook for four. I don’t want you to remember this.',
    "We don't need Cheffy to save that. We usually cook for 4",
    "I don't want this remembered. I usually cook for four",
    "I'd rather you didn't save that. We usually cook for 4",
    'I would prefer not to store this: I keep weeknight dinners under 30 minutes'
  ]) {
    it(`“${m}” is a refusal: no automatic save, no card`, () => {
      expect(refusesMemory(m)).toBe(true);
      expect(read(m)).toEqual([]);
      expect(detectRememberSuggestions(m)).toEqual([]);
      expect(detectAutoMemory(m)).toEqual([]);
    });
  }

  it('“I don’t remember the recipe” is still not a refusal', () => {
    expect(refusesMemory("I don't remember the recipe. I usually cook for four.")).toBe(false);
    expect(refusesMemory("I don't want you to forget the salt")).toBe(false);
    expect(read("I don't remember the recipe. I usually cook for four.")).toEqual([
      { field: 'householdServings', value: 4 }
    ]);
  });

  for (const m of [
    'Tonight: I cook for four.',
    'This week: we cook for 2',
    'My mom said: I usually cook for six.',
    'Fridays: I keep weeknight dinners under 15 minutes'
  ]) {
    it(`“${m}” keeps the context before the colon → nothing`, () => {
      expect(read(m)).toEqual([]);
      expect(detectRememberSuggestions(m)).toEqual([]);
      expect(detectAutoMemory(m)).toEqual([]);
    });
  }

  it('a plain lead-in before a colon still reads', () => {
    expect(read('Quick note: I usually cook for four.')).toEqual([
      { field: 'householdServings', value: 4 }
    ]);
  });

  for (const m of [
    'We usually cook for 4, we usually cook for 6.',
    'We usually cook for 4, we usually cook for 60.',
    'I cook for 2, we are a family of 5',
    'I keep weeknight dinners under 30 minutes, I keep weeknight dinners under 45 minutes.'
  ]) {
    it(`“${m}” states two values in one clause → nothing`, () => {
      expect(read(m)).toEqual([]);
      expect(detectRememberSuggestions(m)).toEqual([]);
      expect(detectAutoMemory(m)).toEqual([]);
    });
  }

  it('the same value stated twice still reads', () => {
    expect(read('We usually cook for 4, we usually cook for four.')).toEqual([
      { field: 'householdServings', value: 4 }
    ]);
  });
});
