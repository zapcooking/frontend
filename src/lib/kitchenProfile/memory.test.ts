import { describe, it, expect } from 'vitest';
import {
  readKitchenMemory,
  readKitchenProfile,
  sanitizeKitchenProfileMeta,
  writeKitchenProfile
} from './profile';
import { KITCHEN_PROFILE_SCOPES, learnedFrom } from './memory';
import { recipeTotalMinutes } from './recipeMinutes';

const PK = 'ab'.repeat(32);

function memStorage() {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k)
  };
}

describe('how each preference was learned (stored notes)', () => {
  it('round-trips structured notes next to the profile', () => {
    const st = memStorage();
    writeKitchenProfile(st, PK, { householdServings: 4 }, {
      householdServings: { source: 'cheffy', on: '2026-12-14' }
    });
    expect(readKitchenMemory(st, PK)).toEqual({
      profile: { householdServings: 4 },
      meta: { householdServings: { source: 'cheffy', on: '2026-12-14' } }
    });
    // Stored shape: structured values only.
    expect(JSON.parse([...st.m.values()][0])).toEqual({
      v: 1,
      profile: { householdServings: 4 },
      meta: { householdServings: { source: 'cheffy', on: '2026-12-14' } }
    });
  });

  it('entries from before organic memory still read, with no notes', () => {
    const st = memStorage();
    st.setItem('zc.kitchenProfile.v1:' + PK, JSON.stringify({ v: 1, profile: { pantryFirst: true } }));
    expect(readKitchenMemory(st, PK)).toEqual({ profile: { pantryFirst: true }, meta: {} });
    expect(readKitchenProfile(st, PK)).toEqual({ pantryFirst: true });
  });

  it('drops notes for unsaved fields, unknown sources, bad days and any extra text', () => {
    expect(
      sanitizeKitchenProfileMeta(
        {
          householdServings: { source: 'cheffy', on: '2026-12-14', message: 'we are 4' },
          weeknightMaxMinutes: { source: 'cheffy', on: '2026-12-14' },
          pantryFirst: { source: 'model', on: '2026-12-14' }
        },
        { householdServings: 4, pantryFirst: true }
      )
    ).toEqual({ householdServings: { source: 'cheffy', on: '2026-12-14' } });
  });
});

describe('"What Cheffy remembers" copy', () => {
  it('says how it was learned without quoting the chat', () => {
    expect(learnedFrom({ source: 'cheffy', on: '2026-12-14' })).toMatch(
      /^You told Cheffy and tapped Remember on .+2026\. The chat itself isn't kept\.$/
    );
    expect(learnedFrom({ source: 'preferences', on: '2026-12-14' })).toMatch(/^You set this in Preferences/);
    expect(learnedFrom({ source: 'suggestion', on: '2026-12-14' })).toMatch(/your own weeknight dinner picks/);
    expect(learnedFrom({ source: 'cheffy-auto', on: '2026-12-14' })).toMatch(
      /^You told Cheffy on .*remembered it automatically\. The chat itself isn't kept\.$/
    );
    expect(learnedFrom(undefined)).toMatch(/^Saved before/);
  });

  it('every field has a scope', () => {
    expect(Object.keys(KITCHEN_PROFILE_SCOPES).sort()).toEqual([
      'dietaryGoal',
      'householdServings',
      'pantryFirst',
      'swaps',
      'weeknightMaxMinutes'
    ]);
    expect(KITCHEN_PROFILE_SCOPES.pantryFirst).toMatch(/pantry list is never sent/);
    expect(KITCHEN_PROFILE_SCOPES.dietaryGoal).toMatch(/Share my dietary goal/);
    expect(KITCHEN_PROFILE_SCOPES.dietaryGoal).toMatch(/not net carbs/);
  });
});

describe('recipe total minutes', () => {
  it('uses tags, then the Details section, else unknown', () => {
    expect(recipeTotalMinutes({ tags: [['prep_time', '10 min'], ['cook_time', '15 min']] })).toBe(25);
    expect(
      recipeTotalMinutes({
        content: '## Details\n- ⏲️ Prep time: 5 min\n- 🍳 Cook time: 20 min\n- 🍽️ Servings: 2\n\n## Ingredients\n- 1 egg\n'
      })
    ).toBe(25);
    expect(recipeTotalMinutes({ content: 'no details here' })).toBeNull();
    expect(recipeTotalMinutes({})).toBeNull();
  });
});

describe('recipe minutes fill each part separately (PR #1067 review)', () => {
  it('a prep-only tag does not hide a long cook time in Details', () => {
    expect(
      recipeTotalMinutes({
        tags: [['prep_time', '10 min']],
        content: '## Details\n- ⏲️ Prep time: 10 min\n- 🍳 Cook time: 1 hour\n\n## Ingredients\n- 1 egg\n'
      })
    ).toBe(70);
    expect(
      recipeTotalMinutes({
        cookTime: '45 min',
        content: '## Details\n- ⏲️ Prep time: 15 min\n\n## Ingredients\n- 1 egg\n'
      })
    ).toBe(60);
  });
});
