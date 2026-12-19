import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { writable, get } from 'svelte/store';
import type { NDKEvent } from '@nostr-dev-kit/ndk';
import { createEmptyPantry, type Pantry } from '$lib/pantry/schema';

vi.mock('$app/environment', () => ({ browser: true }));

vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { userPublickey: writable('a'.repeat(64)) };
});

vi.mock('$lib/services/pantryService', () => ({
  fetchPantry: vi.fn(),
  savePantry: vi.fn()
}));

import { userPublickey } from '$lib/nostr';
import * as pantryService from '$lib/services/pantryService';
import { pantryStore } from './pantryStore';

const mockPubkey = userPublickey as unknown as ReturnType<typeof writable<string>>;
const fetchPantry = vi.mocked(pantryService.fetchPantry);
const savePantry = vi.mocked(pantryService.savePantry);

const ALICE = 'a'.repeat(64);
const BOB = 'b'.repeat(64);
/** A saved or loaded record. The date is in seconds. */
const saved = (created_at = 100) => ({ created_at }) as NDKEvent;
const stubEvent = saved();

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
const published = () =>
  savePantry.mock.calls.map(([pantry]: [Pantry, ...unknown[]]) => pantry.items.map((i) => i.name));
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
  savePantry.mockReset().mockResolvedValue(stubEvent);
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
    expect(savePantry).toHaveBeenCalledTimes(1);

    const saved = savePantry.mock.calls[0][0];
    fetchPantry.mockResolvedValue({
      status: 'ok',
      pantry: saved,
      readOnly: false,
      event: stubEvent,
      encryptionMethod: 'nip44'
    });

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
      event: stubEvent,
      encryptionMethod: 'nip44'
    });
    await pantryStore.load();
    expect(pantryStore.addItems('Eggs')).toEqual([]);
    expect(get(pantryStore).pantry.items).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(savePantry).not.toHaveBeenCalled();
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
    expect(savePantry).not.toHaveBeenCalled();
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
      expect(savePantry).not.toHaveBeenCalled();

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
      expect(savePantry).not.toHaveBeenCalled();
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
    expect(savePantry).not.toHaveBeenCalled();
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
    expect(savePantry).not.toHaveBeenCalled();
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
    expect(savePantry).not.toHaveBeenCalled();
  });

  it('an edit just before leaving is saved once', async () => {
    fetchPantry.mockResolvedValue(loaded(['Salt'], 500));
    await pantryStore.load();
    pantryStore.addItems('Butter');
    await pantryStore.saveNow();
    await pantryStore.saveNow();
    await vi.advanceTimersByTimeAsync(5000);
    expect(published()).toEqual([['Salt', 'Butter']]);
    expect(savePantry.mock.calls[0][1]).toEqual({ pubkey: ALICE, after: 500 });
  });

  it('an edit made while another save is under way is saved too', async () => {
    await pantryStore.load();
    const first = later<NDKEvent>();
    savePantry.mockReturnValueOnce(first.promise);
    pantryStore.addItems('Salt');
    const leaving = pantryStore.saveNow();
    pantryStore.addItems('Butter');
    const leavingAgain = pantryStore.saveNow();
    first.resolve(saved(700));
    await Promise.all([leaving, leavingAgain]);
    expect(published()).toEqual([['Salt'], ['Salt', 'Butter']]);
    expect(savePantry.mock.calls[1][1]).toEqual({ pubkey: ALICE, after: 700 });
  });

  it('a failed save is tried again on leaving', async () => {
    await pantryStore.load();
    savePantry.mockRejectedValueOnce(new Error('relays refused'));
    pantryStore.addItems('Salt');
    await vi.advanceTimersByTimeAsync(2000);
    expect(get(pantryStore).error).toBe('relays refused');
    await pantryStore.saveNow();
    expect(published()).toEqual([['Salt'], ['Salt']]);
    expect(get(pantryStore).error).toBeNull();
  });

  it('a refresh saves the edit first, and an older answer does not undo it', async () => {
    fetchPantry.mockResolvedValue(loaded(['Salt'], 500));
    await pantryStore.load();
    savePantry.mockResolvedValue(saved(600));
    pantryStore.addItems('Butter');
    await pantryStore.refresh();
    expect(published()).toEqual([['Salt', 'Butter']]);
    expect(names()).toEqual(['Salt', 'Butter']);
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
    expect(savePantry).not.toHaveBeenCalled();
    expect(names()).toEqual([]);
  });

  it('drops a load that was for the last account', async () => {
    const alices = later<pantryService.PantryFetchResult>();
    fetchPantry.mockReturnValueOnce(alices.promise);
    void pantryStore.load();
    fetchPantry.mockResolvedValue(loaded(['Rice']));
    mockPubkey.set(BOB);
    await vi.advanceTimersByTimeAsync(0);
    alices.resolve(loaded(['Salt']));
    await vi.advanceTimersByTimeAsync(0);
    expect(names()).toEqual(['Rice']);
  });

  it('a save under way for the last account does not touch the new one', async () => {
    fetchPantry.mockResolvedValueOnce(loaded(['Salt']));
    await pantryStore.load();
    const alices = later<NDKEvent>();
    savePantry.mockReturnValueOnce(alices.promise);
    pantryStore.addItems('Butter');
    void pantryStore.saveNow();
    fetchPantry.mockResolvedValue(loaded(['Rice'], 50));
    mockPubkey.set(BOB);
    await vi.advanceTimersByTimeAsync(0);
    alices.resolve(saved(900));
    await vi.advanceTimersByTimeAsync(5000);
    pantryStore.addItems('Beans');
    await pantryStore.saveNow();
    expect(savePantry).toHaveBeenLastCalledWith(get(pantryStore).pantry, {
      pubkey: BOB,
      after: 50
    });
    expect(names()).toEqual(['Rice', 'Beans']);
  });
});
