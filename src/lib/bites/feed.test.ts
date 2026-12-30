import { describe, expect, it, vi } from 'vitest';
import { getPublicKey } from 'nostr-tools';
import type { CollectResult, Filter, NostrEvent } from '$lib/relayCollect';
import { deletionTemplate } from '$lib/eventDeletion';
import { BitesFeed, BITE_SOURCES, PAGE_SIZE, type BitesState } from './feed';
import { setHiddenList, setOwnPubkey } from '$lib/blockedAccounts';
import { hashOf } from '$lib/hiddenList';
import { HIDDEN_BITES } from './hidden';
import { NOW, ana, ben, clip, sign } from './testClip';

type Behaviour = NostrEvent[] | 'dead' | 'silent';
const A = 'wss://a.example';
const B = 'wss://b.example';
const C = 'wss://c.example';

const matches = (f: Record<string, any>, e: NostrEvent) =>
  (!f.kinds || f.kinds.includes(e.kind)) &&
  (!f.authors || f.authors.includes(e.pubkey)) &&
  (!f.until || e.created_at <= f.until) &&
  ['t', 'd', 'a', 'e'].every(
    (n) => !f[`#${n}`] || e.tags.some((t) => t[0] === n && f[`#${n}`].includes(t[1]))
  );

function relays(config: Record<string, Behaviour>, cap = PAGE_SIZE) {
  const asked: { url: string; subs: Record<string, Filter> }[] = [];
  const ask = async (url: string, subs: Record<string, Filter>): Promise<CollectResult> => {
    asked.push({ url, subs });
    const held = config[url];
    if (held === 'silent') return new Promise(() => {});
    const result: CollectResult = { events: {}, done: {}, closed: {} };
    for (const [key, filter] of Object.entries(subs)) {
      result.done[key] = held !== 'dead';
      result.events[key] =
        held === 'dead'
          ? []
          : held
              .filter((e) => matches(filter, e))
              .sort((a, b) => b.created_at - a.created_at)
              .slice(0, cap)
              .map((e) => JSON.parse(JSON.stringify(e)));
    }
    return result;
  };
  return { ask, asked };
}

function feed(config: Record<string, Behaviour>, cap?: number) {
  const net = relays(config, cap);
  let state!: BitesState;
  const it = new BitesFeed({
    onChange: (s) => (state = s),
    sources: Object.keys(config).map((url) => ({ url, tags: ['foodstr', 'cooking'] })),
    ask: net.ask,
    now: () => NOW,
    graceMs: 5
  });
  return { it, net, get: () => state, ids: () => state.bites.map((b) => b.event.id) };
}

describe('the Bites feed', () => {
  it('reads the agreed relays, and diVine with foodstr alone', () => {
    expect(BITE_SOURCES.map((s) => s.url)).toEqual([
      'wss://nos.lol',
      'wss://relay.nostr.net',
      'wss://relay.primal.net',
      'wss://nostr.wine',
      'wss://relay.divine.video'
    ]);
    expect(BITE_SOURCES.at(-1)?.tags).toEqual(['foodstr']);
  });

  it('shows a clip from three relays once, with all three as link hints', async () => {
    const e = clip();
    const f = feed({ [A]: [e], [B]: [e], [C]: [e] });
    await f.it.more(5);
    expect(f.ids()).toEqual([e.id]);
    expect(f.get().bites[0].relays.sort()).toEqual([A, B, C]);
    expect(f.get()).toMatchObject({ done: true, loading: false, answered: true });
  });

  it('shows the newest version, whichever relay has it', async () => {
    const old = clip({ d: 'x', at: NOW - 100, title: 'old' });
    const now = clip({ d: 'x', at: NOW - 10, title: 'new' });
    const f = feed({ [A]: [old], [B]: [now] });
    await f.it.more(5);
    expect(f.ids()).toEqual([now.id]);
  });

  it('ignores a newer forged copy, and a forged copy of the same event', async () => {
    const real = clip({ d: 'x', at: NOW - 100 });
    const newer = { ...clip({ d: 'x', at: NOW - 10 }), content: 'changed' };
    const twin = { ...real, content: 'changed' };
    const f = feed({ [A]: [newer, twin], [B]: [real] });
    await f.it.more(5);
    expect(f.get().bites.map((b) => b.event)).toEqual([real]);
  });

  it('hides a clip whose newest version lost its cooking tag, and never the older one', async () => {
    const old = clip({ d: 'x', at: NOW - 100 });
    // No cooking tag, so only the check before showing can find it.
    const now = clip({ d: 'x', at: NOW - 10, t: ['holiday'] });
    const f = feed({ [A]: [old], [B]: [now] });
    await f.it.more(5);
    expect(f.ids()).toEqual([]);
  });

  it('hides what the creator deleted, not what someone else did', async () => {
    const gone = clip({ d: 'gone', at: NOW - 100 });
    const stays = clip({ d: 'stays', at: NOW - 100 });
    const address = (d: string) => `34236:${getPublicKey(ana)}:${d}`;
    const f = feed({
      [A]: [gone, stays],
      [B]: [
        sign(ana, { kind: 5, created_at: NOW, tags: [['a', address('gone')]], content: '' }),
        sign(ben, { kind: 5, created_at: NOW, tags: [['a', address('stays')]], content: '' }),
        {
          ...sign(ben, { kind: 5, created_at: NOW, tags: [['e', stays.id]], content: '' }),
          pubkey: getPublicKey(ana)
        }
      ]
    });
    await f.it.more(5);
    expect(f.ids()).toEqual([stays.id]);
  });

  it('tells the page about the other cases where each clip waits for a tap', async () => {
    const me = getPublicKey(ana);
    const url = 'https://v.example/two.mp4';
    const nothing = { accounts: [], posts: [], addresses: [] };
    const mine = clip({ d: 'mine' });
    const short = clip({ kind: 22, url });
    // No cooking tag, so the kind 22 one is what shows.
    const copy = clip({ d: 'copy', url, t: ['holiday'] });
    const theirs = clip({ key: ben, d: 'theirs' });
    const f = feed({ [A]: [mine, short, theirs], [B]: [copy] });
    const marked = () => {
      f.it.recheck();
      return f
        .get()
        .bites.filter((b) => b.ownerOnly)
        .map((b) => b.event.id);
    };
    try {
      setOwnPubkey(me);
      await f.it.more(5);
      const all = f.ids();
      expect(all.length).toBe(3);
      expect(marked()).toEqual([]);
      for (const [list, expected] of [
        [{ ...nothing, accounts: [hashOf(me)] }, [mine.id, short.id]],
        [{ ...nothing, posts: [hashOf(mine.id)] }, [mine.id]],
        [{ ...nothing, addresses: [hashOf(`34236:${me}:mine`)] }, [mine.id]],
        [{ ...nothing, addresses: [hashOf(`34236:${me}:copy`)] }, [short.id]]
      ] as const) {
        setHiddenList(list as never);
        expect(marked()).toEqual(expected);
        expect(f.ids()).toEqual(all);
        setHiddenList(nothing);
        expect(marked()).toEqual([]);
      }
      // Someone else's leaves the feed, for whoever is signed in or not.
      setHiddenList({ ...nothing, accounts: [hashOf(getPublicKey(ben))] });
      expect(marked()).toEqual([]);
      expect(f.ids()).toEqual(all.filter((id) => id !== theirs.id));
      setHiddenList({ ...nothing, accounts: [hashOf(me)] });
      setOwnPubkey('');
      expect(marked()).toEqual([]);
      expect(f.ids()).toEqual([theirs.id]);
    } finally {
      setOwnPubkey('');
      setHiddenList(nothing);
    }
  });

  describe('a kind 22 clip and its 34236 copy', () => {
    const url = 'https://v.example/same.mp4';
    const old = clip({ kind: 22, url, at: NOW - 300 });
    const copy = clip({ d: 'copy', url, at: NOW - 200 });
    const gone = (key = ana) =>
      sign(key, {
        kind: 5,
        created_at: NOW,
        tags: [['a', `34236:${getPublicKey(ana)}:copy`]],
        content: ''
      });
    const warned = (o = {}) =>
      clip({ d: 'copy', url, at: NOW - 100, tags: [['content-warning', '']], ...o });
    const shown = async (...held: NostrEvent[][]) => {
      const f = feed(Object.fromEntries([A, B, C].map((r, i) => [r, held[i] ?? []])));
      await f.it.more(5);
      return f.ids();
    };
    it('shows the copy, or the 22 when there is none', async () => {
      expect(await shown([old], [copy])).toEqual([copy.id]);
      expect(await shown([old])).toEqual([old.id]);
    });
    it('hides both when the copy is deleted', async () => {
      expect(await shown([old], [copy], [gone()])).toEqual([]);
    });
    it('hides both when the newest version of the copy has a content warning', async () => {
      expect(await shown([old], [copy], [warned()])).toEqual([]);
      // Without a cooking tag, or with the clip uploaded again.
      expect(await shown([old], [], [warned({ t: [] })])).toEqual([]);
      expect(await shown([old], [copy], [warned({ url: 'https://v.example/b.mp4' })])).toEqual([]);
    });
    it('hides both when the copy is dated a year ahead and deleted by its id', async () => {
      const far = clip({ d: 'far', url, at: NOW + 365 * 86400 });
      const t = deletionTemplate([old, far], NOW);
      expect(t.created_at).toBe(NOW);
      expect(await shown([far], [far])).toEqual([]);
      expect(await shown([old], [far], [sign(ana, t)])).toEqual([]);
      const farOnly = { ...t, tags: t.tags.filter((x) => x[1] !== old.id) };
      expect(await shown([old], [far], [sign(ana, farOnly)])).toEqual([]);
    });
    it("hides both when the copy is on the hidden list, and nobody else's", async () => {
      const hidden = HIDDEN_BITES.addresses as string[];
      const theirs = clip({ key: ben, kind: 22, url, at: NOW - 300 });
      hidden.push(`34236:${getPublicKey(ana)}:copy`);
      try {
        expect(await shown([old, theirs], [copy])).toEqual([theirs.id]);
      } finally {
        hidden.pop();
      }
    });
    it('hides both when an admin hides the copy for everyone, and undoes it on screen', async () => {
      const f = feed({ [A]: [old], [B]: [copy], [C]: [] });
      await f.it.more(5);
      expect(f.ids()).toEqual([copy.id]);
      const address = hashOf(`34236:${getPublicKey(ana)}:copy`);
      try {
        setHiddenList({ accounts: [], posts: [], addresses: [address] });
        f.it.recheck();
        expect(f.ids()).toEqual([]);
        expect(await shown([old], [copy])).toEqual([]);
      } finally {
        setHiddenList({ accounts: [], posts: [], addresses: [] });
      }
      f.it.recheck();
      expect(f.ids()).toEqual([copy.id]);
    });
    it('finds a deleted copy that only the check before showing turns up', async () => {
      const quiet = clip({ d: 'copy', url, at: NOW - 200, t: ['holiday'] });
      expect(await shown([old], [quiet], [gone()])).toEqual([]);
      expect(await shown([old], [quiet])).toEqual([old.id]);
    });
    it("is not touched by someone else's copy, warning or deletion", async () => {
      expect(await shown([old], [warned({ key: ben })], [gone(ben)])).toEqual([old.id]);
      expect(await shown([old], [copy], [gone(ben)])).toEqual([copy.id]);
      const forged = { ...warned(), content: 'changed' };
      expect(await shown([old], [copy], [forged])).toEqual([copy.id]);
    });
    it('is not touched by a warning since removed, or on another clip', async () => {
      const cleared = clip({ d: 'copy', url, at: NOW - 50 });
      expect(await shown([old], [warned()], [cleared])).toEqual([cleared.id]);
      const other = { d: 'other', url: 'https://v.example/other.mp4' };
      expect(await shown([old], [warned(other)])).toEqual([old.id]);
    });
  });

  it('pages each relay on its own and keeps the order', async () => {
    const all = Array.from({ length: 30 }, (_, i) => clip({ at: NOW - i * 10 }));
    const f = feed({ [A]: all.filter((_, i) => i % 2), [B]: all.filter((_, i) => i % 2 === 0) }, 4);
    await f.it.more(3);
    const first = f.ids();
    expect(first).toEqual(all.slice(0, first.length).map((e) => e.id));
    expect(first.length).toBeLessThan(30);
    await f.it.more(100);
    expect(f.ids()).toEqual(all.map((e) => e.id));
    expect(f.get().done).toBe(true);
  });

  it('a relay that never answers, or is dead, does not hold the others back', async () => {
    const e = clip();
    const f = feed({ [A]: 'silent', [B]: [e], [C]: 'dead' });
    await f.it.more(1);
    expect(f.ids()).toEqual([e.id]);
    expect(f.get().done).toBe(false);
  });

  it('a slow relay joining in never takes away a clip already showing', async () => {
    const showing = [clip({ at: NOW - 100 }), clip({ at: NOW - 200 })];
    const late = clip({ at: NOW - 10 });
    const net = relays({ [A]: showing, [B]: [late] });
    let answer = () => {};
    const slow = new Promise<void>((go) => (answer = go));
    const seen: string[][] = [];
    const it = new BitesFeed({
      onChange: (s) => seen.push(s.bites.map((b) => b.event.id)),
      sources: [A, B].map((url) => ({ url, tags: ['foodstr'] })),
      ask: async (url, subs) => {
        if (url === B) await slow;
        return net.ask(url, subs);
      },
      now: () => NOW,
      graceMs: 5
    });
    await it.more(2);
    const ids = showing.map((e) => e.id);
    expect(seen.at(-1)).toEqual(ids);
    const before = seen.length;
    answer();
    await vi.waitFor(() => expect(seen.at(-1)).toEqual([late.id, ...ids]));
    for (const list of seen.slice(before)) expect(ids.every((id) => list.includes(id))).toBe(true);
  });

  it('tells an empty answer from no answer', async () => {
    const empty = feed({ [A]: [], [B]: 'dead' });
    await empty.it.more(5);
    expect(empty.get()).toMatchObject({ bites: [], done: true, answered: true });
    const none = feed({ [A]: 'dead', [B]: 'dead' });
    await none.it.more(5);
    expect(none.get()).toMatchObject({ bites: [], done: true, answered: false });
  });
});
