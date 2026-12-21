/** The short status that stays in view while scrolling in My Kitchen. */
import type { SaveStatus } from '$lib/stores/unsentChanges';

/** What can be unsaved, in the order it's named. */
export const KITCHEN_KINDS = ['planner', 'grocery', 'pantry'] as const;
export type KitchenKind = (typeof KITCHEN_KINDS)[number];

const NAMES: Record<KitchenKind, string> = {
  planner: 'meal plan',
  grocery: 'grocery list',
  pantry: 'pantry'
};
const KEEP_OPEN = 'Keep Zap Cooking open.';
export const VIEW = 'View';

export interface StatusLine {
  text: string;
  /** Tapping it goes there, to see why. */
  view?: { kind: KitchenKind; id: string };
}

/** What the cook is looking at. `id`: null on the page with every grocery list. */
export type OnPage = { kind: KitchenKind; id: string | null } | null;

/** The kinds that are saving, or were until everything was saved. */
export interface Batch {
  kinds: readonly KitchenKind[];
  saving: boolean;
}
export const NO_BATCH: Batch = { kinds: [], saving: false };

/** Kinds that save at the same time are one batch, so the line doesn't change as each ends. */
export function nextBatch(batch: Batch, all: Record<KitchenKind, SaveStatus>): Batch {
  const now = KITCHEN_KINDS.filter((kind) => all[kind].saving.length);
  if (!now.length) return { ...batch, saving: false };
  const kinds = KITCHEN_KINDS.filter(
    (kind) => now.includes(kind) || (batch.saving && batch.kinds.includes(kind))
  );
  return { kinds, saving: true };
}

/**
 * The one line to show, or null. A failure comes first, since it needs the cook,
 * unless its full notice is already on screen (`noticeOnScreen`).
 */
export function statusLine(
  all: Record<KitchenKind, SaveStatus>,
  batch: Batch,
  page: OnPage,
  noticeOnScreen: boolean
): StatusLine | null {
  const isHere = (kind: KitchenKind, ids: string[]) =>
    page?.kind === kind && page.id !== null && ids.includes(page.id);
  const named = (kind: KitchenKind, rest: string) =>
    `${NAMES[kind][0].toUpperCase()}${NAMES[kind].slice(1)} ${rest}`;

  const failed = KITCHEN_KINDS.filter((kind) => all[kind].failed.length);
  if (failed.length) {
    const here = failed.find((kind) => isHere(kind, all[kind].failed));
    const isShown = here ?? (page?.id === null && failed.includes(page.kind));
    if (isShown && noticeOnScreen) return null;
    if (here) return { text: 'Not saved yet.', view: { kind: here, id: page!.id! } };
    const [kind] = failed;
    return { text: named(kind, 'not saved yet.'), view: { kind, id: all[kind].failed[0] } };
  }

  const [kind, another] = batch.kinds;
  if (batch.saving) {
    if (another) return { text: `Saving changes… ${KEEP_OPEN}` };
    const where = isHere(kind, all[kind].saving) ? 'Saving…' : `Saving ${NAMES[kind]}…`;
    return { text: `${where} ${KEEP_OPEN}` };
  }
  const saved = KITCHEN_KINDS.find((k) => all[k].saved);
  if (!saved) return null;
  if (another) return { text: 'Changes saved' };
  return { text: isHere(saved, [all[saved].saved!]) ? 'Saved' : named(saved, 'saved') };
}
