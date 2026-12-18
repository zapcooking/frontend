import { describe, it, expect } from 'vitest';
import {
  plannerDefaultsFromProfile,
  plannerFieldsFromProfile,
  plannerProfileSummary
} from './planner';

const defaults = plannerDefaultsFromProfile({ householdServings: 4, weeknightMaxMinutes: 30 });

describe('plannerProfileSummary', () => {
  it('names the saved values that shaped a weeknight-dinner plan', () => {
    const form = { servings: '4', maxMinutes: '30', maxMinutesSource: 'profile' as const, manualUsePantry: false };
    expect(plannerProfileSummary(plannerFieldsFromProfile(defaults, form), form)).toBe(
      'Planned for 4 · Weeknight dinners under 30 min.'
    );
  });

  it('leaves out the limit when the plan isn’t weeknight dinners only', () => {
    const form = { servings: '4', maxMinutes: '', maxMinutesSource: 'profile' as const, manualUsePantry: false };
    expect(plannerProfileSummary(plannerFieldsFromProfile(defaults, form), form)).toBe('Planned for 4.');
  });

  it('a value the cook changed for this plan is theirs, not the profile’s', () => {
    const form = { servings: 6, maxMinutes: 45, maxMinutesSource: 'cook' as const, manualUsePantry: false };
    expect(plannerProfileSummary(plannerFieldsFromProfile(defaults, form), form)).toBeNull();
  });

  it('nothing saved: no line', () => {
    const none = plannerDefaultsFromProfile({});
    const form = { servings: '', maxMinutes: '', maxMinutesSource: 'profile' as const, manualUsePantry: false };
    expect(plannerProfileSummary(plannerFieldsFromProfile(none, form), form)).toBeNull();
  });
});
