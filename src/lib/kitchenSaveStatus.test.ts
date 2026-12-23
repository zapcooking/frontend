import { describe, expect, it } from 'vitest';
import {
  nextBatch,
  NO_BATCH,
  statusLine,
  type KitchenKind,
  type OnPage
} from './kitchenSaveStatus';
import type { SaveStatus } from './stores/unsentChanges';

const A = '2026-W50';
const B = '2026-W51';
const none: SaveStatus = { saving: [], failed: [], saved: null };
const week = (id: string): OnPage => ({ kind: 'planner', id });
const list = (id: string | null): OnPage => ({ kind: 'grocery', id });

type Changes = Partial<Record<KitchenKind, Partial<SaveStatus>>>;
const all = ({ planner, grocery, pantry }: Changes) => ({
  planner: { ...none, ...planner },
  grocery: { ...none, ...grocery },
  pantry: { ...none, ...pantry }
});
/** The line after each of these happened in turn. */
function lines(steps: Changes[], page: OnPage = null, noticeOnScreen = false) {
  let batch = NO_BATCH;
  return steps.map((step) => {
    batch = nextBatch(batch, all(step));
    return statusLine(all(step), batch, page, noticeOnScreen);
  });
}
const line = (step: Changes, page: OnPage = null, noticeOnScreen = false) =>
  lines([step], page, noticeOnScreen)[0];

describe('statusLine', () => {
  it('is empty when there is nothing to say', () => {
    expect(line({}, week(A))).toBeNull();
  });

  it('names what is saving unless it is on screen', () => {
    const planner = { saving: [A] };
    expect(line({ planner }, week(A))).toEqual({ text: 'Saving… Keep Zap Cooking open.' });
    for (const page of [week(B), null, list(A)]) {
      expect(line({ planner }, page)?.text).toBe('Saving meal plan… Keep Zap Cooking open.');
    }
    expect(line({ planner: { saved: A } }, week(A))?.text).toBe('Saved');
    expect(line({ planner: { saved: A } })?.text).toBe('Meal plan saved');

    const grocery = { saving: ['x'] };
    expect(line({ grocery }, list('x'))?.text).toBe('Saving… Keep Zap Cooking open.');
    for (const page of [list('y'), list(null), null]) {
      expect(line({ grocery }, page)?.text).toBe('Saving grocery list… Keep Zap Cooking open.');
    }
    expect(line({ grocery: { saved: 'x' } }, list('x'))?.text).toBe('Saved');
    expect(line({ grocery: { saved: 'x' } })?.text).toBe('Grocery list saved');

    const pantry = { saving: ['pantry'] };
    const here: OnPage = { kind: 'pantry', id: 'pantry' };
    expect(line({ pantry }, here)?.text).toBe('Saving… Keep Zap Cooking open.');
    expect(line({ pantry })?.text).toBe('Saving pantry… Keep Zap Cooking open.');
    expect(line({ pantry: { saved: 'pantry' } }, here)?.text).toBe('Saved');
    expect(line({ pantry: { saved: 'pantry' } })?.text).toBe('Pantry saved');
    const failed = { pantry: { failed: ['pantry'] } };
    expect(line(failed, here)?.text).toBe('Not saved yet.');
    expect(line(failed, here, true)).toBeNull();
    expect(line(failed)).toEqual({
      text: 'Pantry not saved yet.',
      view: { kind: 'pantry', id: 'pantry' }
    });
  });

  it('shows a failure before a save still under way, and leads to it', () => {
    const planner = { saving: [B], failed: [A] };
    const view = { kind: 'planner', id: A };
    expect(line({ planner }, week(B))).toEqual({ text: 'Meal plan not saved yet.', view });
    expect(line({ planner }, week(A))).toEqual({ text: 'Not saved yet.', view });
    expect(line({ planner: { saving: [B] }, grocery: { failed: ['x'] } }, week(B))).toEqual({
      text: 'Grocery list not saved yet.',
      view: { kind: 'grocery', id: 'x' }
    });
  });

  it('leads to the first failure from anywhere else, and to the one on screen first', () => {
    const planner = { failed: [A, B] };
    const grocery = { failed: ['x'] };
    expect(line({ planner, grocery })?.view).toEqual({ kind: 'planner', id: A });
    expect(line({ planner, grocery }, week(B))?.view).toEqual({ kind: 'planner', id: B });
    expect(line({ planner, grocery }, list('x'))).toEqual({
      text: 'Not saved yet.',
      view: { kind: 'grocery', id: 'x' }
    });
  });

  it('is hidden only while the notice for that failure is on screen', () => {
    const planner = { failed: [A] };
    expect(line({ planner }, week(A), true)).toBeNull();
    expect(line({ planner }, week(B), true)?.view?.id).toBe(A);
    // After Retry the notice is still there, but this says something else.
    expect(line({ planner: { saving: [A] } }, week(A), true)?.text).toContain('Saving');
    // The page with every list has a notice about all of them.
    expect(line({ grocery: { failed: ['x'] } }, list(null), true)).toBeNull();
    expect(line({ planner }, list(null), true)?.view?.id).toBe(A);
  });

  it('two kinds at once: one line, that stays until both are saved', () => {
    const texts = lines(
      [
        { planner: { saving: [A] } },
        { planner: { saving: [A] }, grocery: { saving: ['x'] } },
        { planner: { saved: A }, grocery: { saving: ['x'] } },
        { grocery: { saved: 'x' } },
        {},
        { grocery: { saving: ['x'] } },
        { grocery: { saved: 'x' } },
        // Another one starts while "saved" still shows.
        { planner: { saving: [A] }, grocery: { saved: 'x' } }
      ],
      week(A)
    ).map((l) => l?.text);
    expect(texts).toEqual([
      'Saving… Keep Zap Cooking open.',
      'Saving changes… Keep Zap Cooking open.',
      'Saving changes… Keep Zap Cooking open.',
      'Changes saved',
      undefined,
      'Saving grocery list… Keep Zap Cooking open.',
      'Grocery list saved',
      'Saving… Keep Zap Cooking open.'
    ]);
  });
});
