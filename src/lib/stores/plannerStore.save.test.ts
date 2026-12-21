/**
 * Saving a week: real NDK, store and service against small relays in memory.
 * Only the network, sign-in, the relay list and encryption are faked.
 *
 * A save replaces the whole week on relays. So each test looks at what a relay
 * holds afterwards, with another device saving at the worst moment.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { get } from 'svelte/store';
import NDK, { NDKPrivateKeySigner } from '@nostr-dev-kit/ndk';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';

const h = vi.hoisted(() => ({
  keptTabs: [] as { written(): Promise<void> }[],
  writeRelays: [] as string[],
  /** The signer can't unlock any text that has one of these in it. */
  locked: [] as string[],
  /** How often it was asked to approve a save, and what happens each time. */
  asks: 0,
  /** How often it was asked to unlock something. */
  unlocks: 0,
  onAsk: (async () => {}) as (ask: number) => Promise<void>,
  /** Runs when a save asks which relays it goes to. */
  onRelayList: () => {},
  /** Resolves once the stored sign-in is back. */
  restored: Promise.resolve(),
  /** A passkey session that isn't unlocked: the account is known, but not signed in. */
  passkeyLocked: false,
  onAuth: new Set<() => void>()
}));

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable(null), userPublickey: writable(''), ndkReady: Promise.resolve() };
});
vi.mock('$lib/relayListCache', () => ({
  getOutboxRelays: async () => {
    h.onRelayList();
    return h.writeRelays;
  },
  getInboxRelays: async () => []
}));
vi.mock('$lib/encryptionService', () => ({
  detectEncryptionMethod: () => 'nip44',
  encrypt: async (_to: string, text: string) => {
    await h.onAsk(++h.asks);
    return { ciphertext: text };
  },
  decrypt: async (_from: string, text: string) => {
    h.unlocks++;
    if (h.locked.some((part: string) => text.includes(part))) throw new Error('denied');
    return text;
  }
}));
/** Every tab's kept copies, so a test can wait until they're written. */
vi.mock('$lib/keptChanges', async (original: () => Promise<typeof import('$lib/keptChanges')>) => {
  const real = await original();
  const createKeptTab: typeof real.createKeptTab = (...args) => {
    const tab = real.createKeptTab(...args);
    h.keptTabs.push(tab);
    return tab;
  };
  return { ...real, createKeptTab };
});
vi.mock('$lib/extensionRestore', () => ({ whenExtensionRestored: async () => {} }));
vi.mock('$lib/authManager', () => ({
  getAuthManager: () => ({ getState: () => ({ authMethod: 'nip07' }) }),
  whenAuthManagerCreated: async () => {
    const { get } = await import('svelte/store');
    const { userPublickey } = await import('$lib/nostr');
    return {
      whenRestored: () => h.restored,
      getState: () => ({ isAuthenticated: !h.passkeyLocked, publicKey: get(userPublickey) }),
      subscribe: (listener: () => void) => {
        h.onAuth.add(listener);
        return () => h.onAuth.delete(listener);
      }
    };
  }
}));

import { ndk as ndkStore, userPublickey } from '$lib/nostr';
import { createKeptTab, deleteKept } from '$lib/keptChanges';
import { parseKeptWeek, type KeptWeek } from '$lib/mealplan/keptWeek';
import { fakeKeptStorage } from '../../test/fakeKeptStorage';
import { TestRelay, type StoredEvent } from '../../test/testRelay';
import { plannerStore } from './plannerStore';

const setNdk = (ndkStore as unknown as { set(v: unknown): void }).set;
const setPubkey = (userPublickey as unknown as { set(v: string): void }).set;

const WEEK = '2026-W29';
const OTHER_WEEK = '2026-W30';
// So a save doesn't wait half a second for other tabs. Those messages: twoTabs.test.ts.
Reflect.deleteProperty(globalThis, 'BroadcastChannel');

const T0 = 1_760_000_000;
const alice = generateSecretKey();
const bob = generateSecretKey();

type Meals = Record<string, string>;
/** `{ mon: 'Cod', 'tue.lunch': 'Soup', notes: 'busy', 'mon.notes': 'early' }`. Dinner unless it says. */
function payload(meals: Meals, week = WEEK, more: object = {}) {
  const days: Record<string, any> = {};
  let notes: string | undefined;
  for (const [spot, text] of Object.entries(meals)) {
    const [day, slot = 'dinner'] = spot.split('.');
    if (day === 'notes') notes = text;
    else if (slot === 'notes') (days[day] ??= {}).notes = text;
    else ((days[day] ??= {}).slots ??= {})[slot] = { type: 'text', text };
  }
  return { schemaVersion: 1, week, days, notes, createdAt: T0, updatedAt: T0, ...more };
}
function event(at: number, body: object, week = WEEK, secret = alice): StoredEvent {
  const content = JSON.stringify(body);
  return finalizeEvent(
    { kind: 30078, created_at: at, tags: [['d', `mealplan-${week}`]], content },
    secret
  );
}
const plan = (at: number, meals: Meals, secret = alice) => event(at, payload(meals), WEEK, secret);

let relays: TestRelay[] = [];
let client: NDK;

async function signIn(count = 1, secret = alice): Promise<TestRelay[]> {
  relays = Array.from({ length: count }, () => new TestRelay());
  h.writeRelays = relays.map((r) => r.url);
  client = new NDK({
    explicitRelayUrls: h.writeRelays,
    signer: new NDKPrivateKeySigner(Buffer.from(secret).toString('hex'))
  });
  void client.connect();
  await vi.waitFor(() => expect(client.pool.connectedRelays().length).toBe(relays.length));
  setNdk(client);
  setPubkey(getPublicKey(secret));
  return relays;
}

/** What a relay holds, in the form `payload` takes. */
function mealsOf(body: any): Meals {
  const meals: Meals = {};
  for (const [day, d] of Object.entries<any>(body.days)) {
    for (const [slot, meal] of Object.entries<any>(d.slots ?? {})) {
      meals[slot === 'dinner' ? day : `${day}.${slot}`] = meal.text ?? meal.a;
    }
    if (d.notes) meals[`${day}.notes`] = d.notes;
  }
  if (body.notes) meals.notes = body.notes;
  return meals;
}
/** The newest version, as a relay decides it. */
function newest(relay: TestRelay, week = WEEK): StoredEvent | undefined {
  return relay.events
    .filter((e) => e.kind === 30078 && e.tags.some((t) => t[1] === `mealplan-${week}`))
    .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1))[0];
}
const held = (relay: TestRelay, week = WEEK) => {
  const found = newest(relay, week);
  return found && mealsOf(JSON.parse(found.content));
};
const shown = (week = WEEK) => {
  const state = get(plannerStore).weeks[week];
  return state?.status === 'ok' ? mealsOf(state.plan) : state?.status;
};
const put = (spot: string, text: string, week = WEEK) => {
  const [day, slot = 'dinner'] = spot.split('.') as [any, any];
  return plannerStore.setSlot(week, day, slot, { type: 'text', text });
};

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  h.locked = [];
  h.asks = 0;
  h.onAsk = async () => {};
  h.onRelayList = () => {};
});

afterEach(() => {
  vi.useRealTimers();
  plannerStore.clear();
  setPubkey('');
  for (const relay of client?.pool.relays.values() ?? []) relay.disconnect();
  relays.forEach((r) => r.close());
  relays = [];
  vi.restoreAllMocks();
});

describe('another device saved since this tab loaded the week', () => {
  for (const [when, at] of [
    ['before', T0 + 100],
    // Its clock is ahead, so this tab's save would otherwise be dated earlier.
    ['dated after', Math.floor(Date.now() / 1000) + 3600]
  ] as const) {
    it(`a meal saved ${when} this edit is kept, and so is the edit`, async () => {
      const [relay] = await signIn();
      relay.events = [plan(T0, { mon: 'Cod' })];
      await plannerStore.goToWeek(WEEK);
      relay.events.push(plan(at, { mon: 'Cod', thu: 'Pizza' }));
      put('tue', 'Soup');
      await plannerStore.saveNow();
      expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup', thu: 'Pizza' });
      expect(shown()).toEqual({ mon: 'Cod', tue: 'Soup', thu: 'Pizza' });
    });
  }
});

const why = (week = WEEK) => get(plannerStore.notices)[week]?.why;
const conflicts = () => get(plannerStore.notices)[WEEK]?.conflicts;
const HOUR = 3600;
const later = () => Math.floor(Date.now() / 1000) + HOUR;
/** Every deletion a relay holds. */
const deletionsOn = (relay: TestRelay) => relay.events.filter((e) => e.kind === 5);
const deletion = (at: number) =>
  finalizeEvent(
    {
      kind: 5,
      created_at: at,
      tags: [['a', `30078:${getPublicKey(alice)}:mealplan-${WEEK}`]],
      content: ''
    },
    alice
  );

/** Loads `has`, then another device saves `theirs` on every relay. */
async function changedElsewhere(has: Meals, theirs: Meals, count = 1) {
  const all = await signIn(count);
  for (const relay of all) relay.events = [plan(T0, has)];
  await plannerStore.goToWeek(WEEK);
  for (const relay of all) relay.events.push(plan(T0 + 100, theirs));
  return all;
}

const skipWaits = () =>
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date']
  });
async function pass(ms: number) {
  for (let gone = 0; gone < ms; gone += 100) {
    await vi.advanceTimersByTimeAsync(100);
    await new Promise((resolve) => setImmediate(resolve));
  }
}
/** Runs `work` with timers sped up: for relays that never answer. */
async function withoutWaiting(work: () => Promise<unknown>) {
  skipWaits();
  let done = false;
  const running = work().finally(() => (done = true));
  while (!done) await pass(100);
  await running;
}

describe('every way to change a week', () => {
  const recipe = { day: 'tue' as const, slot: 'dinner' as const, a: '30023:a:pie', title: 'Pie' };
  const ways: [string, () => boolean, Meals][] = [
    ['a meal', () => put('tue', 'Soup'), { mon: 'Cod', tue: 'Soup' }],
    ['a cleared meal', () => plannerStore.clearSlot(WEEK, 'mon', 'dinner'), {}],
    [
      'a day note',
      () => plannerStore.setDayNotes(WEEK, 'mon', 'early'),
      { mon: 'Cod', 'mon.notes': 'early' }
    ],
    ['the week note', () => plannerStore.setWeekNotes(WEEK, 'busy'), { mon: 'Cod', notes: 'busy' }],
    [
      'a Cheffy plan',
      () => plannerStore.applyGeneratedPlan(WEEK, [recipe]),
      { mon: 'Cod', tue: '30023:a:pie' }
    ]
  ];
  for (const [what, change, mine] of ways) {
    it(`${what} keeps what another device saved`, async () => {
      const [relay] = await changedElsewhere({ mon: 'Cod' }, { mon: 'Cod', 'thu.notes': 'guests' });
      expect(change()).toBe(true);
      await plannerStore.saveNow();
      expect(held(relay)).toEqual({ ...mine, 'thu.notes': 'guests' });
      expect(plannerStore.hasUnsavedEdit(WEEK)).toBe(false);
    });
  }

  it('keeps fields this version does not know', async () => {
    const [relay] = await signIn();
    relay.events = [event(T0, payload({ mon: 'Cod' }))];
    await plannerStore.goToWeek(WEEK);
    const theirs = payload({ mon: 'Cod' }, WEEK, { mood: 'calm' });
    theirs.days.mon.weather = 'rain';
    relay.events.push(event(T0 + 100, theirs));
    put('tue', 'Soup');
    await plannerStore.saveNow();
    const body = JSON.parse(newest(relay)!.content);
    expect([body.mood, body.days.mon.weather]).toEqual(['calm', 'rain']);
  });

  it('keeps a first plan that another device made for an empty week', async () => {
    const [relay] = await signIn();
    await plannerStore.goToWeek(WEEK);
    relay.events = [plan(T0, { thu: 'Pizza' })];
    put('tue', 'Soup');
    await plannerStore.saveNow();
    expect(held(relay)).toEqual({ tue: 'Soup', thu: 'Pizza' });
  });

  it('finds a newer version that only one of the relays has', async () => {
    const [one, two] = await signIn(2);
    one.events = two.events = [plan(T0, { mon: 'Cod' })];
    await plannerStore.goToWeek(WEEK);
    two.events = [plan(T0 + 100, { mon: 'Cod', thu: 'Pizza' })];
    put('tue', 'Soup');
    await plannerStore.saveNow();
    expect(held(one)).toEqual({ mon: 'Cod', tue: 'Soup', thu: 'Pizza' });
  });
});

it('waits for a slow relay that has a newer version', async () => {
  const [, , slow] = await changedElsewhere({ mon: 'Cod' }, { mon: 'Cod' }, 3);
  slow.events.push(plan(T0 + 200, { mon: 'Cod', thu: 'Pizza' }));
  slow.slow = 4000;
  put('tue', 'Soup');
  await withoutWaiting(() => plannerStore.saveNow());
  expect([held(slow), h.asks]).toEqual([{ mon: 'Cod', tue: 'Soup', thu: 'Pizza' }, 1]);
});

it('a meal saved here and then cleared somewhere else stays cleared', async () => {
  const [relay] = await signIn();
  relay.events = [plan(T0, { mon: 'Cod' })];
  await plannerStore.goToWeek(WEEK);
  put('tue', 'Soup');
  await plannerStore.saveNow();
  relay.events.push(plan(later(), { mon: 'Cod' }));
  put('wed', 'Rice');
  await plannerStore.saveNow();
  expect(held(relay)).toEqual({ mon: 'Cod', wed: 'Rice' });
});

describe('saved somewhere else while the signer is asking', () => {
  it('drops what was signed, says so, and asks once more', async () => {
    const [relay] = await signIn();
    relay.events = [plan(T0, { mon: 'Cod' })];
    await plannerStore.goToWeek(WEEK);
    const said: unknown[] = [];
    h.onAsk = async (ask: number) => {
      said.push(get(plannerStore.notices)[WEEK]);
      if (ask === 1) relay.events.push(plan(T0 + 100, { mon: 'Cod', thu: 'Pizza' }));
    };
    put('tue', 'Soup');
    await plannerStore.saveNow();
    expect(said).toEqual([undefined, { signingAgain: true }]);
    expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup', thu: 'Pizza' });
    expect(get(plannerStore.notices)).toEqual({});
    // The first one was never sent.
    expect(relay.events).toHaveLength(3);
  });

  it('stops after the second time, and Retry saves everything', async () => {
    const [relay] = await signIn();
    relay.events = [plan(T0, { mon: 'Cod' })];
    await plannerStore.goToWeek(WEEK);
    const theirs: Meals = { mon: 'Cod' };
    h.onAsk = async (ask: number) => {
      if (ask > 2) return;
      theirs[ask === 1 ? 'thu' : 'fri'] = 'Pizza';
      relay.events.push(plan(T0 + 100 * ask, theirs));
    };
    put('tue', 'Soup');
    await plannerStore.saveNow();
    expect([why(), h.asks]).toEqual(['changed', 2]);
    expect(held(relay)).toEqual(theirs);
    await plannerStore.retrySave(WEEK);
    expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup', thu: 'Pizza', fri: 'Pizza' });
    expect(get(plannerStore.notices)).toEqual({});
  });
});

describe('the same meal changed on both sides', () => {
  const both = async () => {
    const all = await changedElsewhere(
      { mon: 'Cod', wed: 'Rice' },
      { mon: 'Curry', wed: 'Rice', thu: 'Pizza' }
    );
    put('mon', 'Pie');
    put('tue', 'Soup');
    await plannerStore.saveNow();
    return all[0];
  };

  it('saves nothing until the cook chooses', async () => {
    const relay = await both();
    expect(conflicts()).toEqual([{ day: 'mon', slot: 'dinner' }]);
    const other = get(plannerStore.notices)[WEEK].other!;
    expect(mealsOf(other)).toEqual({ mon: 'Curry', tue: 'Soup', wed: 'Rice', thu: 'Pizza' });
    expect(held(relay)).toEqual({ mon: 'Curry', wed: 'Rice', thu: 'Pizza' });
    expect(shown()).toEqual({ mon: 'Pie', tue: 'Soup', wed: 'Rice' });
    expect([plannerStore.hasUnsavedEdit(WEEK), h.asks]).toEqual([true, 0]);
    await plannerStore.refresh();
    expect(conflicts()).toEqual([{ day: 'mon', slot: 'dinner' }]);
    expect(shown()).toEqual({ mon: 'Pie', tue: 'Soup', wed: 'Rice' });
  });

  for (const [choice, mon] of [
    ['keepMine', 'Pie'],
    ['useOther', 'Curry']
  ] as const) {
    it(`${choice} keeps every other change from both`, async () => {
      const relay = await both();
      await plannerStore[choice](WEEK);
      const all = { mon, tue: 'Soup', wed: 'Rice', thu: 'Pizza' };
      expect([held(relay), shown()]).toEqual([all, all]);
      expect(get(plannerStore.notices)).toEqual({});
      expect(plannerStore.hasUnsavedEdit(WEEK)).toBe(false);
    });

    it(`${choice} looks again first: a still newer meal is kept, or asked about`, async () => {
      const relay = await both();
      const newer = { mon: 'Curry', wed: 'Rice', thu: 'Pizza', sat: 'Dal' };
      relay.events.push(plan(T0 + 200, newer));
      await plannerStore[choice](WEEK);
      expect(held(relay)).toEqual({ ...newer, mon, tue: 'Soup' });
    });
  }

  it('changes made while it waits are kept too', async () => {
    const relay = await both();
    put('fri', 'Dal');
    await plannerStore.keepMine(WEEK);
    expect(held(relay)).toEqual({ mon: 'Pie', tue: 'Soup', wed: 'Rice', thu: 'Pizza', fri: 'Dal' });
  });

  it('using the other version with nothing else changed saves nothing', async () => {
    const [relay] = await changedElsewhere({ mon: 'Cod' }, { mon: 'Curry' });
    put('mon', 'Pie');
    await plannerStore.saveNow();
    await plannerStore.useOther(WEEK);
    expect(shown()).toEqual({ mon: 'Curry' });
    expect([relay.events.length, h.asks]).toEqual([2, 0]);
    expect(plannerStore.hasUnsavedEdit(WEEK)).toBe(false);
  });

  it('still asks when the relay with the other version goes quiet', async () => {
    const [one, two] = await signIn(2);
    one.events = two.events = [plan(T0, { mon: 'Cod' })];
    await plannerStore.goToWeek(WEEK);
    two.events = [plan(T0 + 100, { mon: 'Curry' })];
    put('mon', 'Pie');
    await plannerStore.saveNow();
    two.events = [];
    await plannerStore.saveNow();
    await plannerStore.refresh();
    expect(conflicts()).toEqual([{ day: 'mon', slot: 'dinner' }]);
    expect(held(one)).toEqual({ mon: 'Cod' });
  });

  it('the same change on both sides needs no choice and no save', async () => {
    const [relay] = await changedElsewhere({ mon: 'Cod' }, { mon: 'Pie' });
    put('mon', 'Pie');
    await plannerStore.saveNow();
    expect([relay.events.length, h.asks, plannerStore.hasUnsavedEdit(WEEK)]).toEqual([2, 0, false]);
  });
});

describe('when relays or the signer do not help', () => {
  const open = async (count = 1) => {
    const all = await signIn(count);
    for (const relay of all) relay.events = [plan(T0, { mon: 'Cod' })];
    await plannerStore.goToWeek(WEEK);
    return all;
  };

  it('keeps the edit unsaved while relays are silent, and sends it by itself later', async () => {
    const [relay] = await open();
    relay.silent = true;
    put('tue', 'Soup');
    await withoutWaiting(() => plannerStore.saveNow());
    expect([why(), h.asks, shown()]).toEqual(['unconfirmed', 0, { mon: 'Cod', tue: 'Soup' }]);
    relay.silent = false;
    relay.events.push(plan(T0 + 100, { mon: 'Cod', thu: 'Pizza' }));
    await pass(6000);
    expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup', thu: 'Pizza' });
    expect([why(), plannerStore.hasUnsavedEdit(WEEK)]).toEqual([undefined, false]);
  });

  it('is not saved when every relay refuses, and the signer is asked only once', async () => {
    const [relay] = await open();
    relay.refuses = true;
    put('tue', 'Soup');
    await withoutWaiting(() => plannerStore.saveNow());
    expect([why(), plannerStore.hasUnsavedEdit(WEEK)]).toEqual(['unconfirmed', true]);
    await pass(30000);
    relay.refuses = false;
    await pass(31000);
    expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup' });
    expect([h.asks, why()]).toEqual([1, undefined]);
  });

  it('signs again when the week was edited after a save that no relay took', async () => {
    const [relay] = await open();
    relay.refuses = true;
    put('tue', 'Soup');
    await withoutWaiting(() => plannerStore.saveNow());
    relay.refuses = false;
    put('wed', 'Rice');
    await withoutWaiting(() => plannerStore.saveNow());
    expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup', wed: 'Rice' });
    expect([h.asks, plannerStore.hasUnsavedEdit(WEEK)]).toEqual([2, false]);
  });

  it('is saved when one relay takes it', async () => {
    const [one, two] = await open(2);
    one.refuses = true;
    put('tue', 'Soup');
    await withoutWaiting(() => plannerStore.saveNow());
    expect(held(two)).toEqual({ mon: 'Cod', tue: 'Soup' });
    expect(plannerStore.hasUnsavedEdit(WEEK)).toBe(false);
  });

  it('finds a save that a relay took without saying so', async () => {
    const [relay] = await open();
    relay.quiet = true;
    put('tue', 'Soup');
    await withoutWaiting(() => plannerStore.saveNow());
    expect(why()).toBe('unconfirmed');
    await pass(6000);
    expect([why(), h.asks, relay.events.length]).toEqual([undefined, 1, 2]);
  });

  it('can undo a change that a relay took without saying so', async () => {
    const [relay] = await open();
    relay.quiet = true;
    put('tue', 'Soup');
    await withoutWaiting(() => plannerStore.saveNow());
    relay.quiet = false;
    plannerStore.clearSlot(WEEK, 'tue', 'dinner');
    await withoutWaiting(() => plannerStore.saveNow());
    expect(held(relay)).toEqual({ mon: 'Cod' });
    expect(conflicts()).toBeUndefined();
  });

  it('sends when the browser says the connection is back, but never after a refusal', async () => {
    const page = new EventTarget();
    vi.stubGlobal('window', page);
    vi.stubGlobal('document', new EventTarget());
    plannerStore.init();
    try {
      const [relay] = await open();
      relay.silent = true;
      put('tue', 'Soup');
      await withoutWaiting(() => plannerStore.saveNow());
      relay.silent = false;
      page.dispatchEvent(new Event('online'));
      await pass(4000); // sooner than it would try by itself
      expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup' });

      h.onAsk = async () => Promise.reject(new Error('declined'));
      put('wed', 'Rice');
      await withoutWaiting(() => plannerStore.saveNow());
      expect([why(), h.asks]).toEqual(['refused', 2]);
      page.dispatchEvent(new Event('online'));
      await pass(300_000);
      expect([why(), h.asks]).toEqual(['refused', 2]);
    } finally {
      plannerStore.destroy();
      vi.unstubAllGlobals();
    }
  });

  it('a newer version that cannot be unlocked stops the save', async () => {
    const [relay] = await changedElsewhere({ mon: 'Cod' }, { thu: 'SECRET' });
    h.locked = ['SECRET'];
    put('tue', 'Soup');
    await plannerStore.saveNow();
    expect([why(), h.asks, held(relay)]).toEqual(['locked', 0, { thu: 'SECRET' }]);
    // It still exists if its relay no longer returns it.
    const locked = relay.events.pop()!;
    await plannerStore.retrySave(WEEK);
    expect([why(), h.asks]).toEqual(['locked', 0]);
    relay.events.push(locked);
    h.locked = [];
    await plannerStore.retrySave(WEEK);
    expect(held(relay)).toEqual({ tue: 'Soup', thu: 'SECRET' });
  });

  it('never writes over a week from a newer app, and takes no more edits', async () => {
    const [relay] = await open();
    relay.events.push(event(T0 + 100, { ...payload({ thu: 'Pizza' }), schemaVersion: 2 }));
    put('tue', 'Soup');
    await plannerStore.saveNow();
    expect([why(), h.asks]).toEqual(['newer-app', 0]);
    expect(put('wed', 'Rice')).toBe(false);
    await plannerStore.keepMine(WEEK);
    expect(why()).toBe('newer-app');
    await plannerStore.useOther(WEEK);
    expect([shown(), why(), h.asks]).toEqual([{ thu: 'Pizza' }, undefined, 0]);
    expect(get(plannerStore).weeks[WEEK]).toMatchObject({ readOnly: true });
    expect(relay.events).toHaveLength(2);
  });
});

describe('deleting', () => {
  it('a week deleted somewhere else: only the changes made here come back', async () => {
    const [relay] = await signIn();
    relay.events = [plan(T0, { mon: 'Cod' })];
    await plannerStore.goToWeek(WEEK);
    relay.events = [deletion(T0)];
    put('tue', 'Soup');
    await plannerStore.saveNow();
    expect(held(relay)).toEqual({ tue: 'Soup' });
    // The deletion is old news now.
    put('wed', 'Rice');
    await plannerStore.saveNow();
    expect(held(relay)).toEqual({ tue: 'Soup', wed: 'Rice' });
  });

  it('is dated at the version the cook saw, so it cannot take a newer one with it', async () => {
    const [relay] = await signIn();
    relay.events = [plan(T0, { mon: 'Cod' })];
    await plannerStore.goToWeek(WEEK);
    await plannerStore.deleteWeek(WEEK);
    expect(deletionsOn(relay).map((e) => e.created_at)).toEqual([T0]);
    expect(shown()).toEqual({});
  });

  it('stops when the week changed somewhere else, and shows that version', async () => {
    const [relay] = await changedElsewhere({ mon: 'Cod' }, { mon: 'Cod', thu: 'Pizza' });
    await plannerStore.deleteWeek(WEEK);
    expect(deletionsOn(relay)).toEqual([]);
    expect(shown()).toEqual({ mon: 'Cod', thu: 'Pizza' });
  });

  it('keeps the week when no relay takes the deletion', async () => {
    const [relay] = await signIn();
    relay.events = [plan(T0, { mon: 'Cod' })];
    await plannerStore.goToWeek(WEEK);
    relay.refuses = true;
    await withoutWaiting(() => plannerStore.deleteWeek(WEEK));
    expect(shown()).toEqual({ mon: 'Cod' });
  });

  it('a plan made after deleting here is saved, whatever the deletion says', async () => {
    const [relay] = await signIn();
    relay.events = [plan(T0, { mon: 'Cod' })];
    await plannerStore.goToWeek(WEEK);
    await plannerStore.deleteWeek(WEEK);
    // Deleting it again has nothing to warn about.
    await plannerStore.deleteWeek(WEEK);
    expect(get(plannerStore).error).toBeNull();
    put('tue', 'Soup');
    await plannerStore.saveNow();
    expect(held(relay)).toEqual({ tue: 'Soup' });
    expect(conflicts()).toBeUndefined();
  });
});

describe('two tabs, accounts and weeks', () => {
  it('two tabs taking turns lose nothing', async () => {
    const [relay] = await signIn();
    relay.events = [plan(T0, { mon: 'Cod' })];
    await plannerStore.goToWeek(WEEK);
    vi.resetModules();
    const second = (await import('./plannerStore')).plannerStore;
    const nostr = await import('$lib/nostr');
    (nostr.ndk as any).set(client);
    (nostr.userPublickey as any).set(getPublicKey(alice));
    await second.goToWeek(WEEK);
    const days = ['tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
    for (const [i, day] of days.entries()) {
      const tab = i % 2 ? second : plannerStore;
      tab.setSlot(WEEK, day, 'dinner', { type: 'text', text: day });
      await tab.saveNow();
    }
    expect(held(relay)).toEqual({
      mon: 'Cod',
      ...Object.fromEntries(days.map((day) => [day, day]))
    });
    second.clear();
  });

  it('an edit waiting when the account changes is never sent for the next one', async () => {
    const [relay] = await signIn();
    relay.events = [plan(T0, { mon: 'Cod' }), plan(T0, { mon: 'Rice' }, bob)];
    plannerStore.init();
    await plannerStore.goToWeek(WEEK);
    relay.silent = true;
    put('tue', 'Soup');
    await withoutWaiting(() => plannerStore.saveNow());
    expect(why()).toBe('unconfirmed');
    relay.silent = false;
    client.signer = new NDKPrivateKeySigner(Buffer.from(bob).toString('hex'));
    setPubkey(getPublicKey(bob));
    expect(get(plannerStore.notices)).toEqual({});
    await withoutWaiting(() => plannerStore.goToWeek(WEEK));
    expect(shown()).toEqual({ mon: 'Rice' });
    await pass(300_000);
    expect([relay.events.length, h.asks]).toEqual([2, 0]);
    plannerStore.destroy();
  });

  it('a signer that signs for another account saves nothing, and is not asked again', async () => {
    const [relay] = await signIn();
    await plannerStore.goToWeek(WEEK);
    client.signer = new NDKPrivateKeySigner(Buffer.from(bob).toString('hex'));
    put('tue', 'Soup');
    await plannerStore.saveNow();
    expect([why(), relay.events]).toEqual(['refused', []]);
  });

  it('sends nothing once the account changed, even after it was signed', async () => {
    const [relay] = await signIn();
    plannerStore.init();
    await plannerStore.goToWeek(WEEK);
    put('tue', 'Soup');
    let lists = 0;
    // Asked before each of the two checks, and then for sending.
    h.onRelayList = () => {
      if (++lists === 3) setPubkey(getPublicKey(bob));
    };
    await plannerStore.saveNow();
    expect([lists, h.asks, relay.events]).toEqual([3, 1, []]);
    plannerStore.destroy();
  });

  it("the last account's next try never asks the next account's signer", async () => {
    const [relay] = await signIn();
    plannerStore.init();
    await plannerStore.goToWeek(WEEK);
    relay.silent = true;
    put('tue', 'Soup');
    await withoutWaiting(() => plannerStore.saveNow());
    relay.silent = false;
    client.signer = new NDKPrivateKeySigner(Buffer.from(bob).toString('hex'));
    setPubkey(getPublicKey(bob));
    await withoutWaiting(() => plannerStore.goToWeek(WEEK));
    h.onAsk = async () => Promise.reject(new Error('declined'));
    put('wed', 'Rice');
    await withoutWaiting(() => plannerStore.saveNow());
    expect([why(), h.asks]).toEqual(['refused', 1]);
    await pass(10_000);
    expect(h.asks).toBe(1);
    plannerStore.destroy();
  });

  it('one week waiting does not hold up another', async () => {
    const [relay] = await changedElsewhere({ mon: 'Cod' }, { mon: 'Curry' });
    put('mon', 'Pie');
    put('mon', 'Dal', OTHER_WEEK);
    await plannerStore.saveNow();
    expect(conflicts()).toHaveLength(1);
    expect(held(relay, OTHER_WEEK)).toEqual({ mon: 'Dal' });
    expect(get(plannerStore.notices)[OTHER_WEEK]).toBeUndefined();
  });

  describe('Dinner changes saves the week while it has an edit', () => {
    const start = async () => {
      const [relay] = await signIn();
      relay.events = [plan(T0, { mon: 'Cod' })];
      await plannerStore.goToWeek(WEEK);
      return relay;
    };
    /** Dinner changes has saved `meals`, and puts that on screen here. */
    function dinner(relay: TestRelay, meals: Meals, at: number) {
      const event = plan(at, meals);
      relay.events.push(event);
      plannerStore.adopt(WEEK, JSON.parse(event.content), at);
    }
    const unsavedEdit = () => plannerStore.hasUnsavedEdit(WEEK);

    it('the edit goes on top of it', async () => {
      const relay = await start();
      put('tue', 'Soup');
      dinner(relay, { mon: 'Curry' }, T0 + 100);
      expect(shown()).toEqual({ mon: 'Curry', tue: 'Soup' });
      await plannerStore.saveNow();
      expect(held(relay)).toEqual({ mon: 'Curry', tue: 'Soup' });
    });

    for (const [which, at] of [
      ['newer', later],
      ['older', () => T0 + 100]
    ] as const) {
      /** Sends an edit. The relay has it, but hasn't said so when Dinner changes saves. */
      const whileSending = async (relay: TestRelay, edit: () => void, meals: Meals) => {
        relay.quiet = true;
        edit();
        const saving = plannerStore.saveNow();
        await vi.waitFor(() => expect(relay.events).toHaveLength(2));
        relay.quiet = false;
        dinner(relay, meals, at());
        expect(unsavedEdit()).toBe(true);
        for (const socket of relay.sockets) socket.reply(['OK', relay.events[1].id, true, '']);
        await saving;
      };

      it(`while the edit is being sent, with a date ${which} than the edit’s`, async () => {
        const relay = await start();
        await whileSending(relay, () => put('tue', 'Soup'), { mon: 'Curry' });
        expect(held(relay)).toEqual({ mon: 'Curry', tue: 'Soup' });
        expect([shown(), unsavedEdit()]).toEqual([{ mon: 'Curry', tue: 'Soup' }, false]);
      });

      it(`the same, and both changed one dinner (${which}): the cook chooses`, async () => {
        const relay = await start();
        await whileSending(relay, () => put('mon', 'Soup'), { mon: 'Curry' });
        expect(conflicts()).toHaveLength(1);
        expect([shown(), unsavedEdit()]).toEqual([{ mon: 'Soup' }, true]);
      });

      for (const [choice, choose, kept] of [
        ['their own', () => plannerStore.keepMine(WEEK), { mon: 'Soup' }],
        ['the other', () => plannerStore.useOther(WEEK), { mon: 'Curry' }]
      ] as const) {
        it(`and choosing ${choice} saves that (${which})`, async () => {
          const relay = await start();
          await whileSending(relay, () => put('mon', 'Soup'), { mon: 'Curry' });
          await choose();
          expect(held(relay)).toEqual(kept);
          expect([shown(), unsavedEdit()]).toEqual([kept, false]);
          expect(conflicts()).toBeUndefined();
        });
      }
    }

    it('while relays answer with one from before it: the signer is asked once', async () => {
      const relay = await start();
      relay.events.push(plan(T0 + 10, { mon: 'Cod', wed: 'Rice' }));
      relay.slow = 100;
      put('tue', 'Soup');
      const saving = plannerStore.saveNow();
      await new Promise((r) => setTimeout(r, 50));
      h.asks = 0;
      dinner(relay, { mon: 'Curry', wed: 'Rice' }, later());
      await saving;
      expect(held(relay)).toEqual({ mon: 'Curry', tue: 'Soup', wed: 'Rice' });
      expect(h.asks).toBe(1);
    });

    for (const [what, edit, relayHas] of [
      ['signed again with it', () => put('tue', 'Soup'), { mon: 'Curry', tue: 'Soup' }],
      [
        'the cook chooses first, if both changed one dinner',
        () => put('mon', 'Soup'),
        { mon: 'Curry' }
      ]
    ] as const) {
      it(`while the signer is asked: ${what}, and nothing without it is sent`, async () => {
        const relay = await start();
        let saved = false;
        h.onAsk = async () => {
          if (saved) return;
          saved = true;
          dinner(relay, { mon: 'Curry' }, T0 + 100);
        };
        edit();
        await plannerStore.saveNow();
        h.onAsk = async () => {};
        expect(held(relay)).toEqual(relayHas);
        expect(relay.events).toHaveLength('tue' in relayHas ? 3 : 2);
        expect(conflicts() ?? []).toHaveLength('tue' in relayHas ? 0 : 1);
      });
    }

    it('it is older than what is saved here: what is here stays, and the edit is saved', async () => {
      const relay = await start();
      put('tue', 'Soup');
      await plannerStore.saveNow();
      dinner(relay, { mon: 'Curry' }, T0 + 100);
      expect([shown(), unsavedEdit()]).toEqual([{ mon: 'Cod', tue: 'Soup' }, false]);
      put('wed', 'Rice');
      dinner(relay, { mon: 'Curry' }, T0 + 100);
      expect(shown()).toEqual({ mon: 'Cod', tue: 'Soup', wed: 'Rice' });
      await plannerStore.saveNow();
      expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup', wed: 'Rice' });
    });
  });

  it('is dated after the version it replaces when this clock is behind', async () => {
    const [relay] = await signIn();
    const at = later();
    relay.events = [plan(at, { mon: 'Cod' })];
    await plannerStore.goToWeek(WEEK);
    put('tue', 'Soup');
    await plannerStore.saveNow();
    expect(newest(relay)!.created_at).toBe(at + 1);
    expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup' });
  });
});

/** A load that started before the edit. Its answer comes when the test says so. */
async function slowLoad(relay: TestRelay) {
  const handle = relay.handle.bind(relay);
  let answer: (() => void) | undefined;
  vi.spyOn(relay, 'handle').mockImplementation((socket: any, message: any) => {
    // Not NDK's own requests for the account's settings.
    const isLoad = message[0] === 'REQ' && message[2].kinds?.includes(30078);
    if (isLoad && !answer) answer = () => handle(socket, message);
    else handle(socket, message);
  });
  const loading = plannerStore.refresh();
  await vi.waitFor(() => expect(answer).toBeDefined());
  return async () => {
    answer!();
    await loading;
  };
}

describe('a load finds another device’s version while an edit is being sent (#1212)', () => {
  async function start() {
    const [relay] = await signIn();
    relay.events = [plan(T0, { mon: 'Cod' })];
    await plannerStore.goToWeek(WEEK);
    return relay;
  }
  /** The load's answer comes after the relay has the edit, and before it says so. */
  async function foundWhileSending(edit: () => void, found: StoredEvent) {
    const relay = await start();
    const answerLoad = await slowLoad(relay);
    relay.quiet = true;
    edit();
    const saving = plannerStore.saveNow();
    await vi.waitFor(() => expect(relay.events).toHaveLength(2));
    relay.quiet = false;
    const [sent] = relay.events.splice(1, 1, found);
    await answerLoad();
    relay.events.push(sent);
    for (const socket of relay.sockets) socket.reply(['OK', sent.id, true, '']);
    await saving;
    return relay;
  }
  const unsaved = () => plannerStore.hasUnsavedEdit(WEEK);

  for (const [which, at] of [
    ['newer', later],
    ['older', () => T0 + 10]
  ] as const) {
    const isOlder = which === 'older';
    for (const [what, edit, theirs, all, asks] of [
      [
        'another meal',
        () => put('tue', 'Soup'),
        { mon: 'Cod', thu: 'Pizza' },
        { mon: 'Cod', tue: 'Soup', thu: 'Pizza' },
        2
      ],
      ['a meal taken off', () => put('tue', 'Soup'), {}, { tue: 'Soup' }, 2],
      [
        'the same meal, and another',
        () => put('tue', 'Soup'),
        { mon: 'Cod', tue: 'Soup', thu: 'Pizza' },
        { mon: 'Cod', tue: 'Soup', thu: 'Pizza' },
        isOlder ? 2 : 1
      ],
      [
        'nothing new',
        () => put('tue', 'Soup'),
        { mon: 'Cod' },
        { mon: 'Cod', tue: 'Soup' },
        isOlder ? 1 : 2
      ]
    ] as [string, () => void, Meals, Meals, number][]) {
      it(`${what}, with a date ${which} than the edit’s`, async () => {
        const relay = await foundWhileSending(edit, plan(at(), theirs));
        expect([held(relay), shown(), unsaved()]).toEqual([all, all, false]);
        expect(h.asks).toBe(asks);
        expect(get(plannerStore.notices)[WEEK]).toBeUndefined();
      });
    }

    for (const [choice, choose, kept] of [
      ['their own', () => plannerStore.keepMine(WEEK), { mon: 'Soup', thu: 'Pizza' }],
      ['the other', () => plannerStore.useOther(WEEK), { mon: 'Curry', thu: 'Pizza' }]
    ] as const) {
      it(`both changed one dinner (${which}): the cook chooses ${choice}`, async () => {
        const relay = await foundWhileSending(
          () => put('mon', 'Soup'),
          plan(at(), { mon: 'Curry', thu: 'Pizza' })
        );
        expect(conflicts()).toHaveLength(1);
        expect([shown(), unsaved()]).toEqual([{ mon: 'Soup' }, true]);
        await choose();
        expect([held(relay), shown(), unsaved()]).toEqual([kept, kept, false]);
        expect(conflicts()).toBeUndefined();
      });
    }

    it(`from a newer app (${which}): the edit is not called saved`, async () => {
      const theirs = payload({ mon: 'Cod', thu: 'Pizza' }, WEEK, { schemaVersion: 2 });
      await foundWhileSending(() => put('tue', 'Soup'), event(at(), theirs));
      expect([why(), unsaved()]).toEqual(['newer-app', true]);
    });
  }

  /** The load's answer comes once the edit is saved, with what the relay had before that. */
  async function foundOnceSaved(edit: () => void, found: StoredEvent) {
    const relay = await start();
    const answerLoad = await slowLoad(relay);
    edit();
    await plannerStore.saveNow();
    expect(unsaved()).toBe(false);
    const now = relay.events;
    relay.events = [found];
    await answerLoad();
    relay.events = now;
    return relay;
  }

  for (const [choice, choose, kept] of [
    ['their own', () => plannerStore.keepMine(WEEK), { mon: 'Soup', thu: 'Pizza' }],
    ['the other', () => plannerStore.useOther(WEEK), { mon: 'Curry', thu: 'Pizza' }]
  ] as const) {
    it(`found once the edit is saved, and both changed one dinner: the cook chooses ${choice}`, async () => {
      const relay = await foundOnceSaved(
        () => put('mon', 'Soup'),
        plan(T0 + 10, { mon: 'Curry', thu: 'Pizza' })
      );
      expect(conflicts()).toHaveLength(1);
      expect([held(relay), shown(), unsaved()]).toEqual([{ mon: 'Soup' }, { mon: 'Soup' }, true]);
      await choose();
      expect([held(relay), shown(), unsaved()]).toEqual([kept, kept, false]);
      expect(conflicts()).toBeUndefined();
    });
  }

  it('found once the edit is saved, from a newer app: the week can’t be changed here', async () => {
    const theirs = payload({ mon: 'Cod', thu: 'Pizza' }, WEEK, { schemaVersion: 2 });
    await foundOnceSaved(() => put('tue', 'Soup'), event(T0 + 10, theirs));
    expect(why()).toBe('newer-app');
  });

  it('found once the edit is saved, and it cannot be unlocked: nothing changes', async () => {
    h.locked = ['Secret'];
    const relay = await foundOnceSaved(() => put('tue', 'Soup'), plan(T0 + 10, { mon: 'Secret' }));
    const mine = { mon: 'Cod', tue: 'Soup' };
    expect([why(), unsaved(), held(relay), shown()]).toEqual([undefined, false, mine, mine]);
  });

  it('a newer one that cannot be unlocked: the edit is not called saved', async () => {
    h.locked = ['Secret'];
    await foundWhileSending(() => put('tue', 'Soup'), plan(later(), { mon: 'Secret' }));
    expect([why(), unsaved()]).toEqual(['locked', true]);
  });

  it('an older one that cannot be unlocked: the edit is saved', async () => {
    h.locked = ['Secret'];
    const relay = await foundWhileSending(
      () => put('tue', 'Soup'),
      plan(T0 + 10, { mon: 'Secret' })
    );
    expect([why(), unsaved(), held(relay)]).toEqual([
      undefined,
      false,
      { mon: 'Cod', tue: 'Soup' }
    ]);
  });

  it('the signer declines the second save: the other device’s meal stays here, unsaved', async () => {
    h.onAsk = async (ask: number) => {
      if (ask > 1) throw new Error('denied');
    };
    const relay = await foundWhileSending(
      () => put('tue', 'Soup'),
      plan(T0 + 10, { mon: 'Cod', thu: 'Pizza' })
    );
    const all = { mon: 'Cod', tue: 'Soup', thu: 'Pizza' };
    expect([why(), unsaved(), shown()]).toEqual(['refused', true, all]);
    h.onAsk = async () => {};
    await plannerStore.retry();
    expect([held(relay), shown(), unsaved()]).toEqual([all, all, false]);
  });

  it('the save finds the same one itself: the signer is asked once for it', async () => {
    const relay = await start();
    const answerLoad = await slowLoad(relay);
    h.onAsk = async (ask: number) => {
      if (ask > 1) return;
      relay.events.push(plan(T0 + 10, { mon: 'Cod', thu: 'Pizza' }));
      await answerLoad();
    };
    put('tue', 'Soup');
    await plannerStore.saveNow();
    const all = { mon: 'Cod', tue: 'Soup', thu: 'Pizza' };
    expect([held(relay), shown(), relay.events.length, h.asks]).toEqual([all, all, 3, 2]);
  });

  it('the save finds an even newer one: nothing in that is taken off', async () => {
    const relay = await start();
    const answerLoad = await slowLoad(relay);
    h.onAsk = async (ask: number) => {
      if (ask > 1) return;
      relay.events.push(plan(T0 + 10, { mon: 'Cod', thu: 'Pizza' }));
      await answerLoad();
      relay.events.push(plan(T0 + 20, { mon: 'Cod', thu: 'Pizza', fri: 'Stew' }));
    };
    put('tue', 'Soup');
    await plannerStore.saveNow();
    const all = { mon: 'Cod', tue: 'Soup', thu: 'Pizza', fri: 'Stew' };
    expect([held(relay), shown(), h.asks]).toEqual([all, all, 2]);
  });

  it('two loads answer, the second with an older one: the first is still combined', async () => {
    const relay = await start();
    const answers = [await slowLoad(relay), await slowLoad(relay)];
    relay.quiet = true;
    put('tue', 'Soup');
    const saving = plannerStore.saveNow();
    await vi.waitFor(() => expect(relay.events).toHaveLength(2));
    relay.quiet = false;
    const [sent] = relay.events.splice(1, 1, plan(T0 + 20, { mon: 'Cod', thu: 'Pizza' }));
    await answers[0]();
    relay.events.splice(1, 1, plan(T0 + 10, { mon: 'Cod' }));
    await answers[1]();
    relay.events.push(sent);
    for (const socket of relay.sockets) socket.reply(['OK', sent.id, true, '']);
    await saving;
    expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup', thu: 'Pizza' });
  });

  it('two loads answer, the second with the edit itself: the first is still combined', async () => {
    const relay = await start();
    const answers = [await slowLoad(relay), await slowLoad(relay)];
    relay.quiet = true;
    put('tue', 'Soup');
    const saving = plannerStore.saveNow();
    await vi.waitFor(() => expect(relay.events).toHaveLength(2));
    relay.quiet = false;
    const [sent] = relay.events.splice(1, 1, plan(T0 + 20, { mon: 'Cod', thu: 'Pizza' }));
    await answers[0]();
    relay.events.push(sent);
    await answers[1]();
    for (const socket of relay.sockets) socket.reply(['OK', sent.id, true, '']);
    await saving;
    expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup', thu: 'Pizza' });
    expect(h.asks).toBe(2);
  });

  it('the load only finds the edit itself: the signer is not asked again', async () => {
    const relay = await start();
    const answerLoad = await slowLoad(relay);
    relay.quiet = true;
    put('tue', 'Soup');
    const saving = plannerStore.saveNow();
    await vi.waitFor(() => expect(relay.events).toHaveLength(2));
    await answerLoad();
    for (const socket of relay.sockets) socket.reply(['OK', relay.events[1].id, true, '']);
    await saving;
    expect([unsaved(), relay.events.length, h.asks]).toEqual([false, 2, 1]);
  });
});

describe('changes kept in this browser (#1171)', () => {
  const storage = fakeKeptStorage();
  const signedInAs = { pubkey: '' };
  const copies = () => storage.rows('copies').length;
  const A = getPublicKey(alice);
  const B = getPublicKey(bob);

  beforeEach(() => {
    vi.stubGlobal('indexedDB', storage.indexedDB);
    vi.stubGlobal('navigator', { locks: storage.locks });
    vi.stubGlobal('localStorage', { getItem: () => signedInAs.pubkey });
    storage.empty();
    h.keptTabs.length = 0;
    Object.assign(storage.state, { full: false, blocked: false });
    signedInAs.pubkey = A;
    h.restored = Promise.resolve();
    h.passkeyLocked = false;
    h.onAuth.clear();
  });
  /** Tabs a test opened. One left open would take, and send, what the next tests keep. */
  const opened: (typeof plannerStore)[] = [];
  afterEach(async () => {
    plannerStore.clear();
    for (const store of opened.splice(0)) {
      store.destroy();
      store.clear();
    }
    await written();
    vi.unstubAllGlobals();
  });

  /** Copies are written after the change that makes them, one at a time. */
  const written = () =>
    Promise.all(h.keptTabs.map((tab: { written(): Promise<void> }) => tab.written()));
  const kept = (count?: number) =>
    vi.waitFor(async () => {
      await written();
      if (count === undefined) expect(copies()).toBeGreaterThan(0);
      else expect(copies()).toBe(count);
    });
  const gone = () => kept(0);
  /** The page closes, with everything in memory lost, and My Kitchen is opened again. */
  async function comeBack(week = WEEK) {
    await kept();
    plannerStore.clear();
    storage.stopSaving();
    await plannerStore.goToWeek(week);
  }
  const settled = () =>
    vi.waitFor(() => {
      const { saving } = get(plannerStore.saveStatus);
      expect([saving, get(plannerStore).saving]).toEqual([[], false]);
    });
  const start = async (meals: Meals = { mon: 'Cod' }) => {
    const [relay] = await signIn();
    relay.events = [plan(T0, meals)];
    await plannerStore.goToWeek(WEEK);
    return relay;
  };

  it('closed before it was sent: back, saving, and sent once', async () => {
    const relay = await start();
    put('tue', 'Soup');
    await kept();
    plannerStore.clear();
    h.restored = new Promise((r) => setTimeout(r, 50));
    await plannerStore.goToWeek(WEEK);
    expect(shown()).toEqual({ mon: 'Cod', tue: 'Soup' });
    expect(get(plannerStore.saveStatus).saving).toEqual([WEEK]);
    expect(relay.events).toHaveLength(1);
    await settled();
    expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup' });
    expect([relay.events.length, h.asks]).toEqual([2, 1]);
    await gone();
    plannerStore.clear();
    await plannerStore.goToWeek(WEEK);
    await settled();
    expect(relay.events).toHaveLength(2);
  });

  it('closed before the changes of a version that a load found are saved: those are kept too', async () => {
    h.onAsk = async (ask: number) => {
      // The second save never gets past the signer.
      if (ask > 1) await new Promise(() => {});
    };
    const relay = await start();
    const answerLoad = await slowLoad(relay);
    relay.quiet = true;
    put('tue', 'Soup');
    void plannerStore.saveNow();
    await vi.waitFor(() => expect(relay.events).toHaveLength(2));
    relay.quiet = false;
    const [sent] = relay.events.splice(1, 1, plan(T0 + 10, { mon: 'Cod', thu: 'Pizza' }));
    await answerLoad();
    relay.events.push(sent);
    for (const socket of relay.sockets) socket.reply(['OK', sent.id, true, '']);
    await vi.waitFor(() => expect(h.asks).toBe(2));
    h.onAsk = async () => {};
    await comeBack();
    await settled();
    expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup', thu: 'Pizza' });
  });

  it('keeps nothing that a relay has, and keeps what none has', async () => {
    const relay = await start();
    expect(copies()).toBe(0);
    relay.refuses = true;
    put('tue', 'Soup');
    await plannerStore.saveNow();
    await kept();
    relay.refuses = false;
    await plannerStore.retrySave(WEEK);
    expect(why()).toBeUndefined();
    await gone();
  });

  it('a week that is not on screen is sent too', async () => {
    const relay = await start();
    put('mon', 'Dal', OTHER_WEEK);
    await kept();
    plannerStore.clear();
    await plannerStore.putBackKept();
    await settled();
    expect(held(relay, OTHER_WEEK)).toEqual({ mon: 'Dal' });
    await gone();
  });

  it('newer changes to other meals: both are kept', async () => {
    const relay = await start();
    put('tue', 'Soup');
    await kept();
    relay.events.push(plan(T0 + 10, { mon: 'Curry', wed: 'Rice' }));
    await comeBack();
    await settled();
    expect(held(relay)).toEqual({ mon: 'Curry', tue: 'Soup', wed: 'Rice' });
  });

  it('the same meal changed on both sides: the cook chooses, on any later visit', async () => {
    const relay = await start();
    put('mon', 'Soup');
    await kept();
    relay.events.push(plan(T0 + 10, { mon: 'Curry' }));
    for (let visit = 0; visit < 2; visit++) {
      await comeBack();
      await settled();
      expect(conflicts()).toHaveLength(1);
      expect([relay.events.length, h.asks, copies()]).toEqual([2, 0, 1]);
    }
    await plannerStore.keepMine(WEEK);
    expect(held(relay)).toEqual({ mon: 'Soup' });
    await gone();
  });

  it('deleted somewhere else: only the changes made here come back', async () => {
    const relay = await start({ mon: 'Cod', wed: 'Rice' });
    put('tue', 'Soup');
    await kept();
    relay.events.push(
      finalizeEvent(
        {
          kind: 5,
          created_at: T0 + 10,
          tags: [['a', `30078:${A}:mealplan-${WEEK}`]],
          content: ''
        },
        alice
      )
    );
    await comeBack();
    await settled();
    expect(held(relay)).toEqual({ tue: 'Soup' });
  });

  it('a newer app changed it: nothing is written over it, and the changes stay kept', async () => {
    const relay = await start();
    put('tue', 'Soup');
    await kept();
    relay.events.push(event(T0 + 10, payload({ mon: 'Curry' }, WEEK, { schemaVersion: 2 })));
    await comeBack();
    await settled();
    expect(why()).toBe('newer-app');
    expect([relay.events.length, copies()]).toEqual([2, 1]);
    await plannerStore.useOther(WEEK);
    await gone();
  });

  it('it had already reached a relay: nothing is sent, and the copy goes', async () => {
    const relay = await start();
    relay.quiet = true;
    put('tue', 'Soup');
    void plannerStore.saveNow();
    await vi.waitFor(() => expect(relay.events).toHaveLength(2));
    relay.quiet = false;
    await comeBack();
    await settled();
    await gone();
    expect([relay.events.length, h.asks]).toEqual([2, 1]);
    expect(shown()).toEqual({ mon: 'Cod', tue: 'Soup' });
  });

  it('already signed, and nothing newer: that signature is used', async () => {
    const relay = await start();
    relay.refuses = true;
    put('tue', 'Soup');
    await plannerStore.saveNow();
    expect(h.asks).toBe(1);
    relay.refuses = false;
    await comeBack();
    await settled();
    expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup' });
    expect(h.asks).toBe(1);
    await gone();
  });

  it('changed again after a save no relay confirmed: the last change wins, with no question', async () => {
    const relay = await start();
    relay.quiet = true;
    put('mon', 'Soup');
    void plannerStore.saveNow();
    await vi.waitFor(() => expect(relay.events).toHaveLength(2));
    put('mon', 'Curry');
    await plannerStore.putBackKept();
    relay.quiet = false;
    await new Promise((r) => setTimeout(r, 20));
    await comeBack();
    await settled();
    expect(why()).toBeUndefined();
    expect(held(relay)).toEqual({ mon: 'Curry' });
  });

  it('waits for the signer to be back, and asks it once, only for the save', async () => {
    const relay = await start();
    put('tue', 'Soup');
    await kept();
    plannerStore.clear();
    let restored = () => {};
    h.restored = new Promise<void>((resolve) => (restored = resolve));
    h.unlocks = 0;
    const opened = plannerStore.goToWeek(WEEK);
    await new Promise((r) => setTimeout(r, 50));
    expect([shown(), h.asks, relay.events.length]).toEqual([undefined, 0, 1]);
    restored();
    await opened;
    expect(shown()).toEqual({ mon: 'Cod', tue: 'Soup' });
    await settled();
    expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup' });
    // The week wasn't loaded as well, and nothing newer had to be unlocked.
    expect([h.asks, h.unlocks]).toEqual([1, 0]);
  });

  describe('a locked passkey session', () => {
    /** An unsent change is left, and the next visit starts locked. */
    async function comeBackLocked() {
      const relay = await start();
      put('tue', 'Soup');
      await kept();
      plannerStore.clear();
      h.passkeyLocked = true;
      h.locked = ['Cod'];
      h.unlocks = 0;
      return relay;
    }
    const unlock = () => {
      h.passkeyLocked = false;
      h.locked = [];
      [...h.onAuth].forEach((listener) => listener());
    };

    it('shows and sends nothing until it is unlocked, then sends it by itself, once', async () => {
      const relay = await comeBackLocked();
      const opened = vi.spyOn(crypto.subtle, 'decrypt');
      await plannerStore.goToWeek(WEEK);
      await new Promise((r) => setTimeout(r, 30));
      expect(shown()).toBe('decrypt-failed');
      expect(opened).not.toHaveBeenCalled();
      expect([relay.events.length, h.asks, copies()]).toEqual([1, 0, 1]);

      unlock();
      await vi.waitFor(() => expect(shown()).toEqual({ mon: 'Cod', tue: 'Soup' }));
      await settled();
      expect(why()).toBeUndefined();
      expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup' });
      expect([h.asks, h.onAuth.size]).toEqual([1, 0]);
      await gone();
    });

    it('saving everything from there shows nothing either, and says some is unsaved', async () => {
      const relay = await comeBackLocked();
      await plannerStore.saveEverything();
      expect([shown(), relay.events.length, h.asks, copies()]).toEqual([undefined, 1, 0, 1]);
      expect((await plannerStore.unsent()).unsaved).toBe(true);
    });

    it('left for another account: unlocking later puts nothing back', async () => {
      await comeBackLocked();
      await plannerStore.goToWeek(WEEK);
      plannerStore.clear();
      expect(h.onAuth.size).toBe(0);
    });
  });

  it('nothing kept: the planner loads without waiting for the session', async () => {
    const [relay] = await signIn();
    relay.events = [plan(T0, { mon: 'Cod' })];
    h.restored = new Promise(() => {});
    await plannerStore.goToWeek(WEEK);
    expect(shown()).toEqual({ mon: 'Cod' });
  });

  it('a declined signer is not asked again until Retry', async () => {
    const relay = await start();
    put('tue', 'Soup');
    h.onAsk = async () => Promise.reject(new Error('declined'));
    await comeBack();
    await settled();
    expect([why(), h.asks, copies()]).toEqual(['refused', 1, 1]);
    h.onAsk = async () => {};
    await plannerStore.goToWeek(OTHER_WEEK);
    await plannerStore.putBackKept();
    expect(h.asks).toBe(1);
    await plannerStore.retrySave(WEEK);
    expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup' });
  });

  it('another account never sees, sends or is asked about them, and they wait for the first', async () => {
    const relay = await start();
    plannerStore.init();
    put('tue', 'Soup');
    await kept();
    client.signer = new NDKPrivateKeySigner(Buffer.from(bob).toString('hex'));
    signedInAs.pubkey = B;
    setPubkey(B);
    await plannerStore.goToWeek(WEEK);
    expect(shown()).toEqual({});
    expect(await plannerStore.unsent()).toEqual({ unsaved: false, unopened: 0 });
    await plannerStore.saveEverything();
    expect([relay.events.length, h.asks, copies()]).toEqual([1, 0, 1]);
    // Signing the second account out leaves the first one's.
    signedInAs.pubkey = '';
    await deleteKept(B);
    expect(copies()).toBe(1);
    client.signer = new NDKPrivateKeySigner(Buffer.from(alice).toString('hex'));
    signedInAs.pubkey = A;
    setPubkey(A);
    await plannerStore.goToWeek(WEEK);
    await settled();
    expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup' });
    await gone();
    plannerStore.destroy();
  });

  /** Another tab, with its own copy of every module. */
  async function secondTab() {
    vi.resetModules();
    const second = (await import('./plannerStore')).plannerStore;
    const nostr = await import('$lib/nostr');
    (nostr.ndk as any).set(client);
    (nostr.userPublickey as any).set(A);
    opened.push(second);
    return second;
  }

  it('two tabs changed the same week, and both closed: both changes are sent', async () => {
    const relay = await start();
    const second = await secondTab();
    await second.goToWeek(WEEK);
    put('tue', 'Soup');
    second.setSlot(WEEK, 'wed', 'dinner', { type: 'text', text: 'Rice' });
    await kept(2);
    second.clear();
    await comeBack();
    await vi.waitFor(() => expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup', wed: 'Rice' }));
    await gone();
  });

  it('a tab that is still open keeps its own, and they come here when it closes', async () => {
    const relay = await start();
    const second = await secondTab();
    await second.goToWeek(WEEK);
    relay.refuses = true;
    second.setSlot(WEEK, 'wed', 'dinner', { type: 'text', text: 'Rice' });
    await second.saveNow();
    await kept();
    plannerStore.clear();
    await plannerStore.goToWeek(WEEK);
    expect(shown()).toEqual({ mon: 'Cod' });
    relay.refuses = false;
    // This tab has saved something newer by then: the other's change goes on top.
    put('tue', 'Soup');
    await plannerStore.saveNow();
    h.restored = new Promise((r) => setTimeout(r, 50));
    second.clear();
    await vi.waitFor(() => expect((shown() as Meals).wed).toBe('Rice'), { interval: 1 });
    // Together at once, not only when the week is read again.
    expect(shown()).toEqual({ mon: 'Cod', tue: 'Soup', wed: 'Rice' });
    expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup' });
    await vi.waitFor(() => expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup', wed: 'Rice' }));
    await gone();
  });

  it('storage that is full or blocked changes nothing else', async () => {
    for (const problem of ['full', 'blocked'] as const) {
      storage.state[problem] = true;
      const relay = await start();
      put('tue', 'Soup');
      await plannerStore.saveNow();
      expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup' });
      // What can't be read may hold changes, so signing out asks about it.
      const unopened = problem === 'blocked' ? 1 : 0;
      expect(await plannerStore.unsent()).toEqual({ unsaved: false, unopened });
      storage.state[problem] = false;
      plannerStore.clear();
    }
  });

  describe('signing out', () => {
    it('knows about changes from an earlier visit without opening them, or asking anyone', async () => {
      await start();
      put('tue', 'Soup');
      await kept();
      plannerStore.clear();
      expect(await plannerStore.unsent()).toEqual({ unsaved: true, unopened: 0 });
      expect([shown(), h.asks]).toEqual([undefined, 0]);
    });

    it('saves them all, other tabs’ too', async () => {
      const relay = await start();
      const second = await secondTab();
      await second.goToWeek(WEEK);
      second.setSlot(WEEK, 'wed', 'dinner', { type: 'text', text: 'Rice' });
      put('tue', 'Soup');
      await kept(2);
      expect(await plannerStore.unsent()).toEqual({ unsaved: true, unopened: 0 });
      await plannerStore.saveEverything();
      expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup', wed: 'Rice' });
      await vi.waitFor(async () =>
        expect(await plannerStore.unsent()).toEqual({ unsaved: false, unopened: 0 })
      );
      second.clear();
    });

    it('resolves with the change still unsaved when relays refuse, or the cook has to choose', async () => {
      const relay = await start();
      relay.refuses = true;
      put('mon', 'Soup');
      await plannerStore.saveEverything();
      expect((await plannerStore.unsent()).unsaved).toBe(true);
      relay.refuses = false;
      relay.events.push(plan(later(), { mon: 'Curry' }));
      await plannerStore.saveEverything();
      expect(conflicts()).toHaveLength(1);
      expect((await plannerStore.unsent()).unsaved).toBe(true);
      expect(relay.events).toHaveLength(2);
    });

    /** A change in another open tab that relays refuse, also when tried from this one. */
    async function borrowedInVain() {
      const relay = await start();
      const second = await secondTab();
      await second.goToWeek(WEEK);
      relay.refuses = true;
      second.setSlot(WEEK, 'wed', 'dinner', { type: 'text', text: 'Rice' });
      await second.saveNow();
      await kept();
      plannerStore.clear();
      let during = 0;
      await plannerStore.goToWeek(WEEK);
      relay.slow = 40;
      const looking = setInterval(() => (during = Math.max(during, copies())), 1);
      await plannerStore.saveEverything();
      clearInterval(looking);
      relay.slow = 0;
      expect((await plannerStore.unsent()).unsaved).toBe(true);
      // Never a copy of this tab's as well: it would bring the change back later.
      expect([during, copies()]).toEqual([1, 1]);
      relay.refuses = false;
      return { relay, second };
    }

    it('another open tab’s change that could not be saved is left to that tab', async () => {
      const { relay, second } = await borrowedInVain();
      expect([shown(), why()]).toEqual([{ mon: 'Cod' }, undefined]);
      await second.retrySave(WEEK);
      second.clearSlot(WEEK, 'wed', 'dinner');
      await second.saveNow();
      await plannerStore.retrySave(WEEK);
      put('tue', 'Soup');
      await plannerStore.saveNow();
      expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup' });
      second.clear();
    });

    it('that tab saved it meanwhile: an edit here does not take it off again', async () => {
      const { relay, second } = await borrowedInVain();
      await second.retrySave(WEEK);
      put('tue', 'Soup');
      await plannerStore.saveNow();
      expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup', wed: 'Rice' });
      second.clear();
    });

    it('an edit made here while another tab’s change is being saved stays', async () => {
      const relay = await start();
      const second = await secondTab();
      await second.goToWeek(WEEK);
      second.setSlot(WEEK, 'wed', 'dinner', { type: 'text', text: 'Rice' });
      await kept();
      relay.refuses = true;
      h.onAsk = async (ask: number) => {
        if (ask === 1) put('tue', 'Soup');
      };
      await plannerStore.saveEverything();
      expect(shown()).toEqual({ mon: 'Cod', tue: 'Soup' });
      // Both are kept: the edit by this tab, the other by its own.
      await kept(2);
      relay.refuses = false;
      await plannerStore.retrySave(WEEK);
      expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup' });
      await kept(1);
      second.clear();
    });

    it('both tabs have a change and neither can be saved: each keeps its own', async () => {
      const relay = await start();
      const second = await secondTab();
      await second.goToWeek(WEEK);
      relay.refuses = true;
      second.setSlot(WEEK, 'wed', 'dinner', { type: 'text', text: 'Rice' });
      put('tue', 'Soup');
      await kept(2);
      await plannerStore.saveEverything();
      relay.refuses = false;
      await plannerStore.retrySave(WEEK);
      await settled();
      expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup' });
      await kept(1);
      second.clear();
    });

    it('deleting: a tab opened since never gets the change, however long deleting takes', async () => {
      const relay = await start();
      relay.refuses = true;
      put('tue', 'Soup');
      await plannerStore.saveNow();
      await kept();
      relay.refuses = false;
      const second = await secondTab();
      await second.goToWeek(WEEK);
      const asked = h.asks;
      plannerStore.clear(true);
      await new Promise((r) => setTimeout(r, 50));
      signedInAs.pubkey = '';
      setPubkey('');
      await deleteKept(A);
      await new Promise((r) => setTimeout(r, 50));
      expect([relay.events.length, h.asks]).toEqual([1, asked]);
      expect([copies(), storage.rows('keys').length]).toEqual([0, 0]);
      second.clear();
    });

    describe('the cook deleted them in another tab: this one’s own change is not sent', () => {
      const keptWeek = {} as KeptWeek;
      const remove = async () => {
        signedInAs.pubkey = '';
        await deleteKept(A);
      };
      /** And the planner shows what relays have, rather than nothing. */
      const nothingSent = async (relay: TestRelay, asks: number) => {
        await vi.waitFor(() => expect(shown()).toEqual({ mon: 'Cod' }));
        expect(get(plannerStore).currentWeekId).toBe(WEEK);
        expect([relay.events.length, h.asks, copies()]).toEqual([1, asks, 0]);
      };

      it('before the save: the signer is not asked', async () => {
        const relay = await start();
        put('tue', 'Soup');
        await kept();
        await remove();
        await plannerStore.saveNow();
        await nothingSent(relay, 0);
      });

      it('while the signer is asked', async () => {
        const relay = await start();
        h.onAsk = remove;
        put('tue', 'Soup');
        await kept();
        await plannerStore.saveNow();
        await nothingSent(relay, 1);
      });

      it('while relays are checked once more, after signing', async () => {
        const relay = await start();
        h.onAsk = async () => void (relay.slow = 200);
        put('tue', 'Soup');
        const saving = plannerStore.saveNow();
        await vi.waitFor(() => expect(h.asks).toBe(1));
        await kept();
        await new Promise((r) => setTimeout(r, 50));
        await remove();
        await saving;
        await nothingSent(relay, 1);
      });

      it('after a save that failed', async () => {
        const relay = await start();
        relay.refuses = true;
        put('tue', 'Soup');
        await plannerStore.saveNow();
        await kept();
        await remove();
        relay.refuses = false;
        await plannerStore.retrySave(WEEK);
        await nothingSent(relay, 1);
      });

      for (const newKey of [false, true]) {
        it(`and signed back in, ${newKey ? 'with a new key' : 'with no new key yet'}`, async () => {
          const relay = await start();
          relay.refuses = true;
          put('tue', 'Soup');
          await plannerStore.saveNow();
          await kept();
          await remove();
          signedInAs.pubkey = A;
          if (newKey) {
            const other = createKeptTab(A, 'planner', parseKeptWeek);
            other.keep(OTHER_WEEK, () => keptWeek);
            await other.written();
            expect(storage.rows('keys')).toHaveLength(1);
            other.keep(OTHER_WEEK, null);
            await other.end();
          }
          relay.refuses = false;
          await plannerStore.retrySave(WEEK);
          await nothingSent(relay, 1);
          // What's changed from here on is saved as usual.
          put('wed', 'Rice');
          await plannerStore.saveNow();
          expect(held(relay)).toEqual({ mon: 'Cod', wed: 'Rice' });
          await gone();
        });
      }

      describe('and then changed something else here, before this tab noticed', () => {
        /** Another tab, once signed back in, keeps something: that makes a new key. */
        const makeKey = async () => {
          const other = createKeptTab(A, 'planner', parseKeptWeek);
          other.keep(OTHER_WEEK, () => keptWeek);
          await other.written();
          other.keep(OTHER_WEEK, null);
          await other.end();
        };
        /** Soup couldn't be saved here, and was deleted from another tab. */
        const deletedSoup = async (now: 'out' | 'in' | 'in with a new key', has?: Meals) => {
          const relay = await start(has);
          relay.refuses = true;
          put('tue', 'Soup');
          await plannerStore.saveNow();
          await kept();
          await remove();
          if (now !== 'out') signedInAs.pubkey = A;
          if (now === 'in with a new key') await makeKey();
          return relay;
        };
        const everSent = (relay: TestRelay, text: string) =>
          relay.events.some((e) => e.content.includes(text));

        for (const now of ['out', 'in', 'in with a new key'] as const) {
          it(`signed ${now}: only the new change is shown, kept and sent`, async () => {
            const relay = await deletedSoup(now);
            put('wed', 'Rice');
            await vi.waitFor(() => expect(shown()).toEqual({ mon: 'Cod', wed: 'Rice' }));
            // Signed out, nothing may be kept in this browser.
            if (now === 'out') expect(copies()).toBe(0);
            else await kept();
            relay.refuses = false;
            await plannerStore.saveNow();
            expect(held(relay)).toEqual({ mon: 'Cod', wed: 'Rice' });
            expect(everSent(relay, 'Soup')).toBe(false);
            await gone();
          });
        }

        it('and closed the page at once: only the new change comes back', async () => {
          const relay = await deletedSoup('in with a new key');
          put('wed', 'Rice');
          await kept();
          relay.refuses = false;
          await comeBack();
          await settled();
          expect(held(relay)).toEqual({ mon: 'Cod', wed: 'Rice' });
          expect(everSent(relay, 'Soup')).toBe(false);
        });

        it('several changes, one to the same meal: all of them count as new', async () => {
          const relay = await deletedSoup('in with a new key', { mon: 'Cod', tue: 'Pie' });
          put('wed', 'Rice');
          put('tue', 'Stew');
          plannerStore.setDayNotes(WEEK, 'mon', 'early');
          relay.refuses = false;
          await plannerStore.saveNow();
          expect(held(relay)).toEqual({
            mon: 'Cod',
            tue: 'Stew',
            wed: 'Rice',
            'mon.notes': 'early'
          });
        });

        it('took the deleted meal off: nothing is sent', async () => {
          const relay = await deletedSoup('in with a new key');
          relay.refuses = false;
          plannerStore.clearSlot(WEEK, 'tue', 'dinner');
          // Noticed at the latest by the save, 2 seconds after the edit.
          await vi.waitFor(() => expect(plannerStore.hasUnsavedEdit(WEEK)).toBe(false), 4000);
          await settled();
          await vi.waitFor(() => expect(shown()).toEqual({ mon: 'Cod' }));
          expect(relay.events).toHaveLength(1);
        });

        it('in one week: another week’s deleted change is not sent either', async () => {
          const relay = await start();
          await plannerStore.goToWeek(OTHER_WEEK);
          relay.refuses = true;
          put('tue', 'Soup');
          put('fri', 'Tofu', OTHER_WEEK);
          await plannerStore.saveNow();
          await kept();
          await remove();
          signedInAs.pubkey = A;
          relay.refuses = false;
          put('wed', 'Rice');
          await plannerStore.saveNow();
          await settled();
          expect(held(relay)).toEqual({ mon: 'Cod', wed: 'Rice' });
          expect(held(relay, OTHER_WEEK)).toBeUndefined();
          expect(shown(OTHER_WEEK)).toEqual({});
        });

        it('while the signer was asked for the deleted one', async () => {
          const relay = await start();
          h.onAsk = async (ask: number) => {
            if (ask > 1) return;
            await remove();
            signedInAs.pubkey = A;
            put('wed', 'Rice');
          };
          put('tue', 'Soup');
          await kept();
          await plannerStore.saveNow();
          await vi.waitFor(() => expect(shown()).toEqual({ mon: 'Cod', wed: 'Rice' }));
          await plannerStore.saveNow();
          expect(held(relay)).toEqual({ mon: 'Cod', wed: 'Rice' });
          expect(everSent(relay, 'Soup')).toBe(false);
        });

        it('nothing was unsaved here when they signed out: the change is sent', async () => {
          const relay = await start();
          put('tue', 'Soup');
          await plannerStore.saveNow();
          await gone();
          await remove();
          signedInAs.pubkey = A;
          put('wed', 'Rice');
          await kept();
          await plannerStore.saveNow();
          expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup', wed: 'Rice' });
          await gone();
        });

        it('took off a meal relays have, and another device saved: both changes are kept', async () => {
          const relay = await deletedSoup('in with a new key', { mon: 'Cod', fri: 'Tofu' });
          relay.refuses = false;
          relay.events.push(plan(T0 + 100, { mon: 'Cod', fri: 'Tofu', thu: 'Pizza' }));
          plannerStore.clearSlot(WEEK, 'mon', 'dinner');
          await plannerStore.saveNow();
          expect(held(relay)).toEqual({ fri: 'Tofu', thu: 'Pizza' });
        });

        it('put back something this tab had saved before: that is a change too', async () => {
          const relay = await start();
          put('tue', 'Soup');
          await plannerStore.saveNow();
          await gone();
          relay.events.push(plan(later(), { mon: 'Cod', tue: 'Stew' }));
          await plannerStore.refresh();
          expect(shown()).toEqual({ mon: 'Cod', tue: 'Stew' });
          await remove();
          signedInAs.pubkey = A;
          put('tue', 'Soup');
          await kept();
          await plannerStore.saveNow();
          expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup' });
        });

        it('in another tab: signing out here saves that at the first try', async () => {
          const relay = await start();
          put('tue', 'Soup');
          await plannerStore.saveNow();
          await gone();
          await remove();
          signedInAs.pubkey = A;
          const second = await secondTab();
          await second.goToWeek(WEEK);
          relay.refuses = true;
          second.setSlot(WEEK, 'wed', 'dinner', { type: 'text', text: 'Rice' });
          await second.saveNow();
          await kept();
          relay.refuses = false;
          await plannerStore.saveEverything();
          expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup', wed: 'Rice' });
          expect(await plannerStore.unsent()).toEqual({ unsaved: false, unopened: 0 });
          second.clear();
        });

        for (const own of [false, true]) {
          it(`while saving another tab’s change to sign out${own ? ', with one of its own' : ''}`, async () => {
            const relay = await start();
            const second = await secondTab();
            await second.goToWeek(WEEK);
            second.setSlot(WEEK, 'wed', 'dinner', { type: 'text', text: 'Rice' });
            if (own) put('tue', 'Soup');
            await kept(own ? 2 : 1);
            let deleted = false;
            h.onAsk = async () => {
              if (deleted || shown() === undefined) return;
              if (!(shown() as Meals).wed) return;
              deleted = true;
              await remove();
              signedInAs.pubkey = A;
              put('thu', 'Pizza');
            };
            await plannerStore.saveEverything();
            await plannerStore.saveNow();
            await settled();
            expect(deleted).toBe(true);
            expect(shown()).toMatchObject({ mon: 'Cod', thu: 'Pizza' });
            expect(everSent(relay, 'Rice')).toBe(false);
            expect(held(relay)).toMatchObject({ mon: 'Cod', thu: 'Pizza' });
            second.clear();
          });
        }

        it('the deleted one had reached a relay after all: that stays, with the new one', async () => {
          const relay = await start();
          relay.quiet = true;
          put('tue', 'Soup');
          const saving = plannerStore.saveNow();
          await vi.waitFor(() => expect(relay.events).toHaveLength(2));
          await remove();
          signedInAs.pubkey = A;
          relay.quiet = false;
          put('wed', 'Rice');
          await saving;
          await plannerStore.saveNow();
          expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup', wed: 'Rice' });
        });
      });

      for (const back of ['the tab is shown again', 'its window gets the focus'] as const) {
        it(`${back}: the deleted change goes before anything can be edited`, async () => {
          const page = new EventTarget();
          const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
          vi.stubGlobal('window', page);
          vi.stubGlobal('document', doc);
          plannerStore.init();
          const relay = await start();
          relay.refuses = true;
          put('tue', 'Soup');
          await plannerStore.saveNow();
          await kept();
          await remove();
          signedInAs.pubkey = A;
          relay.refuses = false;
          if (back === 'the tab is shown again') doc.dispatchEvent(new Event('visibilitychange'));
          else page.dispatchEvent(new Event('focus'));
          await nothingSent(relay, 1);
          expect(get(plannerStore.saveStatus).saving).toEqual([]);
          expect(why()).toBeUndefined();
        });
      }

      it('then shows what relays have now, but nothing older than it had', async () => {
        const relay = await start({ mon: 'Cod' });
        const page = new EventTarget();
        vi.stubGlobal('window', page);
        vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
        plannerStore.init();
        const deleteSoup = async (change: () => void) => {
          relay.refuses = true;
          put('tue', 'Soup');
          await plannerStore.saveNow();
          await kept();
          await remove();
          signedInAs.pubkey = A;
          change();
          page.dispatchEvent(new Event('focus'));
        };
        await deleteSoup(() => relay.events.push(plan(T0 + 100, { mon: 'Cod', thu: 'Pizza' })));
        await vi.waitFor(() => expect(shown()).toEqual({ mon: 'Cod', thu: 'Pizza' }));
        await deleteSoup(() => relay.events.pop());
        await vi.waitFor(() => expect((shown() as Meals).tue).toBeUndefined());
        await vi.waitFor(() => expect(get(plannerStore).loading).toBe(false));
        await new Promise((r) => setTimeout(r, 100));
        expect(shown()).toEqual({ mon: 'Cod', thu: 'Pizza' });
      });
    });

    it('storage that cannot be read: this tab’s own changes are still saved', async () => {
      const relay = await start();
      put('tue', 'Soup');
      storage.state.blocked = true;
      expect(await plannerStore.unsent()).toEqual({ unsaved: true, unopened: 1 });
      await plannerStore.saveEverything();
      expect(held(relay)).toEqual({ mon: 'Cod', tue: 'Soup' });
      storage.state.blocked = false;
    });

    it('a copy that cannot be opened is counted, and the others are still saved', async () => {
      const relay = await start();
      put('tue', 'Soup');
      put('mon', 'Dal', OTHER_WEEK);
      await kept(2);
      plannerStore.clear();
      const [damaged] = storage.rows('copies');
      storage.put('copies', { ...damaged, data: damaged.data.slice(1) });
      expect(await plannerStore.unsent()).toEqual({ unsaved: true, unopened: 1 });
      await plannerStore.saveEverything();
      expect(relay.events).toHaveLength(2);
      expect(await plannerStore.unsent()).toEqual({ unsaved: false, unopened: 1 });
    });

    it('deleting while the signer is asked: it is asked for nothing more, and nothing comes back', async () => {
      const relay = await start();
      const sign = vi.spyOn(client.signer!, 'sign');
      let approve = () => {};
      h.onAsk = () => new Promise<void>((resolve) => (approve = resolve));
      put('tue', 'Soup');
      void plannerStore.saveNow();
      await vi.waitFor(() => expect(h.asks).toBe(1));
      await kept();
      plannerStore.clear();
      signedInAs.pubkey = '';
      setPubkey('');
      await deleteKept(A);
      approve();
      await new Promise((r) => setTimeout(r, 30));
      expect(sign).not.toHaveBeenCalled();
      expect([relay.events.length, copies(), storage.rows('keys').length]).toEqual([1, 0, 0]);
    });
  });
});
