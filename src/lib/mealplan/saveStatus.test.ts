import { describe, expect, it } from 'vitest';
import { statusLine } from './saveCopy';

const A = '2026-W50';
const B = '2026-W51';
const none = { saving: [] as string[], failed: [] as string[], saved: null as string | null };

describe('statusLine', () => {
  it('is empty when there is nothing to say', () => {
    expect(statusLine(none, A, false)).toBeNull();
  });

  it('names the meal plan unless the week is on screen', () => {
    const saving = { ...none, saving: [A] };
    expect(statusLine(saving, A, false)).toEqual({ text: 'Saving… Keep Zap Cooking open.' });
    for (const elsewhere of [B, null]) {
      expect(statusLine(saving, elsewhere, false)).toEqual({
        text: 'Saving meal plan… Keep Zap Cooking open.'
      });
    }
    expect(statusLine({ ...none, saved: A }, A, false)).toEqual({ text: 'Saved' });
    expect(statusLine({ ...none, saved: A }, null, false)).toEqual({ text: 'Meal plan saved' });
  });

  it('shows a failure before a save still under way, and leads to it', () => {
    const both = { ...none, saving: [B], failed: [A] };
    expect(statusLine(both, B, false)).toEqual({ text: 'Meal plan not saved yet.', view: A });
    expect(statusLine(both, A, false)).toEqual({ text: 'Not saved yet.', view: A });
  });

  it('leads to the earliest failed week from anywhere else', () => {
    const two = { ...none, failed: [A, B] };
    expect(statusLine(two, null, false)?.view).toBe(A);
    expect(statusLine(two, B, false)).toEqual({ text: 'Not saved yet.', view: B });
  });

  it('is hidden only while the notice for that failure is on screen', () => {
    expect(statusLine({ ...none, failed: [A] }, A, true)).toBeNull();
    expect(statusLine({ ...none, failed: [A] }, B, true)?.view).toBe(A);
    // After Retry the notice is still there, but this says something else.
    expect(statusLine({ ...none, saving: [A] }, A, true)?.text).toContain('Saving');
  });
});
