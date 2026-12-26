/** Recipes saved in the browser follow the "hide everywhere" list, and come back on an undo. */
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('$app/environment', () => ({ browser: false, dev: false, building: false }));

import { setHiddenList, setOwnPubkey } from './blockedAccounts';
import { hashOf } from './hiddenList';
import { offlineStorage } from './offlineStorage';

const COOK = 'a'.repeat(64);
const BAD = 'b'.repeat(64);
const [cake, bread, pie] = [`30023:${COOK}:cake`, `30023:${COOK}:bread`, `30023:${BAD}:pie`];
const saved = new Map([cake, bread, pie].map((id) => [id, { id }]));

const answer = (result: unknown) => {
  const request: { result: unknown; onsuccess?: () => void } = { result };
  queueMicrotask(() => request.onsuccess?.());
  return request;
};
const store = {
  get: (id: string) => answer(saved.get(id)),
  getAll: () => answer([...saved.values()])
};
Object.assign(offlineStorage, {
  db: { transaction: () => ({ objectStore: () => store }) },
  ready: async () => {}
});

const nothing = { accounts: [], posts: [], addresses: [] };
afterEach(() => {
  setOwnPubkey('');
  setHiddenList(nothing);
});

it('leaves out a hidden recipe and a hidden account, until it is undone', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const ids = async () => (await offlineStorage.getAllRecipes()).map((r) => r.id);
  const asked = async () => (await offlineStorage.getRecipes([cake, bread, pie])).map((r) => r.id);
  setHiddenList({ ...nothing, accounts: [hashOf(BAD)], addresses: [hashOf(cake)] });
  expect(await ids()).toEqual([bread]);
  expect(await asked()).toEqual([bread]);
  expect(await offlineStorage.getRecipe(cake)).toBeNull();

  // Their own recipes stay in their kitchen.
  setOwnPubkey(BAD);
  expect(await ids()).toEqual([bread, pie]);
  setOwnPubkey('');

  setHiddenList(nothing);
  expect(await ids()).toEqual([cake, bread, pie]);
  expect(await asked()).toEqual([cake, bread, pie]);
});
