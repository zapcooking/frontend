/**
 * Posting a Bite: upload, sign, publish, each of which can fail and be retried
 * without a second post.
 *
 * - The draft is saved after every step, so a retry carries on from there: an
 *   uploaded video isn't uploaded again, a signed event is sent again as it is.
 * - One `d` per draft. A changed draft is signed again with that `d` and a
 *   later date, so it replaces the first version instead of joining it.
 * - Before saying it failed, the relays are asked for the event: a relay may
 *   have taken it without our hearing back.
 *
 * Not through publishQueue, which gives up on an event after a while.
 */
import { collect, type NostrEvent } from '$lib/relayCollect';
import { publishToRelay } from '$lib/rawPublish';
import type { BiteDraft, UploadedVideo } from './draft';
import { biteTemplate, isUpToDate, type BiteTemplate } from './event';

/** One of these has to confirm before a Bite counts as published. */
export const BITE_PUBLISH_RELAYS = [
  'wss://nos.lol',
  'wss://relay.nostr.net',
  'wss://relay.primal.net'
];
const PUBLISH_TIMEOUT_MS = 10_000;
const FIND_TIMEOUT_MS = 5000;

export interface Sent {
  saved: string[];
  refused: string[];
}

export type PostResult =
  | { status: 'live'; event: NostrEvent; saved: string[]; of: number }
  | { status: 'upload-failed' | 'publish-failed' | 'stopped' };

export interface PostSteps {
  upload: () => Promise<UploadedVideo>;
  /** Its poster's URL, if one can be made. The video is already safe by then. */
  poster?: () => Promise<string | undefined>;
  sign: (template: BiteTemplate) => Promise<NostrEvent>;
  /** Keep the draft. Called after every step that changes it. */
  save: (draft: BiteDraft) => void;
  /** A different account signed in, or the composer gave up. */
  stopped: () => boolean;
  onPublishing?: () => void;
  send?: (event: NostrEvent) => Promise<Sent>;
  find?: (id: string) => Promise<string[]>;
  now?: () => number;
}

export async function sendBite(event: NostrEvent): Promise<Sent> {
  const result: Sent = { saved: [], refused: [] };
  await Promise.all(
    BITE_PUBLISH_RELAYS.map((url) =>
      publishToRelay(url, { ...event }, PUBLISH_TIMEOUT_MS, (u) => new WebSocket(u)).then(
        () => result.saved.push(url),
        (error) => result.refused.push(String(error?.message ?? error))
      )
    )
  );
  return result;
}

/** The relays that have this exact event. */
export async function findBite(id: string): Promise<string[]> {
  const found = await Promise.all(
    BITE_PUBLISH_RELAYS.map(async (url) => {
      const { events } = await collect(url, { it: { ids: [id] } }, { timeoutMs: FIND_TIMEOUT_MS });
      return events.it.some((e) => e.id === id) ? url : null;
    })
  );
  return found.filter((url): url is string => !!url);
}

const TOO_OLD = /too old|too far|created_at|timestamp|in the past|expired/i;

/** Drafts being posted now, so a second tap can't start again. */
const posting = new Set<string>();

export async function postBite(start: BiteDraft, steps: PostSteps): Promise<PostResult | null> {
  if (posting.has(start.d)) return null;
  posting.add(start.d);
  try {
    return await run(start, steps);
  } finally {
    posting.delete(start.d);
  }
}

async function run(draft: BiteDraft, steps: PostSteps): Promise<PostResult> {
  const { stopped, send = sendBite, find = findBite } = steps;
  const now = steps.now ?? (() => Math.floor(Date.now() / 1000));
  const keep = (changes: Partial<BiteDraft>) => {
    draft = { ...draft, ...changes };
    steps.save(draft);
  };

  if (!draft.video) {
    try {
      const video = await steps.upload();
      keep({ video });
      if (stopped()) return { status: 'stopped' };
      const poster = await steps.poster?.().catch(() => undefined);
      if (stopped()) return { status: 'stopped' };
      if (poster) keep({ video: { ...video, poster } });
    } catch (error) {
      console.error('[Bites] Upload failed:', error);
      return { status: stopped() ? 'stopped' : 'upload-failed' };
    }
  }

  steps.onPublishing?.();
  // Twice at most: the second time with a new date, when the first was too old.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt || !isUpToDate(draft)) {
      try {
        const signed = await steps.sign(biteTemplate(draft, now()));
        keep({ signed });
        if (stopped()) return { status: 'stopped' };
      } catch (error) {
        console.error('[Bites] Not signed:', error);
        return { status: stopped() ? 'stopped' : 'publish-failed' };
      }
    }
    const event = draft.signed!;
    const sent = await send(event);
    const saved = sent.saved.length ? sent.saved : await find(event.id).catch(() => []);
    if (saved.length) return { status: 'live', event, saved, of: BITE_PUBLISH_RELAYS.length };
    if (stopped()) return { status: 'stopped' };
    if (!sent.refused.some((why) => TOO_OLD.test(why))) break;
  }
  return { status: 'publish-failed' };
}
