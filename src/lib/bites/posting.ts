/**
 * Posting a Bite while its creator does something else in the app. What can go
 * wrong and be retried is in ./post; this keeps it going and says where it is.
 *
 * Closing the page or changing account stops it. The draft stays until a relay
 * confirms the Bite.
 */
import { get } from 'svelte/store';
import { ndk } from '$lib/nostr';
import { draftOwner, onDraftOwnerChange } from '$lib/draftOwner';
import { KIND_ADDRESSABLE_SHORT, dTagOf } from '$lib/nip71';
import type { NostrEvent } from '$lib/relayCollect';
import { signAs } from '$lib/signAs';
import { biteDeleted, bitePosting, savedBiteDraft, type BitePosting } from './composerStore';
import { isBlank, saveBiteDraft, type BiteDraft } from './draft';
import { postBite } from './post';
import { uploadBite, uploadPoster, type ReadyVideo } from './upload';

const ERRORS = {
  upload: "Your video didn't upload. Try again.",
  publish: "Your video is uploaded, but your Bite wasn't published. Try again."
};
/** Still here this long after the page said it was going: it didn't go. */
const STAYED_MS = 3000;

let stop = new AbortController();
/** What's needed to try again. */
let last: { owner: string; draft: BiteDraft; clip: ReadyVideo | null } | null = null;
/** One that was stopped may still be winding down. */
let winding: Promise<unknown> = Promise.resolve();

/** Save it, and say whether this account has a Bite to finish. */
export function keepDraft(owner: string, draft: BiteDraft | null): boolean {
  const saved = saveBiteDraft(owner, draft);
  if (get(draftOwner) === owner) savedBiteDraft.set(!!draft && !isBlank(draft));
  return saved;
}

export function showLive(event: NostrEvent, saved: string[], title: string) {
  last = null;
  bitePosting.set({ phase: 'live', event, saved, title });
}

export async function startPosting(
  owner: string,
  draft: BiteDraft,
  clip: ReadyVideo | null,
  title: string
): Promise<void> {
  stop.abort();
  const mine = (stop = new AbortController());
  const { signal } = mine;
  const nostr = get(ndk);
  const current = () => stop === mine;
  const show = (posting: BitePosting) => {
    if (current() && !signal.aborted) bitePosting.set(posting);
  };
  let leaving = false;
  const leave = () => {
    leaving = true;
    mine.abort();
  };
  last = { owner, draft, clip };
  show(draft.video ? { phase: 'publishing' } : { phase: 'uploading', progress: 0 });
  window.addEventListener('beforeunload', leave);
  window.addEventListener('pagehide', leave);

  const before = winding;
  const run = (async () => {
    await before.catch(() => {});
    if (signal.aborted) return { status: 'stopped' as const };
    return postBite(draft, {
      upload: () => {
        if (!clip) throw new Error('there is no video');
        const onProgress = (progress: number) => show({ phase: 'uploading', progress });
        return uploadBite(nostr, clip, { signal, onProgress });
      },
      poster: () => (clip ? uploadPoster(nostr, clip.file, signal) : Promise.resolve(undefined)),
      sign: (template) => signAs(owner, nostr.signer, template),
      save: (next) => {
        // Opened again since: what's on the screen there is the draft now.
        if (!current()) return;
        draft = next;
        last = { owner, draft, clip };
        keepDraft(owner, next);
      },
      stopped: () => signal.aborted || get(draftOwner) !== owner,
      onPublishing: () => show({ phase: 'publishing' })
    });
  })();
  winding = run;

  const result = await run;
  window.removeEventListener('beforeunload', leave);
  window.removeEventListener('pagehide', leave);
  if (!current()) return;
  if (result?.status === 'live') {
    keepDraft(owner, null);
    if (get(draftOwner) === owner) showLive(result.event, result.saved, title);
    return;
  }
  const failed = () =>
    bitePosting.set({
      phase: 'failed',
      title,
      error: draft.video ? ERRORS.publish : ERRORS.upload
    });
  if (!signal.aborted) {
    if (result) failed();
    return;
  }
  // A link to another app also says the page is going. Never carry on by itself:
  // the page may only be slow to leave.
  if (leaving)
    setTimeout(() => {
      if (current() && get(draftOwner) === owner) failed();
    }, STAYED_MS);
}

export function tryAgain(title: string) {
  if (last && last.owner === get(draftOwner))
    void startPosting(last.owner, last.draft, last.clip, title);
}

/** Stop it and keep the draft. Too late once it's being published. */
export function cancelPosting() {
  if (get(bitePosting)?.phase !== 'uploading') return;
  stop.abort();
  bitePosting.set(null);
}

/** The draft is being opened: from here on it's the composer's. */
export function releaseDraft() {
  stop.abort();
  stop = new AbortController();
  last = null;
  bitePosting.set(null);
}

// Deleted: nothing here may send it again, or say it's live. What's left of its
// draft is the delete dialog's to decide.
biteDeleted.subscribe((gone) => {
  if (!gone) return;
  const posting = get(bitePosting);
  const d = posting?.phase === 'live' ? dTagOf(posting.event.tags) : last?.draft.d;
  const owner = posting?.phase === 'live' ? posting.event.pubkey : last?.owner;
  const same = (e: NostrEvent) => e.kind === KIND_ADDRESSABLE_SHORT && dTagOf(e.tags) === d;
  if (d && owner === gone.owner && gone.events.some(same)) releaseDraft();
});

onDraftOwnerChange((from) => {
  if (!from) return;
  stop.abort();
  last = null;
  bitePosting.set(null);
});
