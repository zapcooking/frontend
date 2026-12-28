/** What a cook does, and the acceptance tests that need more than one record. */
import { describe, expect, it } from 'vitest';
import {
  answerHeld,
  forgetEverything,
  newId,
  newState,
  noteChanges,
  openRecord,
  prepareTurnOn,
  replaceUnreadable,
  saveAccepted,
  stopEverywhere,
  turnOffHere,
  turnOn,
  type Clock,
  type LocalItems,
  type RecordRead,
  type Save,
  type SyncState
} from './device';
import { serializeRecord, type FavoriteItem } from './record';

const NOW = 1_800_000_000;
const HASH = '1'.repeat(64);
const a = (d: string) => `30023:${'ab'.repeat(32)}:${d}`;
const [SOUP, STEW] = [a('soup'), a('stew')];
const right: Clock = { now: NOW, known: true, right: true };
const NONE: RecordRead = { status: 'none' };
const day = { hash: HASH, on: '2026-12-21' };
const local = (part: Partial<LocalItems> = {}): LocalItems => ({
  fields: {},
  favorites: {},
  autoMemory: 'on',
  ...part
});
const read = ({ record, createdAt }: Save): RecordRead => ({ status: 'ok', createdAt, record });
const at = (now: number): Clock => ({ ...right, now });
const on = (items = local(), from: RecordRead = NONE, clock = right) => {
  const ready = prepareTurnOn(null, from, items, clock, newId);
  if (ready.status !== 'ready') throw new Error(ready.why);
  return turnOn(ready, from, items, { leaveOut: [], use: {} }, clock, newId);
};
const isMarker = (item: FavoriteItem | undefined) => !!item?.removed;

describe('noteChanges', () => {
  it('dates a change later than the version it replaces, even with a slow clock', () => {
    const { state } = on(local({ fields: { householdServings: { value: 4 } } }));
    const next = noteChanges(state, local({ fields: { householdServings: { value: 2 } } }), 5);
    expect(next.fields.householdServings).toEqual({ value: 2, at: NOW + 1 });
  });

  it('marks a removal, and does nothing when nothing changed', () => {
    const items = local({ favorites: { [SOUP]: day } });
    const { state } = on(items);
    expect(noteChanges(state, items, NOW + 5)).toBe(state);
    const next = noteChanges(state, local(), NOW + 5);
    expect(next.favorites[SOUP]).toEqual({ removed: true, at: NOW + 5 });
    expect(noteChanges(next, local(), NOW + 9)).toBe(next);
  });

  it('keeps parts of an item it does not know', () => {
    const { state } = on(local({ favorites: { [SOUP]: day } }));
    state.favorites[SOUP] = { ...day, at: NOW, stars: 5 };
    const changed = local({ favorites: { [SOUP]: { ...day, on: '2026-12-28' } } });
    expect(noteChanges(state, changed, NOW + 1).favorites[SOUP]).toEqual({
      hash: HASH,
      on: '2026-12-28',
      at: NOW + 1,
      stars: 5
    });
  });

  it('does nothing while sync is off or stopped', () => {
    for (const state of [turnOffHere(on().state), stopEverywhere(on().state, newId())]) {
      expect(noteChanges(state, local({ favorites: { [SOUP]: day } }), NOW)).toBe(state);
    }
  });
});

describe('a wrong clock (rule 21)', () => {
  const ahead: Clock = { now: NOW, known: true, right: false };
  const unknown: Clock = { now: NOW + 600, known: false, right: false };

  it('test 14: nothing is saved until it is right, and then with a date that has passed', () => {
    const first = on();
    let state = saveAccepted(first.state, first.save!);
    const items = local({ fields: { householdServings: { value: 4 } } });
    state = noteChanges(state, items, NOW + 600);
    const early = openRecord(state, read(first.save!), ahead, newId);
    expect([early.save, early.waiting]).toEqual([null, true]);
    expect(early.items!.fields.householdServings).toMatchObject({ value: 4 });
    const later = openRecord(early.state, read(first.save!), at(NOW + 60), newId);
    expect(later.waiting).toBe(false);
    expect(later.save!.record.fields.householdServings!.at).toBeLessThanOrEqual(NOW + 60);
    expect(later.save!.createdAt).toBe(NOW + 60);
  });

  it('is dated again after the clock could not be checked', () => {
    const first = on();
    const items = local({ fields: { householdServings: { value: 4 } } });
    const state = noteChanges(saveAccepted(first.state, first.save!), items, NOW + 600);
    const kept = openRecord(state, read(first.save!), unknown, newId);
    expect([kept.save, kept.waiting]).toEqual([null, true]);
    const { save } = openRecord(kept.state, read(first.save!), at(NOW + 30), newId);
    expect(save!.record.fields.householdServings).toEqual({ value: 4, at: NOW + 30 });
  });

  for (const [name, clock] of Object.entries({ ahead, unknown })) {
    it(`test 14a: a forget and a stop go out alone (${name})`, () => {
      const first = on(local({ favorites: { [SOUP]: day } }));
      const state = saveAccepted(first.state, first.save!);
      const forgot = noteChanges(
        forgetEverything(state, 'f1'),
        local({ favorites: { [STEW]: day } }),
        clock.now
      );
      const one = openRecord(forgot, read(first.save!), clock, newId);
      expect(one.save).toMatchObject({
        idsOnly: true,
        createdAt: Math.max(clock.now, first.save!.createdAt + 1)
      });
      expect(one.save!.record).toMatchObject({ forgets: ['f1'], fields: {}, favorites: {} });
      expect(one.waiting).toBe(true);
      const two = openRecord(stopEverywhere(forgot, 's1'), read(one.save!), clock, newId);
      expect(two.save!.record).toMatchObject({ forgets: ['f1'], stops: ['s1'], favorites: {} });
    });
  }

  it('keeps an id until it is seen in a record', () => {
    const forgot = forgetEverything(on().state, 'f1');
    const { state, save } = openRecord(forgot, NONE, right, newId);
    expect(state.unsentIds).toEqual(['f1']);
    expect(saveAccepted(state, save!).unsentIds).toEqual([]);
    expect(openRecord(state, read(save!), right, newId).state.unsentIds).toEqual([]);
  });

  it('never turns on with a wrong clock', () => {
    for (const clock of [ahead, unknown]) {
      expect(prepareTurnOn(null, NONE, local(), clock, newId)).toEqual({
        status: 'notNow',
        why: 'clock'
      });
    }
  });
});

it('turned off here, then forgotten elsewhere: it is kept, and shown before it is added again', () => {
  const here = local({ favorites: { [SOUP]: day } });
  const first = on(here);
  const off = turnOffHere(saveAccepted(first.state, first.save!));
  const elsewhere = openRecord(
    forgetEverything(first.state, 'f1'),
    read(first.save!),
    right,
    newId
  );
  const after = openRecord(off, read(elsewhere.save!), right, newId);
  expect([after.forgotten, after.items, after.state.forgets]).toEqual([false, null, ['f1']]);
  const again = prepareTurnOn(after.state, read(elsewhere.save!), here, right, newId);
  expect(again).toMatchObject({
    status: 'ready',
    forgotten: false,
    preview: { addsHere: [], addsThere: [`favorites.${SOUP}`], differ: [] }
  });
});

describe('an older record than one already seen (rule 17)', () => {
  const first = on(local({ favorites: { [SOUP]: day } }));
  const old = first.save!;
  const saved = saveAccepted(first.state, old);
  const removed = openRecord(noteChanges(saved, local(), NOW + 5), read(old), at(NOW + 5), newId);
  const state = saveAccepted(removed.state, removed.save!);

  it('its items are not taken in, whatever their dates', () => {
    const wrong = structuredClone(old);
    // Later than anything here, so only the record's age keeps them out.
    wrong.record.favorites[STEW] = { ...day, at: NOW + 500 };
    wrong.record.fields.householdServings = { value: 9, at: NOW + 500 };
    const { items, save } = openRecord(state, read(wrong), at(NOW + 600), newId);
    expect(items!.fields).toEqual({});
    expect(Object.keys(items!.favorites).filter((k) => !items!.favorites[k].removed)).toEqual([]);
    expect(save!.record.favorites[STEW]).toBeUndefined();
  });

  it('its ids still count', () => {
    const with1 = structuredClone(old);
    with1.record.forgets = ['f1'];
    const { forgotten, state: next } = openRecord(state, read(with1), at(NOW + 600), newId);
    expect([forgotten, next.forgets]).toEqual([true, ['f1']]);
  });
});

it('no record at all is not an older one: sync can be turned on again', () => {
  const off = turnOffHere({ ...on().state, forgets: ['f1'], seen: NOW + 50 });
  const items = local({ favorites: { [SOUP]: day } });
  const ready = prepareTurnOn(off, NONE, items, at(NOW + 90), newId);
  if (ready.status !== 'ready') throw new Error(ready.why);
  const { save } = turnOn(ready, NONE, items, { leaveOut: [], use: {} }, at(NOW + 90), newId);
  expect(save!.record).toMatchObject({ forgets: ['f1'], favorites: { [SOUP]: day } });
});

it('the favorites question changes nothing once sync is off', () => {
  const state = { ...turnOffHere(on().state), held: [SOUP] };
  expect(answerHeld(state, [SOUP], NOW)).toBe(state);
});

describe('a record that cannot be opened (rules 26 and 27)', () => {
  const locked: RecordRead = { status: 'unreadable', createdAt: NOW + 20 };
  const mine = () => on(local({ favorites: { [SOUP]: day }, autoMemory: 'on' })).state;

  it('is left alone when there is nothing to forget or stop', () => {
    const { save, items, unreadable } = openRecord(mine(), locked, right, newId);
    expect([save, items, unreadable]).toEqual([null, null, true]);
  });

  it('test 11: a forget and a stop go out, and turn automatic memory off', () => {
    for (const state of [forgetEverything(mine(), 'x1'), stopEverywhere(mine(), 'x1')]) {
      const { save } = openRecord(state, locked, right, newId);
      expect(save!.createdAt).toBe(NOW + 21);
      expect(save!.record.autoMemory).toEqual({ value: 'off', at: NOW + 21 });
      expect([...save!.record.forgets, ...save!.record.stops]).toEqual(['x1']);
      expect(save!.record.favorites).toEqual({});
    }
  });

  it('test 11: replacing it keeps this device on, and stops the others', () => {
    const replaced = replaceUnreadable(mine(), locked, right, 's1')!;
    expect(replaced.state.mode).toBe('on');
    expect(replaced.save.record.stops).toEqual(['s1']);
    expect(replaced.save.record.favorites[SOUP]).toMatchObject(day);
    const other = openRecord(
      on(local({ favorites: { [STEW]: day } })).state,
      read(replaced.save),
      {
        ...right,
        now: NOW + 40
      },
      newId
    );
    expect([other.state.mode, other.stopped, other.forgotten, other.save]).toEqual([
      'stopped',
      true,
      false,
      null
    ]);
  });

  it('is not replaced with a wrong clock, or when it can be opened', () => {
    const clock = { ...right, right: false };
    expect(replaceUnreadable(mine(), locked, clock, 's1')).toBeNull();
    expect(replaceUnreadable(mine(), NONE, right, 's1')).toBeNull();
    expect(replaceUnreadable(turnOffHere(mine()), locked, right, 's1')).toBeNull();
  });
});

describe('turning on (rule 25)', () => {
  const synced = () =>
    on(local({ fields: { householdServings: { value: 2 } }, favorites: { [SOUP]: day } })).save!;

  it('test 1: shows both directions, and what differs, before anything is sent', () => {
    const here = local({
      fields: { householdServings: { value: 4 }, pantryFirst: { value: true } },
      favorites: { [STEW]: day }
    });
    const ready = prepareTurnOn(null, read(synced()), here, right, newId);
    expect(ready).toMatchObject({
      status: 'ready',
      forgotten: false,
      preview: {
        addsHere: [`favorites.${SOUP}`],
        addsThere: ['fields.pantryFirst', `favorites.${STEW}`],
        differ: ['householdServings']
      }
    });
  });

  it('uses the value the cook picked, and leaves out what they left out', () => {
    const from = read(synced());
    const here = local({
      fields: { householdServings: { value: 4 } },
      favorites: { [STEW]: day }
    });
    const ready = prepareTurnOn(null, from, here, right, newId);
    if (ready.status !== 'ready') throw new Error();
    const leaveOut = [`favorites.${SOUP}`, `favorites.${STEW}`];
    for (const [use, value] of [
      ['device', 4],
      ['synced', 2]
    ] as const) {
      const choices = { leaveOut, use: { householdServings: use } };
      const { state, save } = turnOn(ready, from, here, choices, right, newId);
      expect(state.fields.householdServings).toMatchObject({ value });
      expect(isMarker(save!.record.favorites[SOUP])).toBe(true);
      expect(save!.record.favorites[STEW]).toBeUndefined();
      expect(state.favorites[STEW]).toBeUndefined();
    }
  });

  it('test 7b: a favorite removed elsewhere is listed as one this device adds', () => {
    const first = on(local({ favorites: { [SOUP]: day } }));
    const removed = noteChanges(saveAccepted(first.state, first.save!), local(), NOW + 5);
    const { save } = openRecord(removed, read(first.save!), at(NOW + 5), newId);
    const here = local({ favorites: { [SOUP]: day } });
    const ready = prepareTurnOn(newState(), read(save!), here, at(NOW + 9), newId);
    expect(ready).toMatchObject({ preview: { addsThere: [`favorites.${SOUP}`] } });
  });

  it('test 7c: an old removal marker does not remove a favorite added since', () => {
    const other = on(local({ favorites: { [SOUP]: day } })).save!;
    let state = noteChanges(on(local({ favorites: { [SOUP]: day } })).state, local(), NOW + 900);
    expect(isMarker(state.favorites[SOUP])).toBe(true);
    state = stopEverywhere(state, 's1');
    const from: RecordRead = {
      status: 'ok',
      createdAt: NOW + 950,
      record: { ...other.record, stops: ['s1'] }
    };
    const clock = at(NOW + 1000);
    const ready = prepareTurnOn(state, from, local(), clock, newId);
    if (ready.status !== 'ready') throw new Error();
    const opened = turnOn(ready, from, local(), { leaveOut: [], use: {} }, clock, newId);
    expect(opened.items!.favorites[SOUP]).toMatchObject(day);
  });

  it('clears a stopped device first when everything was forgotten since', () => {
    const stopped = stopEverywhere(on(local({ favorites: { [SOUP]: day } })).state, 's1');
    const from = read(openRecord(forgetEverything(stopped, 'f1'), NONE, right, newId).save!);
    const here = local({ favorites: { [SOUP]: day } });
    const ready = prepareTurnOn(stopped, from, here, at(NOW + 9), newId);
    expect(ready).toMatchObject({ forgotten: true, preview: { addsThere: [] } });
    // Off on this device only: it keeps what it has.
    const off = turnOffHere(on(here).state);
    expect(prepareTurnOn(off, from, here, at(NOW + 9), newId)).toMatchObject({
      forgotten: false,
      preview: { addsThere: [`favorites.${SOUP}`] }
    });
  });

  it('automatic memory: off on either side wins, dated after the other', () => {
    const onThere = read(on(local({ autoMemory: 'on' })).save!);
    const offThere = read(on(local({ autoMemory: 'off' })).save!);
    const offHere = on(local({ autoMemory: 'off' }), onThere, at(NOW - 50)).state;
    expect(offHere.autoMemory).toEqual({ value: 'off', at: NOW + 1 });
    expect(on(local({ autoMemory: 'on' }), offThere).state.autoMemory!.value).toBe('off');
  });

  it('refuses an older record than one already seen, and a newer app’s', () => {
    const save = synced();
    const state = { ...turnOffHere(on().state), seen: save.createdAt + 5 };
    expect(prepareTurnOn(state, read(save), local(), right, newId)).toMatchObject({ why: 'old' });
    const newer: RecordRead = { status: 'newer', createdAt: NOW, record: save.record };
    expect(prepareTurnOn(null, newer, local(), right, newId)).toMatchObject({ why: 'newer' });
  });
});

describe('favorites the cook is asked about (rule 14)', () => {
  const DAY = 86400;
  /** Test 16: removed elsewhere while this device was away, and the marker is gone. */
  function away(): { state: SyncState; from: RecordRead } {
    const { state } = on(local({ favorites: { [SOUP]: day } }), NONE, at(NOW - 200 * DAY));
    const save = on(local(), NONE, at(NOW - DAY)).save!;
    save.record.markersSince = NOW - 190 * DAY;
    save.record.autoMemory = state.autoMemory;
    return { state: { ...state, merged: NOW - 200 * DAY }, from: read(save) };
  }

  it('test 16: waits for the answer, on every open', () => {
    const { state, from } = away();
    const first = openRecord(state, from, right, newId);
    expect([first.ask, first.save]).toEqual([[SOUP], null]);
    expect(first.items!.favorites[SOUP]).toMatchObject(day);
    const second = openRecord(first.state, from, at(NOW + 9), newId);
    expect([second.ask, second.save]).toEqual([[SOUP], null]);
  });

  it('adds it, or counts it as removed', () => {
    const { state, from } = away();
    const { state: asked } = openRecord(state, from, right, newId);
    const added = openRecord(answerHeld(asked, [], NOW + 5), from, at(NOW + 5), newId);
    expect(added.save!.record.favorites[SOUP]).toMatchObject(day);
    const left = openRecord(answerHeld(asked, [SOUP], NOW + 5), from, at(NOW + 5), newId);
    expect(left.save!.record.favorites[SOUP]).toEqual({
      removed: true,
      at: NOW + 5,
      saved: NOW + 5
    });
    expect(left.ask).toEqual([]);
  });
});

describe('a full record (rule 23)', () => {
  const long = (p: string, i: number) => a(p + String(i).padStart(199, '0'));
  const many = (p: string, n: number) =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [long(p, i), day]));

  it('test 15b: two devices with 250 favorites of one date stop saving', () => {
    const items = local({ favorites: many('f', 250) });
    const first = on(items);
    let save = first.save!;
    let one = saveAccepted(first.state, save);
    let two = on(items, read(save), at(NOW + 5));
    if (two.save) save = two.save;
    let saves = 0;
    for (let i = 0; i < 20; i++) {
      for (const which of [0, 1]) {
        const opened = openRecord(which ? two.state : one, read(save), at(NOW + 10 + i), newId);
        if (opened.save) [save, saves] = [opened.save, saves + 1];
        if (which) two = opened;
        else one = opened.state;
        expect(Object.keys(opened.items!.favorites)).toHaveLength(250);
      }
      if (i === 1) saves = 0;
    }
    expect(saves).toBe(0);
  });

  it('what is in the record stays, and new favorites wait', () => {
    const first = on(local({ favorites: many('f', 250) }));
    const inside = Object.keys(first.save!.record.favorites);
    const state = noteChanges(
      saveAccepted(first.state, first.save!),
      local({ favorites: { ...many('f', 250), [long('n', 1)]: day } }),
      NOW + 9
    );
    const opened = openRecord(state, read(first.save!), at(NOW + 9), newId);
    expect(opened.save).toBeNull();
    expect(opened.leftOut).toContain(long('n', 1));
    expect(inside.some((address) => opened.leftOut.includes(address))).toBe(false);
  });

  it('test 15c: markers that do not fit stop sync everywhere, and nothing is lost here', () => {
    const items = local({ favorites: many('f', 250) });
    const { state } = on(items);
    const kept = { [SOUP]: day };
    const removed = noteChanges(state, local({ favorites: kept }), NOW + 5);
    const opened = openRecord(removed, NONE, at(NOW + 5), () => 'full1');
    expect(opened).toMatchObject({ full: true, stopped: true, forgotten: false });
    expect(opened.state.mode).toBe('stopped');
    expect(opened.save!.record).toMatchObject({ stops: ['full1'], favorites: {} });
    expect(opened.items!.favorites[SOUP]).toMatchObject(day);
  });
});

it('never writes the nutrition goal, whatever is on the device', () => {
  const items = local({ fields: { householdServings: { value: 4 } } }) as LocalItems;
  (items.fields as Record<string, unknown>).dietaryGoal = { value: 'keto' };
  expect(serializeRecord(on(items).save!.record)).not.toMatch(/keto|dietaryGoal/);
});
