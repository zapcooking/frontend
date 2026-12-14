import { describe, it, expect } from 'vitest';
import {
  clearKitchenProfileField,
  formatKitchenProfileValue,
  isKitchenProfileEmpty,
  kitchenProfileStorageKey,
  readKitchenProfile,
  sanitizeKitchenProfile,
  setKitchenProfileField,
  writeKitchenProfile,
  type ProfileStorage
} from './profile';

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);

function memoryStorage(): ProfileStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k)
  };
}

describe('sanitizeKitchenProfile', () => {
  it('keeps valid fields and rounds numbers', () => {
    expect(
      sanitizeKitchenProfile({ householdServings: 3.6, weeknightMaxMinutes: 25, pantryFirst: true })
    ).toEqual({ householdServings: 4, weeknightMaxMinutes: 25, pantryFirst: true });
  });

  it('drops unknown keys, out-of-range values, strings and pantryFirst:false', () => {
    expect(
      sanitizeKitchenProfile({
        householdServings: 0,
        weeknightMaxMinutes: 9999,
        pantryFirst: false,
        diet: 'keto',
        notes: 'free text'
      })
    ).toEqual({});
    expect(sanitizeKitchenProfile({ householdServings: '4' })).toEqual({});
    expect(sanitizeKitchenProfile(null)).toEqual({});
    expect(sanitizeKitchenProfile([1, 2])).toEqual({});
  });

  it('every field is optional and individually clearable', () => {
    let p = setKitchenProfileField({}, 'householdServings', 2);
    p = setKitchenProfileField(p, 'pantryFirst', true);
    expect(p).toEqual({ householdServings: 2, pantryFirst: true });
    p = clearKitchenProfileField(p, 'householdServings');
    expect(p).toEqual({ pantryFirst: true });
    p = clearKitchenProfileField(p, 'pantryFirst');
    expect(isKitchenProfileEmpty(p)).toBe(true);
  });

  it('formats values for review', () => {
    expect(formatKitchenProfileValue('householdServings', 1)).toBe('1 serving');
    expect(formatKitchenProfileValue('weeknightMaxMinutes', 25)).toBe('Under 25 minutes');
    expect(formatKitchenProfileValue('pantryFirst', undefined)).toBe('Not set');
  });
});

describe('per-account device storage', () => {
  it('keys by hex pubkey only', () => {
    expect(kitchenProfileStorageKey(A.toUpperCase())).toBe(`zc.kitchenProfile.v1:${A}`);
    expect(kitchenProfileStorageKey('')).toBeNull();
    expect(kitchenProfileStorageKey('npub1xyz')).toBeNull();
  });

  it('accounts never read each other', () => {
    const s = memoryStorage();
    expect(writeKitchenProfile(s, A, { householdServings: 4 })).toBe(true);
    expect(readKitchenProfile(s, A)).toEqual({ householdServings: 4 });
    expect(readKitchenProfile(s, B)).toEqual({});
  });

  it('an empty profile removes the entry', () => {
    const s = memoryStorage();
    writeKitchenProfile(s, A, { pantryFirst: true });
    writeKitchenProfile(s, A, {});
    expect(s.map.size).toBe(0);
  });

  it('no account → nothing written or read', () => {
    const s = memoryStorage();
    expect(writeKitchenProfile(s, '', { householdServings: 4 })).toBe(false);
    expect(s.map.size).toBe(0);
    expect(readKitchenProfile(s, null)).toEqual({});
  });

  it('survives junk, newer schemas and throwing storage', () => {
    const s = memoryStorage();
    s.map.set(`zc.kitchenProfile.v1:${A}`, '{not json');
    expect(readKitchenProfile(s, A)).toEqual({});
    s.map.set(`zc.kitchenProfile.v1:${A}`, JSON.stringify({ v: 99, profile: { householdServings: 2 } }));
    expect(readKitchenProfile(s, A)).toEqual({});
    s.map.set(
      `zc.kitchenProfile.v1:${A}`,
      JSON.stringify({ v: 1, profile: { householdServings: 2, sneaky: 'x' } })
    );
    expect(readKitchenProfile(s, A)).toEqual({ householdServings: 2 });
    const throwing: ProfileStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
      removeItem: () => {
        throw new Error('blocked');
      }
    };
    expect(readKitchenProfile(throwing, A)).toEqual({});
    expect(writeKitchenProfile(throwing, A, { householdServings: 2 })).toBe(false);
  });
});

describe('dietary goal (keto dinner drafts)', () => {
  it('keeps only a known goal and an in-range total-carb limit', async () => {
    const { sanitizeKitchenProfile, formatKitchenProfileValue } = await import('./profile');
    expect(sanitizeKitchenProfile({ dietaryGoal: { id: 'keto', maxCarbsPerServing: 20 } })).toEqual({
      dietaryGoal: { id: 'keto', maxCarbsPerServing: 20 }
    });
    expect(sanitizeKitchenProfile({ dietaryGoal: { id: 'keto', maxCarbsPerServing: 3, netCarbs: 10 } })).toEqual({
      dietaryGoal: { id: 'keto' }
    });
    expect(sanitizeKitchenProfile({ dietaryGoal: { id: 'carnivore' } })).toEqual({});
    expect(
      sanitizeKitchenProfile({ dietaryGoal: { id: 'keto', maxCarbsPerServing: 20, carbLimitAtMost: true } })
    ).toEqual({ dietaryGoal: { id: 'keto', maxCarbsPerServing: 20, carbLimitAtMost: true } });
    // The operator needs a limit, and only `true` is kept (absent = "under").
    expect(sanitizeKitchenProfile({ dietaryGoal: { id: 'keto', carbLimitAtMost: true } })).toEqual({ dietaryGoal: { id: 'keto' } });
    expect(
      sanitizeKitchenProfile({ dietaryGoal: { id: 'keto', maxCarbsPerServing: 20, carbLimitAtMost: 'yes' } })
    ).toEqual({ dietaryGoal: { id: 'keto', maxCarbsPerServing: 20 } });
    expect(formatKitchenProfileValue('dietaryGoal', { id: 'keto', maxCarbsPerServing: 20, carbLimitAtMost: true })).toBe(
      'Keto-friendly, at most 20 g total carbs per serving'
    );
    expect(sanitizeKitchenProfile({ dietaryGoal: 'keto' })).toEqual({});
    expect(formatKitchenProfileValue('dietaryGoal', { id: 'keto', maxCarbsPerServing: 20 })).toBe(
      'Keto-friendly, under 20 g total carbs per serving'
    );
  });

  it('entries written before the goal existed still read the same', async () => {
    const { readKitchenMemory } = await import('./profile');
    const pk = 'ab'.repeat(32);
    const mem = new Map([[`zc.kitchenProfile.v1:${pk}`, JSON.stringify({ v: 1, profile: { householdServings: 2 } })]]);
    const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: () => {}, removeItem: () => {} };
    expect(readKitchenMemory(storage, pk)).toEqual({ profile: { householdServings: 2 }, meta: {} });
  });
});
