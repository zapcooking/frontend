import { describe, expect, it, vi } from 'vitest';
import { getPublicKey } from 'nostr-tools';
import type { NostrEvent } from '$lib/relayCollect';
import { newBiteDraft } from './draft';
import { biteTemplate, type BiteTemplate } from './event';
import { deletionTemplate } from '$lib/eventDeletion';
import { deletionRelays, draftAfter, findCopies, watchForDeletion } from './remove';
import { clipKey, isDeletedBy } from './rules';
import { NOW, ana, ben, clip, sign, type ClipOptions } from './testClip';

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

  describe('never a different video', () => {
    const hash = '9f8e7d6c'.repeat(8);
    const only = async (a: ClipOptions, b: ClipOptions) => {
      const one = clip(a);
      const { doomed, t } = await request(one, clip(b), clip({ ...b, kind: 22 }));
      expect(doomed.others).toBe(0);
      expect(named(t, 'e')).toEqual([one.id]);
    };
    const empty = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    for (const x of ['', ' ', 'undefined', 'null', 'abc123', '0'.repeat(64), `${hash}00`, empty])
      it(`when both say x is "${x.slice(0, 12)}"`, () =>
        only({ imeta: [`x ${x}`] }, { imeta: [`x ${x}`] }));

    const logo = (...slots: string[]) => ({
      tags: [['imeta', 'url https://v.example/logo', ...slots, `x ${hash}`]]
    });
    it('when they share a logo', async () => {
      await only(logo('m image/png'), logo('m image/png'));
      await only(logo(), logo());
      // Listed first, or named as the cover.
      const first = { ...clip(logo()) };
      const second = { ...clip(logo()) };
      for (const e of [first, second]) e.tags = [...e.tags].reverse();
      const signed = [first, second].map((e) => sign(ana, e));
      const { t } = await request(signed[0], signed[1]);
      expect(named(t, 'e')).toEqual([signed[0].id]);
      const cover = { imeta: ['image https://v.example/cover.jpg'] };
      await only(cover, cover);
    });
    it('when neither says what its files are, and they share the second one', async () => {
      const unsaid = (video: string) =>
        sign(ana, {
          kind: 22,
          created_at: NOW,
          content: '',
          tags: [
            ['imeta', `url https://v.example/${video}`],
            ['imeta', 'url https://v.example/logo', `x ${hash}`]
          ]
        });
      const [one, two] = [unsaid('one'), unsaid('two')];
      expect(named((await request(one, two)).t, 'e')).toEqual([one.id]);
      const again = { ...one, created_at: NOW - 5 };
      expect(named((await request(one, sign(ana, again))).t, 'e')).toHaveLength(2);
    });
    it('but the same real hash is the same video', async () => {
      const x = [`x ${hash}`];
      const { doomed } = await request(clip({ imeta: x }), clip({ imeta: x, kind: 22 }));
      expect(doomed.others).toBe(1);
    });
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

  it('names a copy dated a year ahead by its id, without taking its date', async () => {
    const mine = clip({ url });
    const far = clip({ url, at: NOW + 365 * 86400 });
    const { t } = await request(mine, far);
    expect(t.created_at).toBe(NOW);
    expect(named(t, 'e').sort()).toEqual([mine.id, far.id].sort());
    const d = sign(ana, t);
    expect(isDeletedBy(d, far) && isDeletedBy(d, mine)).toBe(true);
    // The clip's page hides it too, though the address alone wouldn't cover it.
    const gone = vi.fn();
    const ask = async () => ({ events: { byId: [d] }, done: { byId: true }, closed: {} });
    await watchForDeletion(far, [], gone, { ask: ask as never, graceMs: 5, lookMs: 40 });
    expect(gone).toHaveBeenCalledOnce();
  });
});

describe('relays named by a link', () => {
  const many = Array.from({ length: 30 }, (_, i) => `wss://hint${i}.example/`);
  const ours = deletionRelays([]).also;
  it('three at most are asked and sent the request', async () => {
    const want = [...ours, 'wss://hint0.example', 'wss://hint1.example', 'wss://hint2.example'];
    expect(deletionRelays(many).also).toEqual(want);
    const asked: string[] = [];
    const ask = (async (u: string) => {
      asked.push(u);
      return { events: {}, done: { posts: true }, closed: {} };
    }) as never;
    await findCopies(clip(), many, ask);
    expect(asked).toEqual(want);
    asked.length = 0;
    await watchForDeletion(clip(), many, () => {}, { ask, graceMs: 5, lookMs: 40 });
    expect(asked).toEqual(want);
  });
  it('ours are not counted or asked twice, and plain ws is left out', () => {
    expect(deletionRelays([...ours.map((u) => `${u}/`), 'ws://plain.example']).also).toEqual(ours);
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
    const next = draftAfter(doomed, { ...draft, caption: 'Better cake' })!;
    expect(next).toMatchObject({ caption: 'Better cake', video, signed: null });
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
