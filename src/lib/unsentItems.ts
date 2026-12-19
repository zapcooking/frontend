/**
 * What the publish queue still holds, as the cook sees it: which items show in
 * My Kitchen › Scheduled, what each one says, and where its button goes.
 */
import type { PendingPublish } from './publishQueue';
import type { ScheduledItem } from './scheduleClient';
import { parseCoordinate } from './coordinate';
import { coordinateHref, eventIdPath } from './utils/eventUrl';

/** How long after Post was pressed the queue keeps trying. */
export const KEEP_TRYING_MS = 24 * 60 * 60 * 1000;

export const SCHEDULED_PATH = '/my-kitchen/scheduled';
export const QUEUED_COPY = "Not sent yet. We'll try again while zap.cooking is open.";
export const ALREADY_SENT_COPY = 'This post was already sent';

const RECIPE_KINDS = new Set([30023, 35000]);

/** Recipes have a draft to go back to, so their queue keeps its own, shorter rules. */
export function isRecipe(item: PendingPublish): boolean {
  return RECIPE_KINDS.has(item.eventData.kind);
}

export function isWaiting(item: PendingPublish): boolean {
  return item.status === 'pending' || item.status === 'retrying';
}

/** Anything signing out would lose. A recipe that has given up is still a draft. */
export function isUnsent(item: PendingPublish): boolean {
  return isRecipe(item) ? isWaiting(item) : item.status !== 'success';
}

export type UnsentType = 'post' | 'vote' | 'packDeletion';

export function unsentType(item: PendingPublish): UnsentType {
  if (item.eventData.kind === 1018) return 'vote';
  if (item.eventData.kind === 5) return 'packDeletion';
  return 'post';
}

const tagValue = (item: PendingPublish, name: string) =>
  item.eventData.tags.find((t) => t[0] === name)?.[1];

/** The poll a vote is for. */
export function votePollId(item: PendingPublish): string | null {
  return unsentType(item) === 'vote' ? (tagValue(item, 'e') ?? null) : null;
}

/** The options a vote chose. */
export function voteOptions(item: PendingPublish): string[] {
  return item.eventData.tags.filter((t) => t[0] === 'response' && t[1]).map((t) => t[1]);
}

/** The pack a deletion is for, as `kind:pubkey:d`. */
export function deletedPack(item: PendingPublish): string | null {
  return unsentType(item) === 'packDeletion' ? (tagValue(item, 'a') ?? null) : null;
}

/** Where "Open poll" or "Open pack" goes. */
export function unsentLink(item: PendingPublish): string | null {
  const poll = votePollId(item);
  if (poll) return eventIdPath(poll);
  const pack = parseCoordinate(deletedPack(item));
  return pack ? coordinateHref(pack) : null;
}

export function unsentExplanation(item: PendingPublish): string {
  if (isWaiting(item)) return 'Waiting to send';
  switch (unsentType(item)) {
    case 'vote':
      return "We couldn't confirm that your vote was sent. If the poll is still open, you can vote again.";
    case 'packDeletion':
      return "We couldn't confirm that this pack was deleted. Other people may still see it.";
    default:
      return "We couldn't confirm that this post was sent.";
  }
}

/** Said once, when the queue stops trying. */
export function stoppedCopy(items: PendingPublish[]): string {
  if (items.length > 1) {
    return `We couldn't confirm that ${items.length} items were sent. They're saved in Scheduled.`;
  }
  switch (unsentType(items[0])) {
    case 'vote':
      return "We couldn't confirm that your vote was sent. It's saved in Scheduled.";
    case 'packDeletion':
      return "We couldn't confirm that your pack was deleted. It's saved in Scheduled.";
    default:
      return "We couldn't confirm that your post was sent. It's saved in Scheduled.";
  }
}

export function removeQuestion(item: PendingPublish): string {
  return isWaiting(item)
    ? "Remove this? We'll stop trying to send it, and it will be deleted from this device."
    : 'Remove this? It will be deleted from this device.';
}

export function signOutCopy(count: number): string {
  return count === 1
    ? 'You have 1 unsent item. Signing out deletes it from this device.'
    : `You have ${count} unsent items. Signing out deletes them from this device.`;
}

export function accountChangedCopy(count: number): string {
  return count === 1
    ? 'The account changed, so 1 unsent item from the other account was deleted from this device.'
    : `The account changed, so ${count} unsent items from the other account were deleted from this device.`;
}

/** In the shape the Scheduled page previews, and puts back in the composer. */
export function asScheduledItem(item: PendingPublish): ScheduledItem {
  const { kind, content, tags, created_at } = item.eventData;
  return {
    id: item.id,
    status: 'failed',
    publishAt: created_at,
    event: { id: '', sig: '', pubkey: item.pubkey ?? '', kind, content, tags, created_at },
    relayMode: item.relayMode,
    relays: [],
    attempts: item.retryCount,
    lastError: item.lastError,
    sentAt: null
  };
}
