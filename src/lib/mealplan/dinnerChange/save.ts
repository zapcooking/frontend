/**
 * Dinner changes: reading the latest week and list, and saving an approval.
 *
 * Order matters here, because a mistake could overwrite a meal plan or a
 * grocery list that changed on another device:
 * 1. finish this device's pending edits;
 * 2. read the week and the list again from relays. No clear answer means
 *    nothing is saved; it never means "empty";
 * 3. compare with what the cook reviewed. If it would come out differently,
 *    nothing is saved and the new review is returned;
 * 4. save the dinner, starting from the week just read;
 * 5. then save the groceries, once, starting from the list just read.
 *
 * Every attempt runs all of it again, so a retry, a double tap or a second
 * tab ends in the same state as approving once.
 */
import type { CurrentMealPlan } from '$lib/services/plannerService';
import type { CurrentGroceryList, GroceryList } from '$lib/services/groceryService';
import { weekDisplayRange } from '../week';
import type { MealPlan, MealPlanDayKey, MealSlot } from '../schema';
import {
  alreadyApplied,
  applyReview,
  buildReview,
  newDinnerSlot,
  planWithDinner,
  sameDinner,
  sameRows,
  withPlannedUnresolved,
  type DinnerReview,
  type NewDinner,
  type PantryRows
} from './review';
import type { SnapshotList } from '$lib/grocery/requirements';

export interface DinnerChangeDeps {
  /** The signed-in account now. */
  account(): string;
  /** Waits for earlier planner edits to reach the grocery lists. */
  settleSync(): Promise<void>;
  /** Saves this device's pending edits. False when one still isn't saved. */
  settlePlan(weekId: string): Promise<boolean>;
  settleList(listId: string): Promise<boolean>;
  hasUnsavedEdit(weekId: string, listId: string | null): boolean;
  readPlan(weekId: string): Promise<CurrentMealPlan>;
  /** Null: couldn't be confirmed. */
  readList(listId: string): Promise<CurrentGroceryList | null>;
  readLists(): Promise<{ lists: CurrentGroceryList[]; locked: number } | null>;
  /** The newest version this device has seen: an older answer is out of date. */
  knownPlanVersion(weekId: string): number;
  knownListVersion(listId: string): number;
  /** The week's list as this device knows it. */
  knownListId(weekId: string): string | null;
  /** Both resolve to the saved event's date, and reject when no relay took it. */
  savePlan(plan: MealPlan, after: number, account: string): Promise<number>;
  saveList(list: GroceryList, after: number, account: string): Promise<number>;
  /** `over`: the version it was saved over, if it was saved just now. */
  adoptPlan(
    weekId: string,
    plan: MealPlan,
    createdAt: number,
    over?: { plan: MealPlan; at: number }
  ): void;
  adoptList(list: GroceryList, createdAt: number, over?: { list: GroceryList; at: number }): void;
  toSnapshot(list: GroceryList): SnapshotList;
  /** The cook chose to change this week's dinners without a locked list. */
  continuesWithoutLocked(weekId: string): boolean;
  fromSnapshot(snapshot: SnapshotList, previous: GroceryList): GroceryList;
  pantry(): Promise<PantryRows>;
  /** Runs one approval at a time across tabs. */
  exclusive<T>(name: string, run: () => Promise<T>): Promise<T>;
}

export interface Latest {
  plan: MealPlan;
  planVersion: number;
  list: GroceryList | null;
  listVersion: number;
  /** No list was found, but one that couldn't be unlocked may be it. */
  listLocked: boolean;
}

export function listForWeek(
  lists: readonly GroceryList[],
  weekId: string
): GroceryList | undefined {
  return (
    lists.find((l) => l.sourceWeekId === weekId) ??
    lists.find((l) => l.title === `Groceries — ${weekDisplayRange(weekId)}`)
  );
}

/**
 * The week and its grocery list as relays have them now, or null when that
 * can't be confirmed. `listId` is the list the review was made from: if it
 * can't be found again, that's not confirmed either. 'locked' when a list
 * that couldn't be unlocked may be this week's.
 */
export async function readLatest(
  deps: DinnerChangeDeps,
  weekId: string,
  listId: string | null
): Promise<Latest | 'locked' | null> {
  await deps.settleSync();
  const id = listId ?? deps.knownListId(weekId);
  const settled = await Promise.all([deps.settlePlan(weekId), id ? deps.settleList(id) : true]);
  if (settled.includes(false)) return null;

  const [week, byId] = await Promise.all([
    deps.readPlan(weekId),
    id ? deps.readList(id) : Promise.resolve(null)
  ]);
  if (week.status !== 'ok' || week.createdAt < deps.knownPlanVersion(weekId)) return null;

  let current = byId;
  let listLocked = false;
  if (!current) {
    if (listId) return null;
    const all = await deps.readLists();
    if (!all) return null;
    const found = listForWeek(
      all.lists.map((l) => l.list),
      weekId
    );
    current = all.lists.find((l) => l.list === found) ?? null;
    listLocked = !current && all.locked > 0;
    if (listLocked && !deps.continuesWithoutLocked(weekId)) return 'locked';
  }
  if (current && current.createdAt < deps.knownListVersion(current.list.id)) return null;
  if (deps.hasUnsavedEdit(weekId, current?.list.id ?? null)) return null;
  return {
    plan: week.plan,
    planVersion: week.createdAt,
    list: current?.list ?? null,
    listVersion: current?.createdAt ?? 0,
    listLocked
  };
}

export interface DinnerChoice {
  weekId: string;
  day: MealPlanDayKey;
  next: NewDinner;
  planned: number | null;
}

async function reviewLatest(
  deps: DinnerChangeDeps,
  latest: Latest,
  choice: DinnerChoice,
  replaced: MealSlot | null
): Promise<DinnerReview> {
  return buildReview({
    ...choice,
    plan: latest.plan,
    list: latest.list ? deps.toSnapshot(latest.list) : null,
    listLocked: latest.listLocked,
    replaced,
    pantry: await deps.pantry()
  });
}

/** The review to show first. Null when the current versions can't be confirmed. See `readLatest`. */
export async function openReview(
  deps: DinnerChangeDeps,
  choice: DinnerChoice
): Promise<DinnerReview | 'locked' | null> {
  const latest = await readLatest(deps, choice.weekId, null);
  if (!latest || latest === 'locked') return latest;
  return reviewLatest(deps, latest, choice, dinnerOf(latest.plan, choice.day));
}

function dinnerOf(plan: MealPlan, day: MealPlanDayKey): MealSlot | null {
  return plan.days[day]?.slots?.dinner ?? null;
}

export type ApprovalResult =
  /** `groceries`: how many rows were approved. */
  | { status: 'saved'; groceries: number; listId: string | null }
  | { status: 'unconfirmed' }
  | { status: 'changed'; review: DinnerReview }
  /** Checked: the old dinner, or the old groceries, are still there. */
  | { status: 'dinner-not-saved' }
  | { status: 'groceries-not-saved' }
  /** The save may have worked: relays couldn't be read again to find out. */
  | { status: 'dinner-unconfirmed' }
  | { status: 'groceries-unconfirmed' }
  /** Another account is signed in now: nothing more is saved. */
  | { status: 'account-changed' };

export interface Approval {
  account: string;
  choice: DinnerChoice;
  review: DinnerReview;
  /** Keys of the rows that are on. Empty: change the dinner only. */
  on: ReadonlySet<string>;
  /** Called once the new dinner is known to be saved. */
  onDinnerSaved?: () => void;
}

export function approve(deps: DinnerChangeDeps, approval: Approval): Promise<ApprovalResult> {
  const { account, choice } = approval;
  return deps.exclusive(`zc-dinner-change:${account}:${choice.weekId}`, () =>
    approveOnce(deps, approval)
  );
}

async function approveOnce(
  deps: DinnerChangeDeps,
  { account, choice, review, on, onDinnerSaved }: Approval
): Promise<ApprovalResult> {
  const { weekId, day, next } = choice;
  const switched = () => deps.account() !== account;
  if (switched()) return { status: 'account-changed' };

  const latest = await readLatest(deps, weekId, review.listId);
  if (switched()) return { status: 'account-changed' };
  if (!latest || latest === 'locked') return { status: 'unconfirmed' };

  const dinner = dinnerOf(latest.plan, day);
  // Already there: an earlier attempt worked after all, or another tab did it.
  const dinnerSaved = sameDinner(dinner, newDinnerSlot(next));
  if (!dinnerSaved && !sameDinner(dinner, review.replaced)) {
    return { status: 'changed', review: await reviewLatest(deps, latest, choice, dinner) };
  }

  const saved: ApprovalResult = { status: 'saved', groceries: on.size, listId: review.listId };
  const snapshot = latest.list ? deps.toSnapshot(latest.list) : null;
  const applied = dinnerSaved && alreadyApplied(snapshot, review, on);
  const now = await reviewLatest(deps, latest, choice, review.replaced);
  if (!applied && !sameRows(now, review)) return { status: 'changed', review: now };
  if (switched()) return { status: 'account-changed' };

  if (dinnerSaved) {
    deps.adoptPlan(weekId, latest.plan, latest.planVersion);
  } else {
    const plan = planWithDinner(latest.plan, day, next);
    try {
      const createdAt = await deps.savePlan(plan, latest.planVersion, account);
      if (switched()) return { status: 'account-changed' };
      deps.adoptPlan(weekId, plan, createdAt, { plan: latest.plan, at: latest.planVersion });
    } catch (err) {
      console.error('[Dinner changes] Saving the dinner failed', err);
      if (switched()) return { status: 'account-changed' };
      // A relay may have taken it without its answer reaching us.
      const check = await deps.readPlan(weekId);
      if (switched()) return { status: 'account-changed' };
      if (check.status !== 'ok' || check.createdAt < latest.planVersion) {
        return { status: 'dinner-unconfirmed' };
      }
      const found = dinnerOf(check.plan, day);
      if (!sameDinner(found, newDinnerSlot(next))) {
        // Any other dinner came from somewhere else, perhaps after this save.
        return { status: sameDinner(found, dinner) ? 'dinner-not-saved' : 'dinner-unconfirmed' };
      }
      deps.adoptPlan(weekId, check.plan, check.createdAt);
    }
  }
  onDinnerSaved?.();

  if (!latest.list || !snapshot) return saved;
  const changed = applied ? null : applyReview(snapshot, now, on);
  if (!changed) {
    deps.adoptList(latest.list, latest.listVersion);
    return saved;
  }
  const list = deps.fromSnapshot(
    withPlannedUnresolved(changed, planWithDinner(latest.plan, day, next)),
    latest.list
  );
  try {
    const createdAt = await deps.saveList(list, latest.listVersion, account);
    if (switched()) return { status: 'account-changed' };
    deps.adoptList(list, createdAt, { list: latest.list, at: latest.listVersion });
  } catch (err) {
    console.error('[Dinner changes] Saving the groceries failed', err);
    if (switched()) return { status: 'account-changed' };
    const check = await deps.readList(list.id);
    if (switched()) return { status: 'account-changed' };
    if (!check || check.createdAt < latest.listVersion) {
      return { status: 'groceries-unconfirmed' };
    }
    if (!alreadyApplied(deps.toSnapshot(check.list), review, on)) {
      return { status: 'groceries-not-saved' };
    }
    deps.adoptList(check.list, check.createdAt);
  }
  return saved;
}
