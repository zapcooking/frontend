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
  grocery: {
    unsent: vi.fn(),
    saveEverything: vi.fn(),
    clear: vi.fn(),
    saveStatus: null as any
  },
  pantry: {
    unsent: vi.fn(),
    saveEverything: vi.fn(),
    clear: vi.fn(),
    saveStatus: null as any
  },
  hasPhrase: vi.fn(),
  backedUp: vi.fn(),
  openWallet: vi.fn(),
  account: null as any
}));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  h.account = (await import('svelte/store')).writable('anna');
  return { userPublickey: h.account };
});
vi.mock('$lib/publishQueue', () => ({ publishQueue: h.publishQueue }));
vi.mock('$lib/stores/plannerStore', () => ({ plannerStore: h.planner }));
vi.mock('$lib/stores/groceryStore', () => ({ groceryStore: h.grocery }));
vi.mock('$lib/stores/pantryStore', () => ({ pantryStore: h.pantry }));
vi.mock('$lib/savedPhrase', () => ({
  hasSavedPhrase: h.hasPhrase,
  isPhraseBackedUp: h.backedUp
}));
vi.mock('$lib/wallet/walletModalStore', () => ({ openWallet: h.openWallet }));
import { kitchenLeft, okToSignOut, signOutWarning } from './signOutWarning';

const { publishQueue, planner, grocery, pantry } = h;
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
  for (const store of [planner, grocery, pantry]) {
    store.unsent.mockReset().mockResolvedValue(NOTHING);
    store.saveEverything.mockReset().mockResolvedValue(undefined);
    store.clear.mockReset();
    store.saveStatus = writable(IDLE);
  }
  h.hasPhrase.mockReset().mockReturnValue(false);
  h.backedUp.mockReset().mockResolvedValue(false);
  h.openWallet.mockReset();
  vi.stubGlobal('localStorage', { getItem: () => null });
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
      expect(grocery.clear).toHaveBeenLastCalledWith(true);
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

describe('unsaved grocery changes', () => {
  beforeEach(() => void grocery.unsent.mockResolvedValue(UNSAVED));
  const names = () => get(signOutWarning)?.unsaved;

  it('are asked about alone, or together with meal changes, once', async () => {
    const asked = signOut();
    await reaches('ask');
    expect(names()).toEqual(['grocery']);
    get(signOutWarning)!.answer(false);
    await vi.waitFor(() => expect(asked.result).toBe(false));
    planner.unsent.mockResolvedValue(UNSAVED);
    signOut();
    await reaches('ask');
    expect(names()).toEqual(['planner', 'grocery']);
  });

  it('one of the two could not be saved: names only that one, and signs nobody out', async () => {
    planner.unsent.mockResolvedValue(UNSAVED);
    // One of them failing doesn't stop the other.
    planner.saveEverything.mockRejectedValue(new Error('broken'));
    grocery.saveEverything.mockImplementation(async () => {
      grocery.unsent.mockResolvedValue(NOTHING);
    });
    const asked = signOut();
    await reaches('ask');
    get(signOutWarning)!.save();
    await reaches('failed');
    expect(names()).toEqual(['planner']);
    expect(asked.result).toBeUndefined();
  });

  it('one finishes by itself: the question stands, and names only the other', async () => {
    planner.unsent.mockResolvedValue(UNSAVED);
    for (const store of [planner, grocery]) store.saveStatus.set({ ...IDLE, saving: ['x'] });
    signOut();
    await reaches('ask');
    planner.unsent.mockResolvedValue(NOTHING);
    planner.saveStatus.set(IDLE);
    await vi.waitFor(() => expect(names()).toEqual(['grocery']));
    expect(step()).toBe('ask');
    grocery.unsent.mockResolvedValue(NOTHING);
    grocery.saveStatus.set(IDLE);
    await reaches('saved');
  });
});

it("only a copy that can't be opened: asks", async () => {
  planner.unsent.mockResolvedValue({ unsaved: false, unopened: 1 });
  signOut();
  await reaches('unopened');
});

it('another account than the one shown: this page has nothing of its own to add', async () => {
  planner.unsent.mockResolvedValue(UNSAVED);
  expect(await kitchenLeft('anna')).toEqual({ unsaved: ['planner'], unopened: 0 });
  expect(await kitchenLeft('bea')).toEqual({ unsaved: [], unopened: 0 });
});

describe('a Spark recovery phrase saved here', () => {
  beforeEach(() => void h.hasPhrase.mockReturnValue(true));
  const question = () => get(signOutWarning)!;
  const settle = () => new Promise((r) => setTimeout(r, 10));

  it('no backup found: asks, and does what was picked', async () => {
    for (const picked of [false, true]) {
      const asked = signOut();
      await reaches('wallet');
      expect(h.backedUp).toHaveBeenLastCalledWith('anna');
      expect(asked.result).toBeUndefined();
      question().answer(picked);
      await vi.waitFor(() => expect(asked.result).toBe(picked));
      expect(get(signOutWarning)).toBe(null);
    }
    expect(h.openWallet).not.toHaveBeenCalled();
  });

  it('"Back up first" stays signed in and opens the wallet', async () => {
    const asked = signOut();
    await reaches('wallet');
    question().backUp();
    await vi.waitFor(() => expect(asked.result).toBe(false));
    expect(h.openWallet).toHaveBeenCalledTimes(1);
    expect(get(signOutWarning)).toBe(null);
  });

  it('a backup of it is found: no question', async () => {
    h.backedUp.mockResolvedValue(true);
    expect(await okToSignOut()).toBe(true);
    expect(get(signOutWarning)).toBe(null);
  });

  it('staying signed in during the check: a late answer changes nothing', async () => {
    for (const late of [true, false]) {
      planner.unsent.mockResolvedValue(UNSAVED);
      let found = (_yes: boolean) => {};
      h.backedUp.mockReturnValue(new Promise((r) => (found = r)));
      const asked = signOut();
      await reaches('ask');
      question().answer(true);
      expect(step()).toBe('checking');
      question().answer(false);
      await vi.waitFor(() => expect(asked.result).toBe(false));
      found(late);
      await settle();
      expect([asked.result, get(signOutWarning)]).toEqual([false, null]);
      expect(planner.clear).not.toHaveBeenCalled();
    }
  });

  it('unsent posts: the wallet question comes after that one', async () => {
    publishQueue.countUnsent.mockResolvedValue(2);
    const asked = signOut();
    await reaches('posts');
    question().answer(true);
    await reaches('wallet');
    expect(asked.result).toBeUndefined();
    question().answer(true);
    await vi.waitFor(() => expect(asked.result).toBe(true));
  });

  it('"Save and sign out" still asks about the wallet', async () => {
    planner.unsent.mockResolvedValue(UNSAVED);
    const asked = signOut();
    await reaches('ask');
    planner.unsent.mockResolvedValue(NOTHING);
    question().save();
    await reaches('wallet');
    expect(asked.result).toBeUndefined();
  });

  it('"Delete and sign out" deletes nothing before the wallet question is answered', async () => {
    planner.unsent.mockResolvedValue(UNSAVED);
    const asked = signOut();
    await reaches('ask');
    question().answer(true);
    await reaches('wallet');
    expect(planner.clear).not.toHaveBeenCalled();
    question().answer(true);
    await vi.waitFor(() => expect(asked.result).toBe(true));
    expect(planner.clear).toHaveBeenCalledWith(true);
  });

  it('a save that ends behind the wallet question leaves it standing', async () => {
    for (const left of [NOTHING, UNSAVED]) {
      planner.unsent.mockResolvedValue(UNSAVED);
      const asked = signOut();
      await reaches('ask');
      const finish = slowSave();
      question().save();
      question().answer(true);
      await reaches('wallet');
      finish(left);
      await settle();
      expect([asked.result, step()]).toEqual([undefined, 'wallet']);
      question().answer(false);
      await vi.waitFor(() => expect(asked.result).toBe(false));
    }
  });

  it('a session that never came back: asks about the phrase of its account', async () => {
    h.account.set('');
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => (key === 'nostrcooking_loggedInPublicKey' ? 'anna' : null)
    });
    signOut();
    await reaches('wallet');
    expect(h.hasPhrase).toHaveBeenLastCalledWith('anna');
    expect(h.backedUp).toHaveBeenLastCalledWith('anna');
  });

  it('a wallet saved while another question is open is asked about too', async () => {
    h.hasPhrase.mockReturnValue(false);
    publishQueue.countUnsent.mockResolvedValue(2);
    const asked = signOut();
    await reaches('posts');
    h.hasPhrase.mockReturnValue(true);
    question().answer(true);
    await reaches('wallet');
    expect(asked.result).toBeUndefined();
  });

  it('a wallet saved while unsent items are counted is asked about too', async () => {
    h.hasPhrase.mockReturnValue(false);
    publishQueue.countUnsent.mockImplementation(async () => {
      h.hasPhrase.mockReturnValue(true);
      return 0;
    });
    signOut();
    await reaches('wallet');
  });

  it('the account changes behind the question: it goes away', async () => {
    const asked = signOut();
    await reaches('wallet');
    h.account.set('ben');
    await vi.waitFor(() => expect(asked.result).toBe(false));
  });
});
