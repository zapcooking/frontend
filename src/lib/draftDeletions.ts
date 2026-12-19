/**
 * Recipe and article drafts the cook deleted that may still be on relays.
 *
 * A deletion is remembered, for the account that made it, until a relay takes
 * it. Until then the relays' copy is hidden, so a sync can't bring it back. It
 * is sent straight away for a draft that was uploaded from here, and otherwise
 * once the relays are found to have it: the id of one that was never uploaded
 * stays here.
 */
import { browser } from '$app/environment';
import { get } from 'svelte/store';
import {
  cancelPendingPublish,
  deleteDraftRemote,
  findRemoteDrafts,
  isDraftSyncAvailable,
  type RemoteDraft
} from '$lib/nip37DraftService';
import { draftOwner, onDraftOwnerChange } from '$lib/draftOwner';
import { readDraftList, saveDraftList } from '$lib/draftStorage';

interface Deletion {
  id: string;
  /** When it was deleted, in ms. */
  at: number;
}
type OnRelays = Pick<RemoteDraft, 'id' | 'draftType' | 'createdAt'>;

const DELETIONS = 'zapcooking_deleted_drafts';
// An uploaded draft expires after 90 days, and then there's nothing left to delete.
const KEEP_MS = 91 * 24 * 60 * 60 * 1000;
// Relays keep whole seconds, and this browser may date an upload slightly ahead.
const SLACK_MS = 5000;
const SIGNING_IN_MS = 5000;
const RETRY_MS = 5 * 60 * 1000;
// Relays that are still connecting, or slow, look as if they have nothing: look
// again. This doesn't involve the signer.
const LOOK_AGAIN_MS = [5000, 30 * 1000, RETRY_MS];
// Each one may ask the cook to approve it. After that, not until the page is opened again.
const MAX_TRIES = 3;

/** The relays took these: the date of each deletion, in ms. A sync may have read them before that. */
const confirmed = new Map<string, number>();
const sending = new Set<string>();
const tries = new Map<string, number>();

const waiting = (owner: string) => readDraftList<Deletion>(DELETIONS, owner);

function remember(owner: string, id: string, at: number | null): void {
  const others = waiting(owner).filter((d) => d.id !== id && d.at > Date.now() - KEEP_MS);
  saveDraftList(DELETIONS, owner, at === null ? others : [...others, { id, at }]);
}

async function send(
  owner: string,
  id: string,
  type: 'recipe' | 'article',
  remoteAt: number
): Promise<void> {
  const key = `${owner}:${id}`;
  if (sending.has(key) || (tries.get(key) ?? 0) >= MAX_TRIES) return;
  sending.add(key);
  tries.set(key, (tries.get(key) ?? 0) + 1);
  try {
    const sentAt = await deleteDraftRemote(id, type, owner, remoteAt);
    if (sentAt) {
      confirmed.set(key, sentAt);
      remember(owner, id, null);
    } else checkIn(RETRY_MS);
  } finally {
    sending.delete(key);
  }
}

/**
 * Delete a draft of the signed-in account from relays, now or when it can be.
 * `remoteAt` is the date of the copy there, if it's known to be there.
 */
export async function deleteFromRelays(
  id: string,
  type: 'recipe' | 'article',
  { uploaded, remoteAt = 0 }: { uploaded: boolean; remoteAt?: number }
): Promise<void> {
  cancelPendingPublish(id);
  const owner = get(draftOwner);
  if (!owner) return;
  tries.delete(`${owner}:${id}`);
  looks = 0;
  remember(owner, id, Math.max(Date.now(), remoteAt));
  if (uploaded && isDraftSyncAvailable()) await send(owner, id, type, remoteAt);
  else checkIn(0);
}

/** The cook went on with a draft they had emptied: keep it after all. */
export function keepDraft(id: string): void {
  const owner = get(draftOwner);
  if (waiting(owner).some((d) => d.id === id)) remember(owner, id, null);
}

/** What relays have for `owner`, without what they deleted. Sends deletions still waiting. */
export function withoutDeleted<T extends OnRelays>(remote: T[], owner: string): T[] {
  const deletions = new Map(waiting(owner).map((d) => [d.id, d.at]));
  return remote.filter((draft) => {
    if (draft.createdAt <= (confirmed.get(`${owner}:${draft.id}`) ?? 0)) return false;
    const at = deletions.get(draft.id);
    if (at === undefined) return true;
    if (draft.createdAt > at + SLACK_MS) {
      // Changed on another device since: that's the one to keep.
      remember(owner, draft.id, null);
      return true;
    }
    void send(owner, draft.id, draft.draftType, draft.createdAt);
    return false;
  });
}

let timer: ReturnType<typeof setTimeout> | null = null;
let looks = 0;

/** Look for the deleted drafts on relays after `ms`, if any are waiting. */
function checkIn(ms: number): void {
  if (!browser || !waiting(get(draftOwner)).length) return;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => void check(), ms);
}

async function check(): Promise<void> {
  timer = null;
  const owner = get(draftOwner);
  if (!waiting(owner).length) return;
  // Still signing in.
  if (!isDraftSyncAvailable()) return checkIn(SIGNING_IN_MS);
  const remote = await findRemoteDrafts(owner);
  // Anything found that can't be sent sets its own time to try again.
  const again = LOOK_AGAIN_MS[looks++];
  if (again) checkIn(again);
  withoutDeleted(remote, owner);
}

// Those left from last time.
onDraftOwnerChange(() => {
  looks = 0;
  checkIn(0);
});
checkIn(0);
