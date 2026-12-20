import { describe, expect, it, vi } from 'vitest';
import { getPublicKey } from 'nostr-tools';
import type { NostrEvent } from '$lib/relayCollect';
import { newBiteDraft } from './draft';
import { biteTemplate, type BiteTemplate } from './event';
import { deletionTemplate } from '$lib/eventDeletion';
import { draftAfter, findCopies, watchForDeletion } from './remove';
import { clipKey, isDeletedBy } from './rules';
import { NOW, ana, ben, clip, sign } from './testClip';

vi.mock('$app/environment', () => ({ browser: true }));

const url = 'https://v.example/same.mp4';
/** Every relay answers with all of these, whatever was asked. */
const holding = (...events: NostrEvent[]) =>
  (async () => ({ events: { posts: events }, done: { posts: true }, closed: {} })) as never;
const named = (t: BiteTemplate, name: string) =>
  t.tags.filter((x) => x[0] === name).map((x) => x[1]);
const request = async (e: NostrEvent, ...held: NostrEvent[]) => {
  const doomed = await findCopies(e, [], holding(...held));
  return { doomed, t: deletionTemplate(doomed.events, NOW) };
};

describe('what a deletion names', () => {
  it('the address and every version seen of a 34236 clip', async () => {
    const now = clip({ d: 'x', at: NOW - 10 });
    const old = clip({ d: 'x', at: NOW - 90 });
    const { doomed, t } = await request(now, old, clip({ d: 'y' }));
    expect(doomed.others).toBe(0);
    expect(named(t, 'a')).toEqual([clipKey(now)]);
    expect(named(t, 'e').sort()).toEqual([now.id, old.id].sort());
    expect(named(t, 'k')).toEqual(['34236']);
  });

  it('copies of the same video, kind 22 and 34236, with all their versions', async () => {
    const it34 = clip({ url });
    const it22 = clip({ url, kind: 22 });
    const second = clip({ d: 'second', url, at: NOW - 50 });
    const secondNow = clip({ d: 'second', url: 'https://v.example/new.mp4', at: NOW - 5 });
    const { doomed, t } = await request(it34, it22, second, secondNow);
    expect(doomed.others).toBe(2);
    expect(named(t, 'a').sort()).toEqual([clipKey(it34), clipKey(second)].sort());
    expect(named(t, 'e')).toHaveLength(4);
    expect(named(t, 'k').sort()).toEqual(['22', '34236']);
  });

  it('only the event for a kind 22 clip', async () => {
    const { t } = await request(clip({ kind: 22 }));
    expect(named(t, 'a')).toEqual([]);
    expect(named(t, 'e')).toHaveLength(1);
    expect(named(t, 'k')).toEqual(['22']);
  });

  it("never another creator's post, a forged one, or a note", async () => {
    const mine = clip({ url });
    const note = sign(ana, {
      kind: 1,
      created_at: NOW,
      tags: [['imeta', `url ${url}`]],
      content: ''
    });
    const forged = { ...clip({ url }), content: 'changed' };
    const { t } = await request(mine, clip({ url, key: ben }), note, forged);
    expect(named(t, 'e')).toEqual([mine.id]);
  });

  it('goes on with the clip itself when the lookup fails', async () => {
    const mine = clip();
    const doomed = await findCopies(mine, [], (() => Promise.reject(new Error('no'))) as never);
    expect(doomed).toEqual({ events: [mine], others: 0 });
  });

  it('covers a clip dated a few minutes ahead', async () => {
    const ahead = clip({ at: NOW + 240 });
    const { t } = await request(ahead);
    const d = sign(ana, t);
    const addressOnly = { ...d, tags: d.tags.filter((x) => x[0] === 'a') };
    expect(isDeletedBy(addressOnly, ahead)).toBe(true);
  });
});

describe('the saved draft afterwards', () => {
  const video = { url, mime: 'video/mp4', size: 9, duration: 3 };
  const typed = { ...newBiteDraft(), title: 'Cake', video };
  const draft = { ...typed, signed: sign(ana, biteTemplate(typed, NOW)) };
  const doomed = { events: [draft.signed], others: 0 };

  it('goes if it still says what was deleted', () => {
    expect(draftAfter(doomed, draft)).toBeNull();
  });
  it('becomes a new Bite if it was changed', () => {
    const next = draftAfter(doomed, { ...draft, title: 'Better cake' })!;
    expect(next).toMatchObject({ title: 'Better cake', video, signed: null });
    expect(next.d).not.toBe(draft.d);
  });
  it('stays if it is another Bite', () => {
    const other = { ...newBiteDraft(), title: 'Soup' };
    expect(draftAfter(doomed, other)).toBe(other);
    expect(draftAfter(doomed, null)).toBeNull();
  });
});

describe('opening a deleted clip', () => {
  const e = clip();
  const deletion = (key: Uint8Array, at = NOW) =>
    sign(key, { kind: 5, created_at: at, tags: [['a', clipKey(e)]], content: '' });
  const answer = (...events: NostrEvent[]) => ({
    events: { byAddress: events },
    done: { byAddress: true },
    closed: {}
  });
  const watch = async (ask: (url: string) => Promise<unknown>) => {
    const gone = vi.fn();
    await watchForDeletion(e, [], gone, { ask: ask as never, graceMs: 5, lookMs: 40 });
    return gone;
  };

  it('knows its creator deleted it', async () => {
    const gone = await watch(async (u) =>
      answer(...(u.includes('nos.lol') ? [deletion(ana)] : []))
    );
    expect(gone).toHaveBeenCalledOnce();
  });

  it("ignores someone else's request, and one from before this version", async () => {
    const forged = { ...deletion(ana), sig: deletion(ben).sig };
    const gone = await watch(async () => answer(deletion(ben), deletion(ana, NOW - 999), forged));
    expect(gone).not.toHaveBeenCalled();
  });

  it('shows the clip while relays are silent, and still hears a late answer', async () => {
    let late: (v: unknown) => void = () => {};
    const gone = await watch((u) =>
      u.includes('nos.lol') ? new Promise((go) => (late = go)) : new Promise(() => {})
    );
    expect(gone).not.toHaveBeenCalled();
    late(answer(deletion(ana)));
    await vi.waitFor(() => expect(gone).toHaveBeenCalledOnce());
  });

  it('asks for its creator only', () => {
    const ask = vi.fn(async () => answer());
    void watchForDeletion(e, ['wss://hint.example'], () => {}, { ask: ask as never });
    const calls = ask.mock.calls as unknown as [string, Record<string, { authors: string[] }>][];
    expect(calls.map((c) => c[0])).toContain('wss://hint.example');
    expect(calls[0][1].byAddress.authors).toEqual([getPublicKey(ana)]);
  });
});
