import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { writable, get } from 'svelte/store';
import type { NDKEvent } from '@nostr-dev-kit/ndk';
import { createEmptyPantry, type Pantry } from '$lib/pantry/schema';

vi.mock('$app/environment', () => ({ browser: true }));

vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable(null), userPublickey: writable('a'.repeat(64)) };
});

vi.mock('$lib/authManager', () => ({}));

vi.mock('$lib/services/pantryService', () => ({
  fetchPantry: vi.fn(),
  signPantry: vi.fn(),
  publishPantry: vi.fn(),
  signerAsks: vi.fn()
}));

import { userPublickey } from '$lib/nostr';
import * as pantryService from '$lib/services/pantryService';
import { askAgain } from '$lib/askAgain';
import { createSilentRelays } from '$lib/services/silentRelays';
import { pantryEditable, pantryStore } from './pantryStore';

const mockPubkey = userPublickey as unknown as ReturnType<typeof writable<string>>;
const fetchPantry = vi.mocked(pantryService.fetchPantry);
const signPantry = vi.mocked(pantryService.signPantry);
const publishPantry = vi.mocked(pantryService.publishPantry);
const signerAsks = vi.mocked(pantryService.signerAsks);

const ALICE = 'a'.repeat(64);
const BOB = 'b'.repeat(64);
/** A saved or loaded record. The date is in seconds. */
const saved = (created_at = 100, id = `saved-${created_at}`) => ({ created_at, id }) as NDKEvent;
/** What a signed save says, so a test can have relays send it back. */
type Signed = NDKEvent & { pantry: Pantry };
type SignOptions = Parameters<typeof pantryService.signPantry>[1];
const signed = (pantry: Pantry, created_at: number, id: string) =>
  ({ created_at, id, pantry }) as unknown as Signed;
const answer = ({ pantry, ...event }: Signed): pantryService.PantryFetchResult => ({
  status: 'ok',
  pantry,
  readOnly: false,
  event: event as unknown as NDKEvent,
  encryptionMethod: 'nip44'
});

const loaded = (names: string[], created_at = 100): pantryService.PantryFetchResult => ({
  status: 'ok',
  pantry: {
    ...createEmptyPantry(),
    items: names.map((name) => ({
      id: name,
      name,
      normalizedName: name.toLowerCase(),
      createdAt: 1,
      updatedAt: 1
    }))
  },
  readOnly: false,
  event: saved(created_at),
  encryptionMethod: 'nip44'
});
const names = () => get(pantryStore).pantry.items.map((i) => i.name);
const inEvent = (event: unknown) => (event as Signed).pantry.items.map((i) => i.name);
const published = () => publishPantry.mock.calls.map((call: unknown[]) => inEvent(call[0]));
/** A promise the test settles itself. */
function later<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.useFakeTimers();
  fetchPantry.mockReset().mockResolvedValue({ status: 'empty' });
  let count = 0;
  signPantry
    .mockReset()
    .mockImplementation(async (pantry: Pantry, { after }: SignOptions) =>
      signed(pantry, after + 1, `own-${++count}`)
    );
  publishPantry.mockReset().mockResolvedValue();
  signerAsks.mockReset().mockReturnValue(false);
  mockPubkey.set('a'.repeat(64));
  pantryStore.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('pantry persistence', () => {
  it('adds pantry items and reloads them from the service', async () => {
    await pantryStore.load();
    pantryStore.addItems('Eggs', '8');
    pantryStore.addItems('Chicken breast', '2 lb');

    const afterAdd = get(pantryStore).pantry.items;
    expect(afterAdd.map((i) => i.name)).toEqual(['Eggs', 'Chicken breast']);
    expect(afterAdd[0].normalizedName).toBe('egg');
    expect(afterAdd[0].quantity).toBe(8);
    expect(afterAdd[1].unit).toBe('lb');

    await vi.advanceTimersByTimeAsync(2000);
    expect(publishPantry).toHaveBeenCalledTimes(1);

    fetchPantry.mockResolvedValue(answer(publishPantry.mock.calls[0][0] as Signed));

    pantryStore.clear();
    await pantryStore.load();
    expect(get(pantryStore).pantry.items.map((i) => i.name)).toEqual(['Eggs', 'Chicken breast']);
  });

  it('edits a pantry item', async () => {
    await pantryStore.load();
    pantryStore.addItems('Eggs');
    const id = get(pantryStore).pantry.items[0].id;
    pantryStore.updateItem(id, { name: 'Large eggs', quantityText: '12' });
    const item = get(pantryStore).pantry.items[0];
    expect(item.name).toBe('Large eggs');
    expect(item.normalizedName).toBe('egg');
    expect(item.quantity).toBe(12);
  });

  it('removes a pantry item', async () => {
    await pantryStore.load();
    pantryStore.addItems('Eggs, Rice');
    expect(get(pantryStore).pantry.items).toHaveLength(2);
    const id = get(pantryStore).pantry.items[0].id;
    pantryStore.removeItem(id);
    expect(get(pantryStore).pantry.items.map((i) => i.name)).toEqual(['Rice']);
  });

  it('creates multiple items from comma-separated input', async () => {
    await pantryStore.load();
    pantryStore.addItems('eggs, rice, chicken breast, garlic, onion');
    expect(get(pantryStore).pantry.items.map((i) => i.normalizedName)).toEqual([
      'egg',
      'rice',
      'chicken breast',
      'garlic',
      'onion'
    ]);
  });

  it('does not write a read-only newer-schema pantry', async () => {
    fetchPantry.mockResolvedValue({
      status: 'ok',
      pantry: { ...createEmptyPantry(), schemaVersion: 2 },
      readOnly: true,
      event: saved(),
      encryptionMethod: 'nip44'
    });
    await pantryStore.load();
    expect(pantryStore.addItems('Eggs')).toEqual([]);
    expect(get(pantryStore).pantry.items).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(publishPantry).not.toHaveBeenCalled();
  });

  it('marks pantry staples and does not duplicate them', async () => {
    await pantryStore.load();
    pantryStore.addItems('Salt');
    const id = get(pantryStore).pantry.items[0].id;
    pantryStore.toggleStaple(id);
    expect(get(pantryStore).pantry.items[0].isStaple).toBe(true);

    expect(pantryStore.addItems('salt', undefined, { isStaple: true })).toEqual([]);
    expect(get(pantryStore).pantry.items).toHaveLength(1);
    expect(get(pantryStore).pantry.items[0].isStaple).toBe(true);
  });
});

describe('an unloaded pantry is never saved', () => {
  it('leaving before relays answer saves nothing', async () => {
    const answer = later<pantryService.PantryFetchResult>();
    fetchPantry.mockReturnValue(answer.promise);
    const load = pantryStore.load();
    expect(pantryStore.addItems('Butter')).toEqual([]);
    await pantryStore.saveNow();
    await vi.advanceTimersByTimeAsync(5000);
    answer.resolve(loaded(['Salt']));
    await load;
    expect(publishPantry).not.toHaveBeenCalled();
    expect(names()).toEqual(['Salt']);
  });

  const failures: [string, () => Promise<pantryService.PantryFetchResult>][] = [
    ['a timeout', async () => ({ status: 'unavailable' })],
    ['an error', async () => Promise.reject(new Error('relay down'))]
  ];
  for (const [what, fail] of failures) {
    it(`${what} is "couldn't load": no editing, no saving, until Retry works`, async () => {
      fetchPantry.mockImplementationOnce(fail);
      await pantryStore.load();
      expect(get(pantryStore)).toMatchObject({ loadFailed: true, initialized: false });
      expect(pantryStore.addItems('Butter')).toEqual([]);
      await pantryStore.saveNow();
      await vi.advanceTimersByTimeAsync(5000);
      expect(publishPantry).not.toHaveBeenCalled();

      fetchPantry.mockResolvedValue(loaded(['Salt', 'Rice']));
      await pantryStore.load();
      expect(get(pantryStore)).toMatchObject({ loadFailed: false, initialized: true });
      pantryStore.addItems('Butter');
      await pantryStore.saveNow();
      expect(published()).toEqual([['Salt', 'Rice', 'Butter']]);
    });

    it(`a refresh that ends in ${what} keeps the pantry on screen`, async () => {
      fetchPantry.mockResolvedValueOnce(loaded(['Salt', 'Rice']));
      await pantryStore.load();
      fetchPantry.mockImplementationOnce(fail);
      await pantryStore.refresh();
      expect(names()).toEqual(['Salt', 'Rice']);
      expect(get(pantryStore).loadFailed).toBe(true);
      expect(publishPantry).not.toHaveBeenCalled();
    });
  }

  it('a refresh that cannot be unlocked keeps the pantry, but stops edits', async () => {
    fetchPantry.mockResolvedValueOnce(loaded(['Salt']));
    await pantryStore.load();
    fetchPantry.mockResolvedValueOnce({
      status: 'decrypt-failed',
      event: saved(200),
      error: 'no signer'
    });
    await pantryStore.refresh();
    expect(names()).toEqual(['Salt']);
    expect(pantryStore.addItems('Butter')).toEqual([]);
    await pantryStore.saveNow();
    expect(publishPantry).not.toHaveBeenCalled();
  });

  it('a pantry that could not be unlocked is not forgotten when relays stop sending it', async () => {
    fetchPantry.mockResolvedValueOnce({
      status: 'decrypt-failed',
      event: saved(200),
      error: 'no signer'
    });
    await pantryStore.load();
    for (const answer of [{ status: 'empty' as const }, loaded(['Salt'], 100)]) {
      fetchPantry.mockResolvedValueOnce(answer);
      await pantryStore.load();
      expect(pantryStore.addItems('Butter')).toEqual([]);
    }
    fetchPantry.mockResolvedValueOnce(loaded(['Salt', 'Rice'], 200));
    await pantryStore.load();
    expect(names()).toEqual(['Salt', 'Rice']);
    expect(pantryStore.addItems('Butter')).toHaveLength(1);
  });

  it('a new cook can start once relays confirm there is no pantry', async () => {
    await pantryStore.load();
    await pantryStore.saveNow();
    expect(publishPantry).not.toHaveBeenCalled();
    pantryStore.addItems('Butter');
    await pantryStore.saveNow();
    expect(published()).toEqual([['Butter']]);
  });
});

describe('only edits are saved', () => {
  it('a normal visit saves nothing', async () => {
    fetchPantry.mockResolvedValue(loaded(['Salt']));
    await pantryStore.load();
    await pantryStore.saveNow();
    await vi.advanceTimersByTimeAsync(5000);
    expect(publishPantry).not.toHaveBeenCalled();
  });

  it('an edit just before leaving is saved once', async () => {
    fetchPantry.mockResolvedValue(loaded(['Salt'], 500));
    await pantryStore.load();
    pantryStore.addItems('Butter');
    await pantryStore.saveNow();
    await pantryStore.saveNow();
    await vi.advanceTimersByTimeAsync(5000);
    expect(published()).toEqual([['Salt', 'Butter']]);
    expect(signPantry.mock.calls[0][1]).toEqual({ pubkey: ALICE, after: 500 });
  });

  it('an edit made while another save is under way is saved too', async () => {
    await pantryStore.load();
    const first = later<NDKEvent>();
    signPantry.mockReturnValueOnce(first.promise);
    pantryStore.addItems('Salt');
    const salt = get(pantryStore).pantry;
    const leaving = pantryStore.saveNow();
    await vi.advanceTimersByTimeAsync(0);
    pantryStore.addItems('Butter');
    const leavingAgain = pantryStore.saveNow();
    first.resolve(signed(salt, 700, 'own-first'));
    await Promise.all([leaving, leavingAgain]);
    expect(published()).toEqual([['Salt'], ['Salt', 'Butter']]);
    expect(signPantry.mock.calls[1][1]).toEqual({ pubkey: ALICE, after: 700 });
  });

  it('a failed save is tried again on leaving', async () => {
    await pantryStore.load();
    publishPantry.mockRejectedValueOnce(new Error('relays refused'));
    pantryStore.addItems('Salt');
    await vi.advanceTimersByTimeAsync(2000);
    expect(get(pantryStore)).toMatchObject({ notSaved: 'unconfirmed', unsaved: true });
    await pantryStore.saveNow();
    expect(published()).toEqual([['Salt'], ['Salt']]);
    expect(get(pantryStore)).toMatchObject({ notSaved: null, unsaved: false, error: null });
  });

  it('a refresh saves the edit first, and an older answer does not undo it', async () => {
    fetchPantry.mockResolvedValue(loaded(['Salt'], 500));
    await pantryStore.load();
    pantryStore.addItems('Butter');
    await pantryStore.refresh();
    expect(published()).toEqual([['Salt', 'Butter']]);
    expect(names()).toEqual(['Salt', 'Butter']);
  });
});

describe('a newer pantry saved somewhere else', () => {
  /** Salt and Rice are loaded, and "Butter" is added but not saved. */
  async function withButter() {
    fetchPantry.mockResolvedValue(loaded(['Salt', 'Rice'], 100));
    await pantryStore.load();
    pantryStore.addItems('Butter');
  }
  const state = () => get(pantryStore);
  const locked = (at: number): pantryService.PantryFetchResult => ({
    status: 'decrypt-failed',
    event: saved(at),
    error: 'denied'
  });

  it('keeps both changes, and saves once', async () => {
    await withButter();
    fetchPantry.mockResolvedValue(loaded(['Salt', 'Rice', 'Beans'], 200));
    await pantryStore.saveNow();
    expect(published()).toEqual([['Salt', 'Rice', 'Beans', 'Butter']]);
    expect(signPantry.mock.calls[0][1].after).toBe(200);
    expect(state()).toMatchObject({ unsaved: false, notSaved: null, kept: [] });
  });

  it('says which version it has, so a signer is not asked to unlock it again', async () => {
    await withButter();
    await pantryStore.saveNow();
    expect(
      fetchPantry.mock.calls.slice(1).map((call: unknown[]) => (call[0] as { have: string }).have)
    ).toEqual(['saved-100', 'saved-100']);
    fetchPantry.mockResolvedValue({ status: 'same' });
    pantryStore.addItems('Tea');
    await pantryStore.saveNow();
    expect(fetchPantry.mock.calls.at(-1)![0]!.have).toBe('own-1');
    expect(published().at(-1)).toEqual(['Salt', 'Rice', 'Butter', 'Tea']);
  });

  it('an older pantry from a slow relay changes nothing', async () => {
    await withButter();
    fetchPantry.mockResolvedValue(loaded(['Old'], 50));
    await pantryStore.saveNow();
    expect(published()).toEqual([['Salt', 'Rice', 'Butter']]);
  });

  it('after a save, only changes made since then are put back', async () => {
    fetchPantry.mockResolvedValue(loaded(['Salt', 'Rice'], 100));
    await pantryStore.load();
    pantryStore.updateItem('Rice', { quantityText: '5' });
    await pantryStore.saveNow();
    // Another device removed Rice after that save.
    fetchPantry.mockResolvedValue(loaded(['Salt'], 900));
    pantryStore.addItems('Butter');
    await pantryStore.saveNow();
    expect(published().at(-1)).toEqual(['Salt', 'Butter']);
  });

  it('a save that works also ends "couldn\'t be refreshed"', async () => {
    await withButter();
    fetchPantry.mockResolvedValue({ status: 'unavailable' });
    await pantryStore.refresh();
    expect(state().loadFailed).toBe(true);
    fetchPantry.mockResolvedValue({ status: 'same' });
    await pantryStore.saveNow();
    expect(state()).toMatchObject({ loadFailed: false, notSaved: null });
  });

  it('a Retry on loading passes the tap to the save and to the load', async () => {
    await withButter();
    fetchPantry.mockClear();
    fetchPantry.mockResolvedValue(locked(200));
    const tap = askAgain();
    await pantryStore.load(tap);
    const asked = fetchPantry.mock.calls.map((call: unknown[]) => call[0]) as object[];
    expect(asked).toHaveLength(2);
    expect(asked[0]).toMatchObject({ have: 'saved-100', again: tap });
    expect(asked[1]).toEqual({ again: tap });
  });

  it('a Retry on loading counts for that load only, not for a later edit', async () => {
    fetchPantry.mockResolvedValue(locked(100));
    await pantryStore.load();
    fetchPantry.mockResolvedValue(loaded(['Salt'], 100));
    await pantryStore.load(askAgain());
    fetchPantry.mockClear();
    pantryStore.addItems('Butter');
    await pantryStore.saveNow();
    const asked = fetchPantry.mock.calls.map((call: unknown[]) => call[0]) as object[];
    expect(asked.length).toBeGreaterThan(0);
    for (const options of asked) expect(options).toMatchObject({ again: undefined });
  });

  it('a check still running can not undo "Use the newer one"', async () => {
    await withButter();
    const newer = loaded(['Beans'], 200);
    if (newer.status === 'ok') newer.readOnly = true;
    fetchPantry.mockResolvedValue(newer);
    await pantryStore.saveNow();
    const check = later<pantryService.PantryFetchResult>();
    fetchPantry.mockReturnValueOnce(check.promise);
    const saving = pantryStore.retrySave(askAgain());
    pantryStore.useNewer();
    check.resolve({ status: 'unavailable' });
    await saving;
    expect(names()).toEqual(['Beans']);
    expect(state().notSaved).toBeNull();
  });

  it('with the same date, the lowest id is newer', async () => {
    await withButter();
    const tied = loaded(['Salt', 'Rice', 'Beans'], 100);
    if (tied.status === 'ok') tied.event = saved(100, 'aaa');
    fetchPantry.mockResolvedValue(tied);
    await pantryStore.saveNow();
    expect(published()).toEqual([['Salt', 'Rice', 'Beans', 'Butter']]);
  });

  it('saves nothing when the change is already there', async () => {
    fetchPantry.mockResolvedValue(loaded(['Salt', 'Rice'], 100));
    await pantryStore.load();
    pantryStore.removeItem('Rice');
    fetchPantry.mockResolvedValue(loaded(['Salt'], 200));
    await pantryStore.saveNow();
    expect(signPantry).not.toHaveBeenCalled();
    expect(names()).toEqual(['Salt']);
    expect(state().unsaved).toBe(false);
  });

  it('too few relays answer: nothing is signed, and the next try saves it', async () => {
    await withButter();
    fetchPantry.mockResolvedValue({ status: 'unavailable' });
    await pantryStore.saveNow();
    expect(signPantry).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ notSaved: 'unconfirmed', unsaved: true });
    expect(names()).toContain('Butter');
    fetchPantry.mockResolvedValue(loaded(['Salt', 'Rice'], 100));
    await pantryStore.saveNow();
    expect(published()).toEqual([['Salt', 'Rice', 'Butter']]);
    expect(state()).toMatchObject({ notSaved: null, unsaved: false });
  });

  it('locked: nothing is signed, and Try again passes the tap on once', async () => {
    await withButter();
    fetchPantry.mockResolvedValue(locked(200));
    await pantryStore.saveNow();
    expect(state()).toMatchObject({ notSaved: 'locked', decryptFailed: false, unsaved: true });
    expect(signPantry).not.toHaveBeenCalled();
    expect(fetchPantry.mock.calls.at(-1)![0]).toMatchObject({ again: undefined });

    const tap = askAgain();
    fetchPantry.mockResolvedValue(loaded(['Salt', 'Beans'], 200));
    await pantryStore.retrySave(tap);
    expect(fetchPantry.mock.calls.at(-1)![0]).toMatchObject({ again: tap });
    expect(published()).toEqual([['Salt', 'Beans', 'Butter']]);
    pantryStore.addItems('Tea');
    await pantryStore.saveNow();
    expect(fetchPantry.mock.calls.at(-1)![0]!.again).toBeUndefined();
  });

  it('a newer app changed it: nothing is saved until the cook uses that one', async () => {
    await withButter();
    const newer = loaded(['Salt', 'Beans'], 200);
    if (newer.status === 'ok') newer.readOnly = true;
    fetchPantry.mockResolvedValue(newer);
    await pantryStore.saveNow();
    await pantryStore.retrySave(askAgain());
    expect(state().notSaved).toBe('newer-app');
    expect(names()).toContain('Butter');
    // Nothing added now could be saved.
    expect(get(pantryEditable)).toBe(false);
    expect(pantryStore.addItems('Tea')).toEqual([]);
    expect(pantryStore.removeItem('Salt')).toBe(false);
    pantryStore.useNewer();
    expect(names()).toEqual(['Salt', 'Beans']);
    expect(state()).toMatchObject({ readOnly: true, unsaved: false, notSaved: null });
    expect(pantryStore.addItems('Tea')).toEqual([]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(signPantry).not.toHaveBeenCalled();
  });

  it('can still be edited while a change is not saved for another reason', async () => {
    await withButter();
    fetchPantry.mockResolvedValue(locked(200));
    await pantryStore.saveNow();
    expect(get(pantryEditable)).toBe(true);
    expect(pantryStore.addItems('Tea')).toHaveLength(1);
  });

  for (const why of ['locked', 'newer-app'] as const) {
    it(`${why}: still stops when the relay that had it goes quiet`, async () => {
      await withButter();
      const newer = loaded(['Beans'], 200);
      if (newer.status === 'ok') newer.readOnly = true;
      fetchPantry.mockResolvedValue(why === 'locked' ? locked(200) : newer);
      await pantryStore.saveNow();
      for (const result of [{ status: 'same' }, loaded(['Salt', 'Rice'], 150)]) {
        fetchPantry.mockResolvedValue(result as pantryService.PantryFetchResult);
        await pantryStore.retrySave(askAgain());
        expect(state()).toMatchObject({ notSaved: why, unsaved: true });
      }
      expect(signPantry).not.toHaveBeenCalled();
      // One saved later still has replaced it.
      fetchPantry.mockResolvedValue(loaded(['Salt', 'Rice', 'Oil'], 300));
      await pantryStore.retrySave(askAgain());
      expect(published()).toEqual([['Salt', 'Rice', 'Oil', 'Butter']]);
      expect(state().notSaved).toBeNull();
    });
  }

  it('a locked one found by a load while the signer asks is not replaced', async () => {
    fetchPantry.mockResolvedValue(loaded(['Salt', 'Rice'], 100));
    await pantryStore.load();
    const reading = later<pantryService.PantryFetchResult>();
    fetchPantry.mockReturnValueOnce(reading.promise);
    const refreshing = pantryStore.refresh();
    await vi.advanceTimersByTimeAsync(0);
    const signing = later<NDKEvent>();
    signPantry.mockReturnValueOnce(signing.promise);
    pantryStore.addItems('Butter');
    const saving = pantryStore.saveNow();
    await vi.advanceTimersByTimeAsync(0);
    reading.resolve(locked(200));
    await refreshing;
    // The check after signing doesn't see it: its relay is quiet by then.
    fetchPantry.mockResolvedValue({ status: 'same' });
    signing.resolve(signed(createEmptyPantry(), 150, 'own'));
    await saving;
    expect(publishPantry).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ notSaved: 'locked', unsaved: true });
  });

  it('a refused signature keeps the change, and Try again saves it', async () => {
    await withButter();
    signPantry.mockRejectedValueOnce(new Error('User rejected the request'));
    await pantryStore.saveNow();
    expect(state()).toMatchObject({ notSaved: 'refused', unsaved: true, error: null });
    expect(get(pantryEditable)).toBe(true);
    expect(publishPantry).not.toHaveBeenCalled();
    await pantryStore.retrySave(askAgain());
    expect(published()).toEqual([['Salt', 'Rice', 'Butter']]);
    expect(state().notSaved).toBeNull();
  });

  it('keeps the same record of silent relays until the account changes', async () => {
    await withButter();
    await pantryStore.saveNow();
    const given = fetchPantry.mock.calls.slice(1).map((call: unknown[]) => {
      return (call[0] as { beforeSave: ReturnType<typeof createSilentRelays> }).beforeSave;
    });
    expect(new Set(given).size).toBe(1);
    const silent = { enough: true, silent: ['a'] };
    expect(given[0].goOn(silent, false)).toBe(false);
    expect(given[0].goOn(silent, true)).toBe(true);
    pantryStore.clear();
    expect(given[0].goOn(silent, false)).toBe(false);
  });

  it('a refresh puts an unsaved change on top of the newer pantry', async () => {
    await withButter();
    fetchPantry.mockResolvedValueOnce({ status: 'unavailable' });
    fetchPantry.mockResolvedValue(loaded(['Salt', 'Beans'], 200));
    await pantryStore.refresh();
    expect(names()).toEqual(['Salt', 'Beans', 'Butter']);
    await vi.advanceTimersByTimeAsync(2000);
    expect(published()).toEqual([['Salt', 'Beans', 'Butter']]);
  });

  it('a refresh that finds it locked keeps the change', async () => {
    await withButter();
    fetchPantry.mockResolvedValue(locked(200));
    await pantryStore.refresh();
    expect(names()).toContain('Butter');
    expect(state()).toMatchObject({ notSaved: 'locked', decryptFailed: false, unsaved: true });
  });

  it('says which removed item is still there, after the save', async () => {
    fetchPantry.mockResolvedValue(loaded(['Salt', 'Rice'], 100));
    await pantryStore.load();
    pantryStore.removeItem('Rice');
    pantryStore.addItems('Butter');
    const newer = loaded(['Salt', 'Rice'], 200);
    if (newer.status === 'ok') newer.pantry.items[1].quantity = 3;
    fetchPantry.mockResolvedValue(newer);
    publishPantry.mockRejectedValueOnce(new Error('offline'));
    await pantryStore.saveNow();
    expect(state().kept).toEqual([]);
    await pantryStore.saveNow();
    expect(state().kept).toEqual(['Rice']);
    pantryStore.dismissKept();
    expect(state()).toMatchObject({ kept: [], unsaved: false });
    pantryStore.removeItem('Rice');
    expect(state().kept).toEqual([]);
    fetchPantry.mockResolvedValue(answer(publishPantry.mock.calls.at(-1)![0] as Signed));
    await pantryStore.saveNow();
    expect(published().at(-1)).toEqual(['Salt', 'Butter']);
  });

  describe('while the signer asks', () => {
    it('drops that save, combines again and asks once more', async () => {
      signerAsks.mockReturnValue(true);
      await withButter();
      const second = later<NDKEvent>();
      signPantry.mockImplementationOnce(async (pantry: Pantry) => {
        fetchPantry.mockResolvedValue(loaded(['Salt', 'Rice', 'Beans'], 200));
        return signed(pantry, 150, 'dropped');
      });
      signPantry.mockReturnValueOnce(second.promise);
      const saving = pantryStore.saveNow();
      await vi.advanceTimersByTimeAsync(0);
      expect(signPantry).toHaveBeenCalledTimes(2);
      expect(state().signingAgain).toBe(true);
      // Once to load, then before and after signing: the newer one isn't read twice.
      expect(fetchPantry).toHaveBeenCalledTimes(3);
      expect(publishPantry).not.toHaveBeenCalled();
      second.resolve(signed(signPantry.mock.calls[1][0], 201, 'own-second'));
      await saving;
      expect(published()).toEqual([['Salt', 'Rice', 'Beans', 'Butter']]);
      expect(state()).toMatchObject({ signingAgain: false, notSaved: null });
    });

    it('says nothing about the signer when the app signs by itself', async () => {
      await withButter();
      const second = later<NDKEvent>();
      signPantry.mockImplementationOnce(async (pantry: Pantry) => {
        fetchPantry.mockResolvedValue(loaded(['Salt', 'Rice', 'Beans'], 200));
        return signed(pantry, 150, 'dropped');
      });
      signPantry.mockReturnValueOnce(second.promise);
      const saving = pantryStore.saveNow();
      await vi.advanceTimersByTimeAsync(0);
      expect(signPantry).toHaveBeenCalledTimes(2);
      expect(state().signingAgain).toBe(false);
      second.resolve(signed(signPantry.mock.calls[1][0], 201, 'own-second'));
      await saving;
    });

    it('stops when it happens twice, and Try again saves it', async () => {
      await withButter();
      const own = signPantry.getMockImplementation()!;
      let at = 200;
      signPantry.mockImplementation(async (pantry: Pantry, options: SignOptions) => {
        fetchPantry.mockResolvedValue(loaded(['Salt', 'Rice', `From ${at}`], (at += 100)));
        return own(pantry, options);
      });
      await pantryStore.saveNow();
      expect(signPantry).toHaveBeenCalledTimes(2);
      expect(publishPantry).not.toHaveBeenCalled();
      expect(state()).toMatchObject({ notSaved: 'changed', unsaved: true, signingAgain: false });
      signPantry.mockImplementation(own);
      await pantryStore.retrySave(askAgain());
      expect(published()).toEqual([['Salt', 'Rice', 'From 300', 'Butter']]);
    });

    it('publishes nothing when relays stop answering', async () => {
      await withButter();
      signPantry.mockImplementationOnce(async (pantry: Pantry) => {
        fetchPantry.mockResolvedValue({ status: 'unavailable' });
        return signed(pantry, 150, 'own');
      });
      await pantryStore.saveNow();
      expect(publishPantry).not.toHaveBeenCalled();
      expect(state().notSaved).toBe('unconfirmed');
    });
  });

  describe('a save that looked like it failed', () => {
    /** "Butter" was sent and a relay has it, but the app was told it failed. */
    async function butterArrived() {
      await withButter();
      publishPantry.mockRejectedValueOnce(new Error('timeout'));
      await pantryStore.saveNow();
      return publishPantry.mock.calls[0][0] as Signed;
    }
    const remove = (name: string) =>
      pantryStore.removeItem(get(pantryStore).pantry.items.find((i) => i.name === name)!.id);

    it('an item added, sent and removed here stays removed', async () => {
      const event = await butterArrived();
      fetchPantry.mockResolvedValue(answer(event));
      remove('Butter');
      await pantryStore.saveNow();
      expect(published().at(-1)).toEqual(['Salt', 'Rice']);
      expect(get(pantryStore).kept).toEqual([]);
    });

    it('also when another device has saved on top of it', async () => {
      const event = await butterArrived();
      const theirs = loaded(['Beans'], 900);
      if (theirs.status === 'ok') {
        theirs.pantry.items = [...event.pantry.items, ...theirs.pantry.items];
      }
      fetchPantry.mockResolvedValue(theirs);
      remove('Butter');
      await pantryStore.saveNow();
      expect(published().at(-1)).toEqual(['Salt', 'Rice', 'Beans']);
    });
  });

  // Section 5.1 and tests C21 to C27 of the iOS grocery spec, for the pantry.
  describe('which of our saves the newer pantry was built on', () => {
    const id = (name: string) => get(pantryStore).pantry.items.find((i) => i.name === name)!.id;
    const staples = () =>
      get(pantryStore)
        .pantry.items.filter((i) => i.isStaple)
        .map((i) => i.name);

    async function milk() {
      fetchPantry.mockResolvedValue(loaded(['Milk'], 100));
      await pantryStore.load();
    }
    /** Edits and saves. Returns what was sent. */
    async function save(edit: () => unknown, fails = true) {
      if (fails) publishPantry.mockRejectedValueOnce(new Error('timeout'));
      const before = publishPantry.mock.calls.length;
      edit();
      await pantryStore.saveNow();
      expect(publishPantry).toHaveBeenCalledTimes(before + 1);
      return publishPantry.mock.calls[before][0] as Signed;
    }
    const add = (names: string) => () => pantryStore.addItems(names);
    /** Another device changed `on` and saved it, and relays now send that. */
    let at = 1000;
    function there(on: Pantry, change: (pantry: Pantry) => Pantry['items']) {
      at += 1;
      fetchPantry.mockResolvedValue(
        answer(signed({ ...on, items: change(on) }, at, `theirs-${at}`))
      );
    }
    const plusBread = ({ items }: Pantry) => [
      ...items,
      { id: 'bread', name: 'Bread', normalizedName: 'bread', createdAt: 1, updatedAt: 1 }
    ];
    const without = (name: string) => (pantry: Pantry) =>
      pantry.items.filter((i) => i.name !== name);
    const milkStaple = ({ items }: Pantry) =>
      items.map((i) => (i.name === 'Milk' ? { ...i, isStaple: true } : i));

    it('C21: the first, so what the second added stays', async () => {
      await milk();
      const first = await save(add('Eggs'));
      await save(add('Tea'));
      there(first.pantry, plusBread);
      await pantryStore.saveNow();
      expect(names()).toEqual(['Milk', 'Eggs', 'Bread', 'Tea']);
      expect(published().at(-1)).toEqual(['Milk', 'Eggs', 'Bread', 'Tea']);
    });

    it('C22: the second, so what was removed there stays removed', async () => {
      await milk();
      await save(add('Eggs'));
      const second = await save(add('Tea, Rice'));
      there(second.pantry, without('Tea'));
      await pantryStore.saveNow();
      expect(names()).toEqual(['Milk', 'Eggs', 'Rice']);
    });

    it('C23: the second, once relays have sent it back', async () => {
      await milk();
      await save(add('Eggs'));
      const second = await save(add('Tea'));
      fetchPantry.mockResolvedValue(answer(second));
      // Still unsaved when the next one arrives, so a base has to be chosen.
      await save(add('Coffee'));
      there(second.pantry, without('Tea'));
      await pantryStore.saveNow();
      expect(names()).toEqual(['Milk', 'Eggs', 'Coffee']);
    });

    it('C24: the first, so a staple mark in the second stays', async () => {
      await milk();
      const first = await save(add('Eggs'));
      await save(() => pantryStore.toggleStaple(id('Milk')));
      there(first.pantry, plusBread);
      await pantryStore.saveNow();
      expect(names()).toEqual(['Milk', 'Eggs', 'Bread']);
      expect(staples()).toEqual(['Milk']);
    });

    it('C25: the first, however many saves came after it', async () => {
      await milk();
      const first = await save(add('Eggs'));
      const more = 'Tea,Lime,Mint,Basil,Thyme,Sage,Dill,Chives,Cumin,Nutmeg,Saffron'.split(',');
      for (const name of more) await save(add(name));
      there(first.pantry, plusBread);
      await pantryStore.saveNow();
      expect(names()).toEqual(['Milk', 'Eggs', 'Bread', ...more]);
    });

    /** Nothing fails: Eggs is saved, and Bread from another device is picked up. */
    async function breadArrived() {
      await milk();
      const eggs = await save(add('Eggs'), false);
      there(eggs.pantry, plusBread);
      await pantryStore.load();
      expect(names()).toEqual(['Milk', 'Eggs', 'Bread']);
      return get(pantryStore).pantry;
    }

    it('C26: not an old save that worked, so an item removed here stays removed', async () => {
      const confirmed = await breadArrived();
      pantryStore.removeItem(id('Bread'));
      there(confirmed, milkStaple);
      await pantryStore.saveNow();
      expect(names()).toEqual(['Milk', 'Eggs']);
      expect(staples()).toEqual(['Milk']);
    });

    it('C27: not an old save that worked, so an item removed there stays removed', async () => {
      const confirmed = await breadArrived();
      pantryStore.toggleStaple(id('Milk'));
      there(confirmed, without('Bread'));
      await pantryStore.saveNow();
      expect(names()).toEqual(['Milk', 'Eggs']);
      expect(staples()).toEqual(['Milk']);
    });
  });

  it('an account switch during the second check publishes nothing', async () => {
    pantryStore.init();
    await withButter();
    const check = later<pantryService.PantryFetchResult>();
    signPantry.mockImplementationOnce(async (pantry: Pantry) => {
      fetchPantry.mockReturnValueOnce(check.promise);
      return signed(pantry, 150, 'own');
    });
    const saving = pantryStore.saveNow();
    await vi.advanceTimersByTimeAsync(0);
    fetchPantry.mockResolvedValue(loaded(['Tea'], 50));
    mockPubkey.set(BOB);
    check.resolve({ status: 'same' });
    await saving;
    await vi.advanceTimersByTimeAsync(5000);
    expect(publishPantry).not.toHaveBeenCalled();
    expect(names()).toEqual(['Tea']);
    pantryStore.destroy();
  });

  it('warns before closing or reloading only while something is unsaved', async () => {
    const page = new EventTarget();
    vi.stubGlobal('window', page);
    const asks = () => !page.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    try {
      await withButter();
      expect(asks()).toBe(true);
      await pantryStore.saveNow();
      expect(asks()).toBe(false);
      pantryStore.addItems('Tea');
      expect(asks()).toBe(true);
      pantryStore.clear();
      expect(asks()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('tries again when the connection comes back', async () => {
    const page = new EventTarget();
    vi.stubGlobal('window', page);
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
    try {
      pantryStore.init();
      await withButter();
      fetchPantry.mockResolvedValue({ status: 'unavailable' });
      await pantryStore.saveNow();
      fetchPantry.mockResolvedValue(loaded(['Salt', 'Rice'], 100));
      page.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(0);
      expect(published()).toEqual([['Salt', 'Rice', 'Butter']]);
    } finally {
      pantryStore.destroy();
      vi.unstubAllGlobals();
    }
  });
});

describe('switching accounts', () => {
  beforeEach(async () => {
    pantryStore.init();
    await vi.advanceTimersByTimeAsync(0);
    pantryStore.clear();
  });
  afterEach(() => pantryStore.destroy());

  it("does not save one account's pantry to the other", async () => {
    fetchPantry.mockResolvedValueOnce(loaded(['Salt']));
    await pantryStore.load();
    pantryStore.addItems('Butter');
    fetchPantry.mockResolvedValue({ status: 'unavailable' });
    mockPubkey.set(BOB);
    await pantryStore.saveNow();
    await vi.advanceTimersByTimeAsync(5000);
    expect(publishPantry).not.toHaveBeenCalled();
    expect(names()).toEqual([]);
  });

  it('drops a load that was for the last account', async () => {
    const alices = later<pantryService.PantryFetchResult>();
    fetchPantry.mockReturnValueOnce(alices.promise);
    void pantryStore.load();
    await vi.advanceTimersByTimeAsync(0);
    fetchPantry.mockResolvedValue(loaded(['Rice']));
    mockPubkey.set(BOB);
    await vi.advanceTimersByTimeAsync(0);
    alices.resolve(loaded(['Salt']));
    await vi.advanceTimersByTimeAsync(0);
    expect(names()).toEqual(['Rice']);
  });

  it('a save under way for the last account does not touch the new one', async () => {
    fetchPantry.mockResolvedValue(loaded(['Salt']));
    await pantryStore.load();
    const alices = later<NDKEvent>();
    signPantry.mockReturnValueOnce(alices.promise);
    pantryStore.addItems('Butter');
    void pantryStore.saveNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(signPantry).toHaveBeenCalledTimes(1);
    fetchPantry.mockResolvedValue(loaded(['Rice'], 50));
    mockPubkey.set(BOB);
    await vi.advanceTimersByTimeAsync(0);
    alices.resolve(saved(900));
    await vi.advanceTimersByTimeAsync(5000);
    pantryStore.addItems('Beans');
    await pantryStore.saveNow();
    expect(signPantry.mock.calls.at(-1)![1]).toEqual({ pubkey: BOB, after: 50 });
    expect(published()).toEqual([['Rice', 'Beans']]);
    expect(names()).toEqual(['Rice', 'Beans']);
  });
});
