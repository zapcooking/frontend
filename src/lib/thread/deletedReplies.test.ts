import { describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey } from 'nostr-tools';
import type { NostrEvent } from '$lib/relayCollect';
import { isDeletedByAuthor, withDeletionRequest, type DeletionSigners } from './deletedReplies';

const ann = generateSecretKey();
const ben = generateSecretKey();

/** As it comes off a relay: without the mark nostr-tools leaves on what it signed or checked. */
const sign = (key: Uint8Array, kind: number, tags: string[][] = [], content = ''): NostrEvent =>
  JSON.parse(
    JSON.stringify(finalizeEvent({ kind, created_at: 1_760_000_000, tags, content }, key))
  );
const reply = (key: Uint8Array, content: string, kind = 1) => sign(key, kind, [], content);
const request = (key: Uint8Array, ...events: NostrEvent[]) =>
  sign(
    key,
    5,
    events.map((e) => ['e', e.id])
  );

const none: DeletionSigners = new Map();
/** What the page still shows of `replies` after these requests. */
const shown = (replies: NostrEvent[], ...requests: NostrEvent[]) => {
  const signers = requests.reduce(withDeletionRequest, none);
  return replies.filter((r) => !isDeletedByAuthor(signers, r));
};

describe('deleted replies', () => {
  const a = reply(ann, 'from Ann');
  const b = reply(ben, 'from Ben');

  it("hides the signer's own reply", () => {
    expect(shown([a, b], request(ann, a))).toEqual([b]);
    const comment = reply(ann, 'a comment', 1111);
    expect(shown([comment], request(ann, comment))).toEqual([]);
  });

  it('ignores other kinds and other tags', () => {
    expect(shown([a], sign(ann, 1, [['e', a.id]]))).toEqual([a]);
    expect(shown([a], sign(ann, 5, [['p', a.id], ['e']]))).toEqual([a]);
  });

  it('gives back the same map when a request adds nothing', () => {
    const own = request(ann, a);
    const once = withDeletionRequest(none, own);
    expect(none.size).toBe(0);
    expect(withDeletionRequest(once, own)).toBe(once);
  });
});
