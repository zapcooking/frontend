import { beforeEach, describe, expect, it, vi } from 'vitest';
import { get, writable } from 'svelte/store';

const h = vi.hoisted(() => ({
  publishQueue: { countUnsent: vi.fn() },
  planner: {
    unsent: vi.fn(),
    saveEverything: vi.fn(),
    clear: vi.fn(),
    saveStatus: null as any
  },
  account: null as any
}));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  h.account = (await import('svelte/store')).writable('anna');
  return { userPublickey: h.account };
});
vi.mock('$lib/publishQueue', () => ({ publishQueue: h.publishQueue }));
vi.mock('$lib/stores/plannerStore', () => ({ plannerStore: h.planner }));
import { okToSignOut, plannerLeft, signOutWarning } from './signOutWarning';

const { publishQueue, planner } = h;
const NOTHING = { unsaved: false, unopened: 0 };
const UNSAVED = { unsaved: true, unopened: 0 };
const IDLE = { saving: [] as string[], failed: [] as string[], saved: null };

const step = () => get(signOutWarning)?.step;
const reaches = (want: string) => vi.waitFor(() => expect(step()).toBe(want));
/** Presses Sign out. `result` is undefined until it's decided. */
function signOut() {
  const asked = { result: undefined as boolean | undefined };
  void okToSignOut().then((ok) => (asked.result = ok));
  return asked;
}
/** A save that ends when told to. */
function slowSave() {
  let finish = () => {};
  planner.saveEverything.mockImplementation(() => new Promise<void>((r) => (finish = r)));
  return (left: object) => {
    planner.unsent.mockResolvedValue(left);
    finish();
  };
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  publishQueue.countUnsent.mockReset().mockResolvedValue(0);
  planner.unsent.mockReset().mockResolvedValue(NOTHING);
  planner.saveEverything.mockReset().mockResolvedValue(undefined);
  planner.clear.mockReset();
  planner.saveStatus = writable(IDLE);
  h.account.set('anna');
  signOutWarning.set(null);
});

it('nothing unsent: no question', async () => {
  expect(await okToSignOut()).toBe(true);
  expect(get(signOutWarning)).toBe(null);
});

it('only posts unsent: waits for the answer', async () => {
  publishQueue.countUnsent.mockResolvedValue(2);
  for (const answer of [false, true]) {
    const asked = okToSignOut();
    await reaches('posts');
    expect(get(signOutWarning)).toMatchObject({ posts: 2, unsaved: [], unopened: false });
    get(signOutWarning)!.answer(answer);
    expect(await asked).toBe(answer);
    expect(get(signOutWarning)).toBe(null);
  }
});

it("a queue or planner that can't be read doesn't keep anyone signed in", async () => {
  publishQueue.countUnsent.mockRejectedValue(new Error('locked'));
  planner.unsent.mockRejectedValue(new Error('locked'));
  // But there may be changes, so it asks before deleting them.
  const asked = signOut();
  await reaches('unopened');
  get(signOutWarning)!.answer(true);
  await vi.waitFor(() => expect(asked.result).toBe(true));
});

describe('unsaved meal changes', () => {
  beforeEach(() => void planner.unsent.mockResolvedValue(UNSAVED));

  it('asks, and saves nothing by itself', async () => {
    const asked = signOut();
    await reaches('ask');
    expect(get(signOutWarning)).toMatchObject({ posts: 0, unsaved: ['planner'] });
    expect(planner.saveEverything).not.toHaveBeenCalled();
    expect(asked.result).toBeUndefined();
  });

  it('saved, and nothing else unsent: signs out', async () => {
    const asked = signOut();
    await reaches('ask');
    const finish = slowSave();
    get(signOutWarning)!.save();
    expect(step()).toBe('saving');
    finish(NOTHING);
    await vi.waitFor(() => expect(asked.result).toBe(true));
    expect(get(signOutWarning)).toBe(null);
  });

  it('saved, with posts left: asks about those in the same window', async () => {
    publishQueue.countUnsent.mockResolvedValue(2);
    const asked = signOut();
    await reaches('ask');
    const finish = slowSave();
    get(signOutWarning)!.save();
    finish(NOTHING);
    await reaches('saved');
    expect(get(signOutWarning)?.posts).toBe(2);
    expect(asked.result).toBeUndefined();
  });

  it("some couldn't be saved: says so, and can try again", async () => {
    const asked = signOut();
    await reaches('ask');
    get(signOutWarning)!.save();
    await reaches('failed');
    expect(asked.result).toBeUndefined();
    planner.unsent.mockResolvedValue(NOTHING);
    get(signOutWarning)!.save();
    await vi.waitFor(() => expect(asked.result).toBe(true));
  });

  it('staying signed in while saving: the save carries on, and signs nobody out', async () => {
    for (const left of [NOTHING, UNSAVED]) {
      planner.unsent.mockResolvedValue(UNSAVED);
      const asked = signOut();
      await reaches('ask');
      const finish = slowSave();
      get(signOutWarning)!.save();
      get(signOutWarning)!.answer(false);
      await vi.waitFor(() => expect(asked.result).toBe(false));
      finish(left);
      await new Promise((r) => setTimeout(r, 10));
      expect([asked.result, get(signOutWarning)]).toEqual([false, null]);
      expect(planner.clear).not.toHaveBeenCalled();
    }
  });

  it('deleting stops the planner at once, also while saving', async () => {
    for (const saving of [false, true]) {
      planner.clear.mockReset();
      const asked = signOut();
      await reaches('ask');
      if (saving) {
        slowSave();
        get(signOutWarning)!.save();
      }
      get(signOutWarning)!.answer(true);
      expect(planner.clear.mock.calls).toEqual([[true]]);
      await vi.waitFor(() => expect(asked.result).toBe(true));
    }
  });

  it('everything saved before a button was picked: says so, and waits', async () => {
    planner.saveStatus.set({ ...IDLE, saving: ['2026-W51'] });
    const asked = signOut();
    await reaches('ask');
    planner.unsent.mockResolvedValue(NOTHING);
    planner.saveStatus.set(IDLE);
    await reaches('saved');
    expect(asked.result).toBeUndefined();
  });

  it('this tab finished, but a kept change is still unsaved: the question stands', async () => {
    planner.saveStatus.set({ ...IDLE, saving: ['2026-W51'] });
    signOut();
    await reaches('ask');
    planner.saveStatus.set(IDLE);
    await new Promise((r) => setTimeout(r, 10));
    expect(step()).toBe('ask');
  });

  it("a copy that can't be opened: the rest are saved first, and it never signs out by itself", async () => {
    planner.unsent.mockResolvedValue({ unsaved: true, unopened: 1 });
    const asked = signOut();
    await reaches('ask');
    expect(get(signOutWarning)?.unopened).toBe(true);
    planner.unsent.mockResolvedValue({ unsaved: false, unopened: 1 });
    get(signOutWarning)!.save();
    await reaches('unopened');
    expect(planner.saveEverything).toHaveBeenCalledTimes(1);
    expect(asked.result).toBeUndefined();
  });

  it('the account changes behind the question: it goes away, and nothing is deleted', async () => {
    const asked = signOut();
    await reaches('ask');
    h.account.set('ben');
    await vi.waitFor(() => expect(asked.result).toBe(false));
    expect(planner.clear).not.toHaveBeenCalled();
  });
});

it("only a copy that can't be opened: asks", async () => {
  planner.unsent.mockResolvedValue({ unsaved: false, unopened: 1 });
  signOut();
  await reaches('unopened');
});

it('another account than the one shown: this page has nothing of its own to add', async () => {
  planner.unsent.mockResolvedValue(UNSAVED);
  expect(await plannerLeft('anna')).toEqual(UNSAVED);
  expect(await plannerLeft('bea')).toEqual(NOTHING);
});
