/** Connects Dinner changes to the real stores, relays and account. */
import { get } from 'svelte/store';
import type { AskAgain } from '$lib/askAgain';
import { userPublickey } from '$lib/nostr';
import { fromSnapshot, toSnapshot } from '$lib/grocery/snapshot';
import { groceryStore } from '$lib/stores/groceryStore';
import { pantryInitialized, pantryItems, pantryStore } from '$lib/stores/pantryStore';
import { plannerStore } from '$lib/stores/plannerStore';
import {
  readCurrentGroceryList,
  readCurrentGroceryLists,
  saveGroceryList
} from '$lib/services/groceryService';
import {
  checkMealPlan,
  publishMealPlan,
  readCurrentMealPlan,
  signMealPlan
} from '$lib/services/plannerService';
import { createSilentRelays } from '$lib/services/silentRelays';
import type { DinnerChangeDeps } from './save';

/** Approvals waiting in this tab, for browsers without `navigator.locks`. */
const queues = new Map<string, Promise<unknown>>();

async function exclusive<T>(name: string, run: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return (await navigator.locks.request(name, run)) as T;
  }
  const turn = (queues.get(name) ?? Promise.resolve()).then(run, run);
  queues.set(name, turn);
  return turn;
}

/** `again`: the cook tapped Try again, so their signer may be asked again. */
export function dinnerChangeDeps(again?: AskAgain): DinnerChangeDeps {
  return {
    account: () => get(userPublickey) || '',
    settleSync: () => groceryStore.settleSync(),
    settlePlan: (weekId) => plannerStore.settle(weekId),
    settleList: (listId) => groceryStore.settle(listId),
    hasUnsavedEdit: (weekId, listId) =>
      plannerStore.hasUnsavedEdit(weekId) ||
      (listId !== null && groceryStore.hasUnsavedEdit(listId)),
    readPlan: (weekId) => readCurrentMealPlan(weekId, again),
    readList: (listId) => readCurrentGroceryList(listId, again),
    async readLists() {
      const read = await readCurrentGroceryLists(again);
      // So the store knows which are locked, and whether to offer to continue.
      if (read?.locked) await groceryStore.load(again && { again });
      return read;
    },
    continuesWithoutLocked: (weekId) => groceryStore.continuesWithoutLocked('dinner', weekId),
    knownPlanVersion: (weekId) => plannerStore.knownVersion(weekId),
    knownListVersion: (listId) => groceryStore.knownVersion(listId),
    knownListId: (weekId) => groceryStore.findListForWeek(weekId)?.id ?? null,
    async savePlan(plan, after, pubkey) {
      const event = await signMealPlan(plan, { after, pubkey });
      // A signer can take minutes, and the week may have been saved somewhere else since.
      const versions = { have: { at: after, id: '' }, known: 0, seenDeletion: 0 };
      const check = await checkMealPlan(plan.week, versions, createSilentRelays(), again);
      if (check.status !== 'same') throw new Error('The week may have a newer version');
      await publishMealPlan(event, pubkey);
      return event.created_at ?? after + 1;
    },
    async saveList(list, after, pubkey) {
      const event = await saveGroceryList(list, { after, pubkey });
      return event.created_at ?? after + 1;
    },
    adoptPlan: (weekId, plan, createdAt) => plannerStore.adopt(weekId, plan, createdAt),
    adoptList: (list, createdAt) => groceryStore.adopt(list, createdAt),
    toSnapshot,
    fromSnapshot,
    async pantry() {
      if (!get(pantryInitialized)) await pantryStore.load();
      return get(pantryItems);
    },
    exclusive
  };
}
