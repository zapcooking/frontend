/**
 * What deleting a Bite takes besides the request itself (eventDeletion.ts): its
 * creator's other posts of the same video, which would otherwise take its place
 * in the feed, its saved draft, and not showing it again by its link.
 */
import { verifyEvent } from 'nostr-tools';
import { KIND_ADDRESSABLE_SHORT, KIND_VIDEO_SHORT, dTagOf } from '$lib/nip71';
import type { DeletionRelays } from '$lib/eventDeletion';
import { collect, type Filter, type NostrEvent } from '$lib/relayCollect';
import { newBiteDraft, type BiteDraft } from './draft';
import { isUpToDate } from './event';
import { BITE_SOURCES, GRACE_MS } from './feed';
import { BITE_PUBLISH_RELAYS } from './post';
import { clipKey, isDeletedBy, isSameVideo } from './rules';

const LOOK_MS = 4000;
const ANSWER_MS = 8000;
const MAX_POSTS = 200;

/** Anyone can put relays in a link, so only this many are used. */
export const MAX_OTHER_RELAYS = 3;

/** Every relay Bites reads, and up to three others this clip was seen on. */
const relaysFor = (seenOn: string[]) => {
  const ours = BITE_SOURCES.map((s) => s.url);
  const others = seenOn
    .filter((r) => r.startsWith('wss://'))
    .map((r) => r.replace(/\/+$/, ''))
    .filter((r) => !ours.includes(r));
  return [...ours, ...[...new Set(others)].slice(0, MAX_OTHER_RELAYS)];
};

const isGenuine = (event: NostrEvent) => {
  try {
    return verifyEvent({ ...event });
  } catch {
    return false;
  }
};

// ── What to delete ───────────────────────────────────────────────

export interface Doomed {
  /** Every version of the clip and of the same creator's other posts of its video. */
  events: NostrEvent[];
  /** How many other posts that is. */
  others: number;
}

/** Looks for 4 seconds at most. Whatever isn't found by then isn't named. */
export async function findCopies(
  clip: NostrEvent,
  seenOn: string[] = [],
  ask: typeof collect = collect
): Promise<Doomed> {
  const { pubkey } = clip;
  const subs: Record<string, Filter> = {
    posts: {
      kinds: [KIND_VIDEO_SHORT, KIND_ADDRESSABLE_SHORT],
      authors: [pubkey],
      limit: MAX_POSTS
    }
  };
  if (clip.kind === KIND_ADDRESSABLE_SHORT)
    subs.versions = { kinds: [clip.kind], authors: [pubkey], '#d': [dTagOf(clip.tags)] };

  const found = new Map([[clip.id, clip]]);
  await Promise.all(
    relaysFor(seenOn).map(async (url) => {
      const { events } = await ask(url, subs, { timeoutMs: LOOK_MS });
      for (const e of Object.values(events).flat())
        if (
          !found.has(e.id) &&
          e.pubkey === pubkey &&
          (e.kind === KIND_VIDEO_SHORT || e.kind === KIND_ADDRESSABLE_SHORT) &&
          isGenuine(e)
        )
          found.set(e.id, e);
    })
  ).catch(() => {});

  const all = [...found.values()];
  const key = clipKey(clip);
  const versions = all.filter((e) => clipKey(e) === key);
  const keys = new Set([key]);
  for (const e of all) if (versions.some((v) => isSameVideo(v, e))) keys.add(clipKey(e));
  return { events: all.filter((e) => keys.has(clipKey(e))), others: keys.size - 1 };
}

/** Every relay Bites reads is asked; one we publish to has to confirm. */
export const deletionRelays = (seenOn: string[]): DeletionRelays => ({
  confirm: BITE_PUBLISH_RELAYS,
  also: relaysFor(seenOn)
});

/**
 * The saved draft, after its Bite was deleted. It can outlive a live Bite when a
 * relay's answer was lost, and sending it again would bring the Bite back.
 * Changes made since it was signed become a new Bite.
 */
export function draftAfter({ events }: Doomed, draft: BiteDraft | null): BiteDraft | null {
  if (!draft) return null;
  const gone = events.some((e) => e.kind === KIND_ADDRESSABLE_SHORT && dTagOf(e.tags) === draft.d);
  if (!gone) return draft;
  return isUpToDate(draft) ? null : { ...draft, d: newBiteDraft().d, signed: null };
}

// ── Was it deleted? ──────────────────────────────────────────────

/**
 * Ask for the creator's deletion of this clip. `onDeleted` is called as soon as
 * a genuine one arrives, however late. Resolves when the clip can be shown in
 * the meantime: every relay has answered, or one has and the rest got a moment.
 */
export function watchForDeletion(
  clip: NostrEvent,
  seenOn: string[],
  onDeleted: () => void,
  { ask = collect, signal, graceMs = GRACE_MS, lookMs = LOOK_MS } = {} as {
    ask?: typeof collect;
    signal?: AbortSignal;
    graceMs?: number;
    lookMs?: number;
  }
): Promise<void> {
  const subs: Record<string, Filter> = {
    byId: { kinds: [5], authors: [clip.pubkey], '#e': [clip.id] }
  };
  if (clip.kind === KIND_ADDRESSABLE_SHORT)
    subs.byAddress = { kinds: [5], authors: [clip.pubkey], '#a': [clipKey(clip)] };
  return new Promise((ready) => {
    let found = false;
    const timers = [setTimeout(ready, lookMs)];
    const all = relaysFor(seenOn).map(async (url) => {
      const { events, done } = await ask(url, subs, { timeoutMs: ANSWER_MS, signal });
      if (found || signal?.aborted) return;
      if (
        Object.values(events)
          .flat()
          .some((e) => isDeletedBy(e, clip) && isGenuine(e))
      ) {
        found = true;
        onDeleted();
        ready();
      } else if (Object.values(done).some(Boolean)) timers.push(setTimeout(ready, graceMs));
    });
    void Promise.allSettled(all).then(() => {
      timers.forEach(clearTimeout);
      ready();
    });
  });
}
