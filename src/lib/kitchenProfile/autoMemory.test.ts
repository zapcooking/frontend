import { describe, it, expect } from 'vitest';
import {
  AUTO_MEMORY_MAX_CHARS,
  autoMemoryPhrase,
  detectAutoMemory,
  pendingAutoMemory
} from './autoMemory';

const saves = (message: string) => detectAutoMemory(message);

describe('detectAutoMemory: clear, lasting statements', () => {
  const cases: Array<[string, Array<{ field: string; value: number }>]> = [
    ['I usually cook for four', [{ field: 'householdServings', value: 4 }]],
    ['I try to keep weeknight dinners under 30 minutes', [{ field: 'weeknightMaxMinutes', value: 30 }]],
    ['We’re a household of three now', [{ field: 'householdServings', value: 3 }]],
    ["We're a family of 5.", [{ field: 'householdServings', value: 5 }]],
    ['We always cook for 2', [{ field: 'householdServings', value: 2 }]],
    ['There are 6 of us', [{ field: 'householdServings', value: 6 }]],
    ['Our weeknight dinners need to be done in 25 minutes', [{ field: 'weeknightMaxMinutes', value: 25 }]],
    [
      'I keep weeknight meals to no more than 40 minutes',
      [{ field: 'weeknightMaxMinutes', value: 40 }]
    ],
    [
      'We usually cook for 4. I keep weeknight dinners under 30 minutes. Any pasta ideas?',
      [
        { field: 'householdServings', value: 4 },
        { field: 'weeknightMaxMinutes', value: 30 }
      ]
    ],
    // The lasting part is saved; the one-time part after "but" is not.
    [
      'We usually cook for 4, but tonight it is just two of us',
      [{ field: 'householdServings', value: 4 }]
    ]
  ];
  for (const [message, expected] of cases) {
    it(message, () => {
      expect(saves(message)).toEqual(expected);
    });
  }
});

describe('detectAutoMemory: never saves', () => {
  const never: Array<[string, string]> = [
    ['one-time', 'Dinner for two tonight'],
    ['one-time', 'Keep this week’s dinners under 25 minutes'],
    ['one-time', 'Just for tonight, we cook for 6'],
    ['one-time', 'This week we cook for 3'],
    ['question', 'Do we usually cook for 4?'],
    ['question', 'Should I keep weeknight dinners under 30 minutes?'],
    ['question', 'I usually cook for four, is that a lot?'],
    ['question', 'Can you plan for a household of three'],
    ['hypothetical', 'If we cook for 6, how much rice?'],
    ['hypothetical', 'We might cook for 5 soon'],
    ['hypothetical', 'Maybe we cook for 3 from now on'],
    ['hypothetical', 'When my parents visit we cook for 8'],
    ['hypothetical', 'I’m thinking about keeping weeknight dinners under 20 minutes'],
    ['negation', 'I don’t usually cook for four'],
    ['negation', 'We’re not a household of three anymore'],
    ['negation', 'I never keep weeknight dinners under 30 minutes'],
    ['past', 'We used to cook for 6'],
    ['past', 'We were a family of 5'],
    ['someone else', 'My sister’s household of five needs ideas'],
    ['someone else', 'My mom usually cooks for 4'],
    ['someone else', 'They usually cook for four'],
    ['reported', 'My friend said “we usually cook for 4”'],
    ['unclear', 'We usually cook for 3 or 4'],
    ['unclear', 'We usually cook for 3-4'],
    ['unclear', 'I keep weeknight dinners under 30ish minutes'],
    ['unclear', 'We cook for about 4'],
    ['unclear', 'I keep weeknight dinners under 30 or 45 minutes'],
    ['conflicting', 'We usually cook for 4. We’re a household of three.'],
    ['conflicting', 'We usually cook for 4. Do we always cook for 5?'],
    ['occasion', 'We usually cook for 8 on Sundays'],
    ['no first person', 'Household of four recipes please'],
    ['no first person', 'Weeknight dinners need to be done in 25 minutes'],
    ['out of range', 'We usually cook for 40'],
    ['out of range', 'I keep weeknight dinners under 2 minutes'],
    ['not supported', 'Remember that I eat keto'],
    ['not supported', 'I like to cook with what I already have'],
    ['empty', '']
  ];
  for (const [why, message] of never) {
    it(`${why}: ${message || '(empty)'}`, () => {
      expect(saves(message)).toEqual([]);
    });
  }

  it('long pasted text is skipped', () => {
    const pasted = `We usually cook for 4. ${'Stir the sauce slowly. '.repeat(30)}`;
    expect(pasted.length).toBeGreaterThan(AUTO_MEMORY_MAX_CHARS);
    expect(saves(pasted)).toEqual([]);
  });
});

describe('pendingAutoMemory', () => {
  it('ignores a repeated value that matches the saved one', () => {
    expect(pendingAutoMemory({ householdServings: 4 }, 'I usually cook for four')).toEqual([]);
  });

  it('keeps a changed value', () => {
    expect(pendingAutoMemory({ householdServings: 4 }, 'We’re a household of three now')).toEqual([
      { field: 'householdServings', value: 3 }
    ]);
  });
});

describe('autoMemoryPhrase', () => {
  it('uses the actual value', () => {
    expect(autoMemoryPhrase('householdServings', 4)).toBe('cooking for 4');
    expect(autoMemoryPhrase('weeknightMaxMinutes', 30)).toBe('weeknight dinners under 30 min');
  });
});
