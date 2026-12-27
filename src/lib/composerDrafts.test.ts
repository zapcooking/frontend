import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as nostrTools from 'nostr-tools';
import { ZAP_COOKING_HANDLER_ADDRESS } from './nip89';
import {
  writeDraft,
  removeDraft,
  draftHasContent,
  hasStagedMedia,
  needsPush,
  noteRelayState,
  needsDecrypt,
  contentSum,
  wordsSum,
  mergeSend,
  liveWraps,
  blankedWraps,
  nip09Deletions,
  mergeRemote,
  buildInner,
  parseInner,
  createDraftSync,
  hasUnopenedRemote,
  COMPOSER_SEEN_KEY,
  loadDrafts,
  loadAllScopedDrafts,
  loadBlanks,
  patchUploadedMediaInDraft,
  patchUploadedMediaInStoredDraft,
  storeDrafts,
  adoptAnonDrafts,
  newDraftId,
  useDraftScope,
  type CoreHelpers,
  type DraftFields,
  type DraftMap,
  type SyncIO,
  type ComposerDraft,
  type SendChoices,
} from './composerDrafts';

/**
 * The composer's drafts. The rule under test above all: one draft, one
 * id, for its whole life — the store is keyed by the d-tag, so nothing
 * here can make a second copy of a draft. Sidecar's real composer core
 * builds and reads the note shape, so drafts round-trip with Sidecar.
 */

// The core reads window.SidecarI18n and window.NostrTools at load.
(globalThis as any).window = globalThis;
await import('./sidecar/sidecar-globals');
// The vendored core sets window.SidecarCore (composer-core.d.ts types it as a bare module).
await import('./vendor/sidecar/composer-core.js');
const core: CoreHelpers = (globalThis as any).SidecarCore;

let store: Map<string, string>;
beforeEach(() => {
  store = new Map();
  (globalThis as any).localStorage = {
    get length() {
      return store.size;
    },
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k)
  };
});

const note = (text: string, media: DraftFields['media'] = []): DraftFields => ({
  kind: 'note',
  text,
  media,
  poll: null
});
let seq = 0;
const ids = () => `zapcooking-1-${String(++seq).padStart(6, '0')}`;

describe('one draft, one id', () => {
  it('allocates no id for an empty draft', () => {
    const r = writeDraft({}, {}, null, note('  '), 1000, ids);
    expect(r.id).toBeNull();
    expect(r.all).toEqual({});
  });

  it('allocates one id at first content and keeps it through every edit', () => {
    let r = writeDraft({}, {}, null, note('S'), 1000, ids);
    const id = r.id!;
    for (const t of ['So', 'Sou', 'Soup', 'Soup weather']) r = writeDraft(r.all, r.blanks, r.id, note(t), 2000, ids);
    expect(r.id).toBe(id);
    expect(Object.keys(r.all)).toEqual([id]);
    expect(r.all[id].text).toBe('Soup weather');
  });

  it('emptying removes the local copy, queues a blank, and retyping reuses the id', () => {
    let r = writeDraft({}, {}, null, note('Soup'), 1000, ids);
    const id = r.id!;
    r.all[id].relay = { d: id, k: 1, at: 5, sum: contentSum(r.all[id]) };
    r = writeDraft(r.all, r.blanks, id, note(''), 2000, ids);
    expect(r.all).toEqual({});
    expect(r.blanks[id]).toEqual({ k: 1, at: 5, queuedAt: 2 });
    expect(r.id).toBe(id);

    r = writeDraft(r.all, r.blanks, r.id, note('Stew'), 3000, ids);
    expect(Object.keys(r.all)).toEqual([id]);
    // Written again: the pending blank would have erased it.
    expect(r.blanks[id]).toBeUndefined();
  });

  it('posting removes the draft and queues its relay copy for blanking', () => {
    const r = writeDraft({}, {}, null, note('Soup'), 1000, ids);
    r.all[r.id!].relay = { d: r.id!, k: 1, at: 7, sum: 'x' };
    const after = removeDraft(r.all, r.blanks, r.id!, 9000);
    expect(after.all).toEqual({});
    expect(after.blanks).toEqual({ [r.id!]: { k: 1, at: 7, queuedAt: 9 } });
  });

  it('a draft that never reached the relays leaves nothing to blank', () => {
    const r = writeDraft({}, {}, null, note('Soup'), 1000, ids);
    expect(removeDraft(r.all, r.blanks, r.id!).blanks).toEqual({});
  });

  it('allocates ids of the form zapcooking-<secs>-<hex>', () => {
    expect(newDraftId(1_792_000_000_123, () => 0.5)).toBe('zapcooking-1792000000-7fffff');
  });
});

describe('the push gate', () => {
  it('pushes a draft never pushed, and again only after it changes', () => {
    const r = writeDraft({}, {}, null, note('Soup'), 1000, ids);
    const d = r.all[r.id!];
    expect(needsPush(d)).toBe(true);
    d.relay = { d: d.id, k: 1, at: 1, sum: contentSum(d) };
    expect(needsPush(d)).toBe(false);
    expect(needsPush({ ...d, text: 'Soup!' })).toBe(true);
    expect(needsPush({ ...d, text: '  Soup  ' })).toBe(false); // whitespace only
  });
});

describe('relay copies', () => {
  const me = 'a'.repeat(64);
  const ev = (d: string, at: number, content = 'x', k = '1', extra: string[][] = []) => ({
    id: `${d}-${at}`,
    pubkey: me,
    kind: 31234,
    created_at: at,
    content,
    tags: [['d', d], ['k', k], ...extra]
  });

  it('keeps the newest copy of each d, so an older copy cannot undo a delete', () => {
    const live = liveWraps([ev('a', 1, 'old'), ev('a', 2, '')], me, 100);
    expect(live).toEqual([]);
  });

  it('drops the expired, other kinds, and other authors', () => {
    const live = liveWraps(
      [
        ev('exp', 1, 'x', '1', [['expiration', '50']]),
        ev('recipe', 1, 'x', '30023'),
        { ...ev('them', 1), pubkey: 'b'.repeat(64) },
        ev('poll', 2, 'x', '1068'),
        ev('note', 3)
      ],
      me,
      100
    );
    expect(live.map((e) => e.tags[0][1])).toEqual(['note', 'poll']);
  });

  it('merges by d: a draft from the relays is never added twice', () => {
    const items = [{ d: 'sidecar-1-abc', k: 1, at: 10, fields: note('From Sidecar') }];
    let all: DraftMap = mergeRemote({}, {}, items).all;
    all = mergeRemote(all, {}, items).all;
    expect(Object.keys(all)).toEqual(['sidecar-1-abc']);
    expect(all['sidecar-1-abc'].relay).toMatchObject({ d: 'sidecar-1-abc', at: 10 });
  });

  it('a local edit not yet pushed wins over an equal/older relay copy, and forks to keep both when a newer remote edit arrives', () => {
    let all = mergeRemote({}, {}, [{ d: 'x', k: 1, at: 10, fields: note('v1') }]).all;
    all = { ...all, x: { ...all.x, text: 'v1 edited here' } };
    // Equal/older relay copy: local edit stays in place under x
    const same = mergeRemote(all, {}, [{ d: 'x', k: 1, at: 10, fields: note('v1') }], [], ids);
    expect(same.forked).toEqual({});
    expect(same.all.x.text).toBe('v1 edited here');
    // Newer relay copy from another device: both copies are preserved without overwriting either
    const conflict = mergeRemote(all, {}, [{ d: 'x', k: 1, at: 20, fields: note('v2 from elsewhere') }], [], ids);
    const forkId = conflict.forked.x;
    expect(forkId).toBeTruthy();
    expect(conflict.all.x.text).toBe('v2 from elsewhere');
    expect(conflict.all.x.relay?.at).toBe(20);
    expect(conflict.all[forkId].text).toBe('v1 edited here');
    expect(conflict.all[forkId].relay).toBeUndefined();
  });

  it('a draft queued for blanking is not brought back while the relay copy is older or equal', () => {
    const blanks = { x: { k: 1, at: 9, queuedAt: 15 } };
    const r = mergeRemote({}, blanks, [{ d: 'x', k: 1, at: 15, fields: note('gone') }]);
    expect(r.all).toEqual({});
    expect(r.blanks).toEqual(blanks);
  });

  it('a newer relay draft under a queued blank d is kept and dropped from the blank queue', () => {
    const blanks = { x: { k: 1, at: 9, queuedAt: 15 } };
    const r = mergeRemote({}, blanks, [{ d: 'x', k: 1, at: 20, fields: note('newer from another app') }]);
    expect(r.all.x.text).toBe('newer from another app');
    expect(r.blanks).toEqual({});
  });

  it('storeDrafts returns whether writing to localStorage succeeded', () => {
    useDraftScope(me);
    const r = writeDraft({}, {}, null, note('Soup'), 1000, ids);
    expect(storeDrafts(r.all, r.blanks)).toBe(true);
    const orig = localStorage.setItem;
    localStorage.setItem = () => {
      throw new DOMException('quota', 'QuotaExceededError');
    };
    try {
      expect(storeDrafts(r.all, r.blanks)).toBe(false);
    } finally {
      localStorage.setItem = orig;
    }
  });

  it('a note round-trips through Sidecar’s shape, with this app’s client tag', () => {
    const r = writeDraft({}, {}, null, { kind: 'note', text: 'Soup weather', media: [{ url: 'https://x.test/a.jpg' }], poll: null }, 1000, ids);
    const inner = buildInner(r.all[r.id!], { core, selfPubkey: me, NT: nostrTools, nowSecs: 50 })!;
    expect(inner.kind).toBe(1);
    expect(inner.tags).toContainEqual(['client', 'Zap Cooking', ZAP_COOKING_HANDLER_ADDRESS]);
    expect((inner.tags as string[][]).some((t) => t[0] === 'client' && t[1] === 'Sidecar')).toBe(false);
    const back = parseInner(JSON.parse(JSON.stringify(inner)), 1, { core, selfPubkey: me });
    expect(back).toMatchObject({ kind: 'note', text: 'Soup weather' });
    expect(back!.media.map((m) => m.url)).toEqual(['https://x.test/a.jpg']);
  });

  it('a poll round-trips with its options and choice type, its end unresolved', () => {
    const fields: DraftFields = {
      kind: 'poll',
      text: 'Best soup?',
      media: [],
      poll: { options: ['Pho', 'Ramen'], multiple: true, ends: { kind: 'in', secs: 86400 } }
    };
    const r = writeDraft({}, {}, null, fields, 1000, ids);
    const inner = buildInner(r.all[r.id!], { core, selfPubkey: me, NT: nostrTools, nowSecs: 50 })!;
    expect(inner.kind).toBe(1068);
    expect((inner.tags as string[][]).some((t) => t[0] === 'endsAt')).toBe(false);
    expect(parseInner(inner, 1068, { core, selfPubkey: me })).toEqual(fields);
  });

  it('a reply draft (another app’s) is not taken in as a note', () => {
    const reply = { kind: 1, content: 'agreed', tags: [['e', 'f'.repeat(64), '', 'root'], ['p', 'b'.repeat(64)]] };
    expect(parseInner(reply, 1, { core, selfPubkey: me })).toBeNull();
  });
});

describe('sync', () => {
  const me = 'c'.repeat(64);
  beforeEach(() => useDraftScope(me));
  function fakeRelays() {
    const held: any[] = [];
    const published: any[] = [];
    let clock = 1_800_000_000_000;
    const io: SyncIO = {
      core: null as unknown as CoreHelpers,
      NT: nostrTools,
      selfPubkey: () => me,
      encrypt: async (p) => 'enc:' + p,
      decrypt: async (c) => (c.startsWith('enc:') ? c.slice(4) : c),
      writeRelays: async () => ['wss://private.test'],
      readRelays: async () => ['wss://private.test', 'wss://write.test'],
      publish: async (_relays, e) => {
        const signed = { ...e, id: `ev${published.length}`, pubkey: me };
        published.push(signed);
        held.push(signed);
      },
      query: async () => held.slice(),
      now: () => (clock += 1000)
    };
    return { io, held, published };
  }

  it('pushes a changed draft once, and opening and closing again sends nothing', async () => {
    const { io, published } = fakeRelays();
    io.core = core;
    const r = writeDraft({}, {}, null, note('Soup'), 1000, ids);
    storeDrafts(r.all, r.blanks);
    const sync = createDraftSync(io);

    expect(await sync.sync()).toMatchObject({ pushed: 1, failed: 0 });
    expect(published).toHaveLength(1);
    expect(published[0].tags).toContainEqual(['d', r.id]);
    expect(published[0].tags).toContainEqual(['k', '1']);

    await sync.sync();
    await sync.sync();
    expect(published).toHaveLength(1); // unchanged: never sent again
    expect(Object.keys(loadDrafts())).toEqual([r.id]); // and never duplicated by the read-back
  });

  describe('pictures in a draft from the phone apps', () => {
    const d = '6F9619FF-8B86-4D01-B42D-00CF4FC964FF';
    const url = 'https://image.nostr.build/abc.jpg';
    const imeta = ['imeta', `url ${url}`, 'm image/jpeg', 'dim 100x80', 'alt Soup'];
    const picture = { url, isVideo: false, mime: 'image/jpeg', dim: '100x80', alt: 'Soup' };
    // As iOS and Android save it: the text without the link.
    const wrap = (content: string, at = 1_790_000_000, tags = [imeta]) => ({
      id: 'phone' + at, pubkey: me, kind: 31234, created_at: at,
      content: 'enc:' + JSON.stringify({ kind: 1, content, tags, created_at: 1 }),
      tags: [['d', d], ['k', '1']]
    });
    /** What the version before this one left behind after opening it. */
    const openedBefore = (text: string, at = 1_790_000_000) => {
      const old = note(text);
      if (text) storeDrafts({ [d]: { id: d, ...old, createdAt: 1, updatedAt: 1, relay: { d, k: 1, at, sum: contentSum(old) } } }, {});
      localStorage.setItem(`${COMPOSER_SEEN_KEY}:${me}`, JSON.stringify({ [d]: { at } }));
    };
    const start = (...wraps: unknown[]) => {
      const f = fakeRelays();
      f.io.core = core;
      f.held.push(...wraps);
      let opened = 0;
      const decrypt = f.io.decrypt;
      f.io.decrypt = async (...a) => (opened++, decrypt(...a));
      return { ...f, sync: () => createDraftSync(f.io).sync(), opened: () => opened };
    };

    it('come with the words, and go back up with an edit', async () => {
      const { sync, published } = start(wrap('Dinner'));
      await sync();
      expect(loadDrafts()[d]).toMatchObject({ text: 'Dinner', media: [picture] });
      const e = writeDraft(loadDrafts(), {}, d, { ...note('Dinner!'), media: loadDrafts()[d].media }, 2e12, ids);
      storeDrafts(e.all, e.blanks);
      await sync();
      expect(published).toHaveLength(1);
      expect(JSON.parse(published[0].content.slice(4)).content).toBe(`Dinner!\n\n${url}`);
    });

    it('make a draft without words', async () => {
      const { sync } = start(wrap(''));
      await sync();
      expect(loadDrafts()[d]).toMatchObject({ text: '', media: [picture] });
    });

    it('stay once when the text has the link too, at its end or in a sentence', async () => {
      const read = (content: string) => parseInner({ kind: 1, content, tags: [imeta] }, 1, { core, selfPubkey: me })!;
      expect(read(`Dinner\n\n${url}`)).toMatchObject({ text: 'Dinner', media: [picture] });
      expect(read(`See ${url} for it`)).toMatchObject({ text: `See ${url} for it`, media: [] });
    });

    it('keep their order, and a link without a file ending', async () => {
      const bare = 'https://cdn.example/f00d';
      const tags = [['imeta', `url ${bare}`, 'm video/mp4'], imeta];
      expect(parseInner({ kind: 1, content: 'Two', tags }, 1, { core, selfPubkey: me })!.media).toMatchObject([
        { url: bare, isVideo: true },
        { url }
      ]);
    });

    it('are added to one already here without them, opening it once', async () => {
      openedBefore('Dinner');
      const { sync, opened, published } = start(wrap('Dinner'));
      await sync();
      expect(loadDrafts()[d]).toMatchObject({ text: 'Dinner', media: [picture] });
      await sync();
      expect(opened()).toBe(1);
      expect(published).toHaveLength(0);
    });

    it('are added before an edit made here goes up', async () => {
      openedBefore('Dinner');
      const e = writeDraft(loadDrafts(), {}, d, note('Dinner, edited'), 2e12, ids);
      storeDrafts(e.all, e.blanks);
      const { sync, published } = start(wrap('Dinner'));
      await sync();
      expect(Object.keys(loadDrafts())).toEqual([d]);
      expect(JSON.parse(published[0].content.slice(4)).content).toBe(`Dinner, edited\n\n${url}`);
    });

    it('bring back one that was taken for deleted', async () => {
      openedBefore('');
      const { sync } = start(wrap(''));
      await sync();
      expect(loadDrafts()[d]).toMatchObject({ media: [picture] });
    });

    it('stay removed when removed here, and when the draft was deleted here', async () => {
      const { sync, opened } = start(wrap('Dinner'));
      await sync();
      const e = writeDraft(loadDrafts(), {}, d, note('Dinner'), 2e12, ids);
      storeDrafts(e.all, e.blanks);
      await sync();
      expect(loadDrafts()[d].media).toEqual([]);
      const gone = removeDraft(loadDrafts(), {}, d, 2e12);
      storeDrafts(gone.all, gone.blanks);
      await sync();
      expect(loadDrafts()).toEqual({});
      expect(opened()).toBeLessThanOrEqual(2);
    });

    it('are asked for again only the next day when the signer refuses', async () => {
      openedBefore('Dinner');
      const f = start(wrap('Dinner'));
      let asked = 0;
      f.io.decrypt = async () => {
        asked++;
        throw new Error('refused');
      };
      await f.sync();
      await f.sync();
      expect(asked).toBe(1);
      expect(loadDrafts()[d].text).toBe('Dinner');
    });

    describe('when the draft was edited here and not sent', () => {
      const edited = (...wraps: unknown[]) => {
        openedBefore('Dinner');
        const e = writeDraft(loadDrafts(), {}, d, note('Dinner, edited'), 2e12, ids);
        storeDrafts(e.all, e.blanks);
        const f = start(...wraps);
        const signer = { refuses: false };
        const decrypt = f.io.decrypt;
        f.io.decrypt = async (...a) => (signer.refuses ? Promise.reject(new Error('refused')) : decrypt(...a));
        return { ...f, signer, engine: createDraftSync(f.io) };
      };
      const sent = (published: any[]) => published.map((e) => JSON.parse(e.content.slice(4)).content);

      it('a refusal keeps the edit here until they can be read', async () => {
        const { engine, published, signer } = edited(wrap('Dinner'));
        signer.refuses = true;
        expect(await engine.sync()).toMatchObject({ pushed: 0, unopened: 1 });
        // Not asked again today, and still said.
        expect(await engine.sync()).toMatchObject({ pushed: 0, unopened: 1 });
        expect(published).toEqual([]);
        expect(loadDrafts()[d].text).toBe('Dinner, edited');
        signer.refuses = false;
        await engine.sync({ retry: true });
        expect(sent(published)).toEqual([`Dinner, edited\n\n${url}`]);
      });

      it('saving that draft alone reads them first', async () => {
        const { engine, published } = edited(wrap('Dinner'));
        expect(await engine.save(d)).toMatchObject({ saved: true });
        expect(sent(published)).toEqual([`Dinner, edited\n\n${url}`]);
      });

      it('saving it alone sends nothing when the signer refuses', async () => {
        const { engine, published, signer } = edited(wrap('Dinner'));
        signer.refuses = true;
        expect(await engine.save(d)).toMatchObject({ saved: false });
        expect(published).toEqual([]);
      });

      it('closing the composer leaves it for the next read', async () => {
        const { engine, published } = edited(wrap('Dinner'));
        await engine.sync({ pull: false });
        expect(published).toEqual([]);
        await engine.sync();
        expect(sent(published)).toEqual([`Dinner, edited\n\n${url}`]);
      });

      it('goes up as it is once no relay has the old copy', async () => {
        const { engine, published } = edited();
        await engine.sync();
        expect(sent(published)).toEqual(['Dinner, edited']);
      });

      it('waits when a relay that may have the old copy does not answer', async () => {
        const { io, engine, published } = edited();
        const query = io.query;
        io.query = async (urls, filter) => (urls[0].includes('write') ? Promise.reject(new Error('down')) : query(urls, filter));
        await engine.sync();
        expect(published).toEqual([]);
      });

      it('waits too when only an older copy answers', async () => {
        const { io, engine, published } = edited(wrap('Older', 1_789_000_000));
        const query = io.query;
        io.query = async (urls, filter) => (urls[0].includes('write') ? Promise.reject(new Error('down')) : query(urls, filter));
        await engine.sync();
        expect(published).toEqual([]);
      });

      it('goes up when the copy has expired, and can no longer be read', async () => {
        const old = wrap('Dinner');
        old.tags.push(['expiration', '1790000001']);
        const { engine, published } = edited(old);
        await engine.sync();
        expect(sent(published)).toEqual(['Dinner, edited']);
      });

      it('one its text named, and removed here, stays removed', async () => {
        const { engine, published } = edited(wrap(`Dinner\n\n${url}`));
        await engine.sync();
        expect(sent(published)).toEqual(['Dinner, edited']);
      });
    });

    it('do not bring back a draft deleted with a kind 5 that a relay still has', async () => {
      openedBefore('');
      const deletion = { id: 'gone', pubkey: me, kind: 5, created_at: 1_790_000_100, content: '', tags: [['a', `31234:${me}:${d}`]] };
      const f = start(wrap(''));
      const query = f.io.query;
      f.io.query = async (urls, filter: any) =>
        filter.kinds[0] !== 5 ? query(urls, filter) : filter['#a'].includes(`31234:${me}:${d}`) ? ([deletion] as any) : [];
      let asked = 0;
      f.io.decrypt = async () => (asked++, Promise.reject(new Error('refused')));
      const engine = createDraftSync(f.io);
      await engine.sync();
      await engine.sync({ retry: true });
      f.io.decrypt = async (c) => (asked++, c.slice(4));
      await engine.sync({ retry: true });
      expect(loadDrafts()).toEqual({});
      expect(asked).toBe(0);
    });

    it('do not send a draft nobody touched, whatever their order', async () => {
      const other = { url: 'https://image.nostr.build/first.jpg' };
      const old = { ...note('Dinner'), media: [other] };
      storeDrafts({ [d]: { id: d, ...old, createdAt: 1, updatedAt: 1, relay: { d, k: 1, at: 1_790_000_000, sum: contentSum(old) } } }, {});
      localStorage.setItem(`${COMPOSER_SEEN_KEY}:${me}`, JSON.stringify({ [d]: { at: 1_790_000_000 } }));
      const { sync, published } = start(wrap(`Dinner\n\n${other.url}`));
      await sync();
      expect(loadDrafts()[d].media.map((m) => m.url)).toEqual([other.url, url]);
      expect(published).toEqual([]);
    });

    it('one removed in another tab while the signer is asked stays removed', async () => {
      openedBefore('Dinner');
      const f = start(wrap('Dinner'));
      const decrypt = f.io.decrypt;
      let answer = () => {};
      f.io.decrypt = async (...a) => (await new Promise<void>((done) => (answer = done)), decrypt(...a));
      const slow = createDraftSync(f.io).sync();
      await new Promise((done) => setTimeout(done, 20));
      await createDraftSync({ ...f.io, decrypt }).sync();
      expect(loadDrafts()[d].media).toHaveLength(1);
      const e = writeDraft(loadDrafts(), {}, d, note('Dinner'), 2e12, ids);
      storeDrafts(e.all, e.blanks);
      answer();
      await slow;
      expect(loadDrafts()[d].media).toEqual([]);
    });
  });

  it('sends one draft by itself when asked to', async () => {
    const { io, published } = fakeRelays();
    io.core = core;
    const a = writeDraft({}, {}, null, note('Soup'), 1000, ids);
    const b = writeDraft(a.all, a.blanks, null, note('Bread'), 2000, ids);
    storeDrafts(b.all, b.blanks);
    const sync = createDraftSync(io);
    expect(await sync.save(a.id!)).toMatchObject({ pushed: 1, saved: true });
    expect(published.map((e) => e.tags[0][1])).toEqual([a.id]);
    expect(noteRelayState(loadDrafts()[a.id!])).toBe('synced');
    expect(noteRelayState(loadDrafts()[b.id!])).toBe('pending');
    // One asked for while another goes out waits its turn.
    await Promise.all([sync.sync({ pull: false }), sync.save(b.id!)]);
    expect(published).toHaveLength(2);
  });

  it('closing does not write over a later copy, made Pantry only on another device', async () => {
    const { io, held, published } = fakeRelays();
    io.core = core;
    const r = writeDraft({}, {}, null, note('Soup'), 1000, ids);
    storeDrafts(r.all, r.blanks);
    const sync = createDraftSync(io);
    await sync.sync();
    const phone = { ...published[0], id: 'phone', created_at: published[0].created_at + 1 };
    phone.content = 'enc:' + JSON.stringify({
      kind: 1, content: 'Soup', tags: [['zapcooking-send', 'pantry', '2000']], created_at: 1
    });
    held.push(phone);
    const e = writeDraft(loadDrafts(), {}, r.id, note('Soup, edited'), 3000, ids);
    storeDrafts(e.all, e.blanks);

    expect(await sync.sync({ pull: false })).toMatchObject({ pushed: 0, failed: 0 });
    // Nor when the relays can't be read.
    const query = io.query;
    io.query = async () => { throw new Error('offline'); };
    expect((await sync.sync()).pushed).toBe(0);
    expect((await sync.sync({ pull: false })).pushed).toBe(0);
    io.query = query;
    expect(published).toHaveLength(1);

    await sync.sync();
    expect(Object.values(loadDrafts()).map((d) => d.text)).toContain('Soup, edited');
    expect(Object.values(loadDrafts()).every((d) => d.send?.pantryOnly)).toBe(true);
    for (const w of published.slice(1)) expect(w.content).toContain('pantry');
  });

  it('sends only to the relays that said what they hold', async () => {
    const { io, held, published } = fakeRelays();
    io.core = core;
    const r = writeDraft({}, {}, null, note('Soup'), 1000, ids);
    storeDrafts(r.all, r.blanks);
    const sync = createDraftSync(io);
    await sync.sync();
    held.push({ ...published[0], id: 'phone', created_at: published[0].created_at + 1 });
    const e = writeDraft(loadDrafts(), {}, r.id, note('Soup, edited'), 3000, ids);
    storeDrafts(e.all, e.blanks);
    // The private relay, where drafts are kept, times out; the other has none of them.
    const query = io.query;
    io.query = async (urls) => {
      if (urls.includes('wss://private.test')) throw new Error('timeout');
      return [];
    };
    expect(await sync.sync()).toMatchObject({ pushed: 0, failed: 1 });
    expect(await sync.sync({ pull: false })).toMatchObject({ pushed: 0, failed: 1 });
    expect(published).toHaveLength(1);
    // One of two private relays answers: it goes there.
    io.writeRelays = async () => ['wss://private.test', 'wss://second.test'];
    const to: string[][] = [];
    const publish = io.publish;
    io.publish = async (urls, ev, o) => (to.push(urls), publish(urls, ev, o));
    await sync.sync({ pull: false });
    expect(to).toEqual([['wss://second.test']]);
    io.query = query;
  });

  it('still sends a draft written in after another app deleted it', async () => {
    const { io, held, published } = fakeRelays();
    io.core = core;
    const r = writeDraft({}, {}, null, note('Soup'), 1000, ids);
    storeDrafts(r.all, r.blanks);
    const sync = createDraftSync(io);
    await sync.sync();
    held.push({ ...published[0], id: 'gone', content: '', created_at: published[0].created_at + 1 });
    const e = writeDraft(loadDrafts(), {}, r.id, note('Soup, edited'), 3000, ids);
    storeDrafts(e.all, e.blanks);
    expect(await sync.sync()).toMatchObject({ pushed: 1 });
  });

  const phoneCopy = (of: any, at: number, content = 'Soup from the phone') => ({
    ...of,
    id: `phone${at}`,
    created_at: at,
    content: content && 'enc:' + JSON.stringify({ kind: 1, content, tags: [], created_at: 1 })
  });

  it('sends again once a version it could not open is deleted elsewhere', async () => {
    const { io, held, published } = fakeRelays();
    io.core = core;
    const r = writeDraft({}, {}, null, note('Soup'), 1000, ids);
    storeDrafts(r.all, r.blanks);
    const sync = createDraftSync({
      ...io,
      decrypt: async (c) => (c.includes('phone') ? Promise.reject(new Error('declined')) : c.slice(4))
    });
    await sync.sync();
    const at = published[0].created_at;
    held.push(phoneCopy(published[0], at + 1));
    await sync.sync();
    const e = writeDraft(loadDrafts(), {}, r.id, note('Soup, edited'), 3000, ids);
    storeDrafts(e.all, e.blanks);
    expect((await sync.sync()).pushed).toBe(0);
    held.splice(0, 9, phoneCopy(published[0], at + 2, ''));
    expect((await sync.sync()).pushed).toBe(1);
  });

  it('is older than what another device saves while the signer is waited for', async () => {
    const { io, published } = fakeRelays();
    io.core = core;
    const a = writeDraft({}, {}, null, note('Soup'), 1000, ids);
    const b = writeDraft(a.all, a.blanks, null, note('Bread'), 2000, ids);
    storeDrafts(b.all, b.blanks);
    let saved = 0;
    const encrypt = io.encrypt;
    io.encrypt = async (p, o) => {
      saved ||= Math.floor(io.now() / 1000);
      for (let i = 0; i < 60; i++) io.now();
      return encrypt(p, o);
    };
    await createDraftSync(io).sync({ pull: false });
    expect(published).toHaveLength(2);
    for (const w of published) expect(w.created_at).toBeLessThan(saved);
  });

  it('a deletion waiting to go out does not take a version saved elsewhere since', async () => {
    const { io, held, published } = fakeRelays();
    io.core = core;
    const r = writeDraft({}, {}, null, note('Soup'), 1000, ids);
    storeDrafts(r.all, r.blanks);
    const sync = createDraftSync(io);
    await sync.sync();
    const at = published[0].created_at;
    storeDrafts({}, { [r.id!]: { k: 1, at, queuedAt: at + 1 } });
    held.push(phoneCopy(published[0], at + 5));
    expect((await sync.sync({ pull: false })).blanked).toBe(0);
    expect(published).toHaveLength(1);
    await sync.sync();
    expect(Object.values(loadDrafts()).map((d) => d.text)).toEqual(['Soup from the phone']);
  });

  it('is later than a deletion it was written after, whatever the clocks say', async () => {
    const { io, held, published } = fakeRelays();
    io.core = core;
    const r = writeDraft({}, {}, null, note('Soup'), 1000, ids);
    storeDrafts(r.all, r.blanks);
    const sync = createDraftSync(io);
    await sync.sync();
    const gone = published[0].created_at + 600;
    held.push(phoneCopy(published[0], gone, ''));
    const e = writeDraft(loadDrafts(), {}, r.id, note('Soup, edited'), 3000, ids);
    storeDrafts(e.all, e.blanks);
    await sync.sync();
    expect(published[1].created_at).toBeGreaterThan(gone);
    await sync.sync();
    expect(Object.values(loadDrafts()).map((d) => d.text)).toEqual(['Soup, edited']);
  });

  it('merges a later copy from another device before sending that one', async () => {
    const { io, held, published } = fakeRelays();
    io.core = core;
    const r = writeDraft({}, {}, null, note('Soup'), 1000, ids);
    storeDrafts(r.all, r.blanks);
    const sync = createDraftSync(io);
    await sync.save(r.id!);
    const later = { ...published[0], id: 'phone', created_at: published[0].created_at + 1 };
    later.content = 'enc:' + JSON.stringify({ kind: 1, content: 'Soup from the phone', tags: [], created_at: 1 });
    held.push(later);
    const e = writeDraft(loadDrafts(), {}, r.id, note('Soup, edited'), 3000, ids);
    storeDrafts(e.all, e.blanks);
    const report = await sync.save(r.id!);
    expect(report.saved).toBe(true);
    expect(Object.values(loadDrafts()).map((d) => d.text).sort()).toEqual(['Soup from the phone', 'Soup, edited']);
    expect(loadDrafts()[r.id!].text).toBe('Soup from the phone');
  });

  it('is not called saved when only another one went out', async () => {
    const { io, held, published } = fakeRelays();
    io.core = core;
    const a = writeDraft({}, {}, null, note('Soup'), 1000, ids);
    storeDrafts(a.all, a.blanks);
    const sync = createDraftSync({ ...io, decrypt: async () => Promise.reject(new Error('declined')) });
    await sync.save(a.id!);
    held.push({ ...published[0], id: 'phone', created_at: published[0].created_at + 1 });
    const e = writeDraft(loadDrafts(), {}, a.id, note('Soup, edited'), 3000, ids);
    const b = writeDraft(e.all, e.blanks, null, note('Bread'), 4000, ids);
    storeDrafts(b.all, b.blanks);
    expect(await sync.save(a.id!)).toMatchObject({ pushed: 1, saved: false });
  });

  it('says so when no relay takes it or answers', async () => {
    const { io, published } = fakeRelays();
    io.core = core;
    const r = writeDraft({}, {}, null, note('Soup'), 1000, ids);
    storeDrafts(r.all, r.blanks);
    const sync = createDraftSync({ ...io, publish: async () => Promise.reject(new Error('no')) });
    expect((await sync.save(r.id!)).saved).toBe(false);
    const deaf = createDraftSync({ ...io, query: async () => Promise.reject(new Error('timeout')) });
    expect((await deaf.save(r.id!)).saved).toBe(false);
    expect(published).toHaveLength(0);
  });

  it('an edit pushes again under the same d, replacing the relay copy', async () => {
    const { io, published } = fakeRelays();
    io.core = core;
    let r = writeDraft({}, {}, null, note('Soup'), 1000, ids);
    storeDrafts(r.all, r.blanks);
    const sync = createDraftSync(io);
    await sync.sync();

    r = writeDraft(loadDrafts(), loadBlanks(), r.id, note('Soup weather'), 2000, ids);
    storeDrafts(r.all, r.blanks);
    await sync.sync();

    expect(published.map((e) => e.tags.find((t: string[]) => t[0] === 'd')[1])).toEqual([r.id, r.id]);
    expect(published[1].created_at).toBeGreaterThan(published[0].created_at);
  });

  it('asks once for deletions the signer turned down, until a sync is asked for', async () => {
    const { io } = fakeRelays();
    io.core = core;
    const sync = createDraftSync(io);
    for (const text of ['One', 'Two']) {
      const r = writeDraft(loadDrafts(), loadBlanks(), null, note(text), 1000, ids);
      storeDrafts(r.all, r.blanks);
    }
    await sync.sync();
    for (const id of Object.keys(loadDrafts())) {
      const gone = removeDraft(loadDrafts(), loadBlanks(), id);
      storeDrafts(gone.all, gone.blanks);
    }
    const publish = vi.spyOn(io, 'publish').mockRejectedValue(new Error('User rejected'));
    await sync.sync();
    await sync.sync({ pull: false });
    expect(publish).toHaveBeenCalledTimes(1);
    await sync.sync({ retry: true });
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it('tells the signer someone asked, only when they did', async () => {
    const { io, held } = fakeRelays();
    io.core = core;
    held.push({ id: 'x', pubkey: me, kind: 31234, created_at: 1_700_000_000, content: 'locked', tags: [['d', 'far'], ['k', '1']] });
    const decrypt = vi.spyOn(io, 'decrypt').mockRejectedValue(new Error('denied'));
    const sync = createDraftSync(io);
    await sync.sync();
    expect(decrypt.mock.calls[0][2]!.again).toBeUndefined();
    expect(decrypt.mock.calls[0][2]!.alongside).toBeDefined();
    await sync.sync({ retry: true });
    expect(decrypt.mock.calls[1][2]!.again).toBeDefined();
  });

  it('a posted draft is blanked on the relays and does not come back', async () => {
    const { io, published } = fakeRelays();
    io.core = core;
    const r = writeDraft({}, {}, null, note('Soup'), 1000, ids);
    storeDrafts(r.all, r.blanks);
    const sync = createDraftSync(io);
    await sync.sync();

    const gone = removeDraft(loadDrafts(), loadBlanks(), r.id!);
    storeDrafts(gone.all, gone.blanks);
    expect(await sync.sync()).toMatchObject({ blanked: 1 });

    const blank = published[published.length - 1];
    expect(blank.content).toBe('');
    expect(blank.tags).toContainEqual(['d', r.id]);
    expect(loadDrafts()).toEqual({});
    // Cutoff is retained with sentAt so a lagging relay cannot resurrect the draft,
    // and the next sync does not re-publish the blank.
    expect(loadBlanks()[r.id!]?.sentAt).toBe(blank.created_at);
    const pubCount = published.length;
    expect(await sync.sync()).toMatchObject({ blanked: 0, pulled: 0 });
    expect(published).toHaveLength(pubCount);
  });

  it('does not blank a newer draft another app saved under a queued blank d', async () => {
    const { io, held, published } = fakeRelays();
    io.core = core;
    const r = writeDraft({}, {}, null, note('Soup'), 1000, ids);
    storeDrafts(r.all, r.blanks);
    const sync = createDraftSync(io);
    await sync.sync();
    const firstAt = published[0].created_at;

    // Deleted here at firstAt + 10, while offline so the blank cannot land.
    const gone = removeDraft(loadDrafts(), loadBlanks(), r.id!, (firstAt + 10) * 1000);
    storeDrafts(gone.all, gone.blanks);
    const origPublish = io.publish;
    io.publish = async () => {
      throw new Error('offline');
    };
    await sync.sync({ pull: false });
    expect(loadBlanks()[r.id!]).toBeDefined();

    // Another app saves a newer draft under the same d after the blank was queued.
    io.publish = origPublish;
    held.push({
      id: 'newer-remote',
      pubkey: me,
      kind: 31234,
      created_at: firstAt + 60,
      content: 'enc:' + JSON.stringify({ kind: 1, content: 'Rewritten elsewhere', tags: [], created_at: firstAt + 60 }),
      tags: [['d', r.id!], ['k', '1']]
    });

    const beforePub = published.length;
    const report = await sync.sync();
    expect(report.blanked).toBe(0);
    expect(report.pulled).toBe(1);
    expect(published).toHaveLength(beforePub); // never blanked
    expect(loadDrafts()[r.id!].text).toBe('Rewritten elsewhere');
    expect(loadBlanks()).toEqual({});
  });

  it("never pushes one account's drafts as another's", async () => {
    const { io, published } = fakeRelays();
    io.core = core;
    useDraftScope('d'.repeat(64)); // the store holds another account's drafts
    const r = writeDraft({}, {}, null, note('Not yours'), 1000, ids);
    storeDrafts(r.all, r.blanks);
    expect(await createDraftSync(io).sync()).toEqual({ pushed: 0, blanked: 0, pulled: 0, removed: 0, failed: 0, decrypted: 0 });
    expect(published).toEqual([]);
  });

  it('takes in a Sidecar note draft under its own d, once', async () => {
    const { io, held } = fakeRelays();
    io.core = core;
    held.push({
      id: 'side1',
      pubkey: me,
      kind: 31234,
      created_at: 1_790_000_000,
      content: 'enc:' + JSON.stringify({ kind: 1, content: 'From Sidecar', tags: [], created_at: 1 }),
      tags: [['d', 'sidecar-1790000000-a1b2c3'], ['k', '1']]
    });
    const sync = createDraftSync(io);
    await sync.sync();
    await sync.sync();
    const all = loadDrafts();
    expect(Object.keys(all)).toEqual(['sidecar-1790000000-a1b2c3']);
    expect(all['sidecar-1790000000-a1b2c3'].text).toBe('From Sidecar');
  });

  describe('signer requests', () => {
    const sidecarWrap = (at: number, text: string) => ({
      id: 'side' + at,
      pubkey: me,
      kind: 31234,
      created_at: at,
      content: 'enc:' + JSON.stringify({ kind: 1, content: text, tags: [], created_at: 1 }),
      tags: [['d', 'sidecar-1790000000-a1b2c3'], ['k', '1']]
    });
    function counting(io: SyncIO, fail = false) {
      const asked = { decrypt: 0, query: 0 };
      const decrypt = io.decrypt;
      const query = io.query;
      io.decrypt = async (c) => {
        asked.decrypt++;
        if (fail) throw new Error('refused');
        return decrypt(c);
      };
      io.query = async (r, f) => {
        asked.query++;
        return query(r, f);
      };
      return asked;
    }

    it('opens a version of a draft once, across reloads', async () => {
      const { io, held } = fakeRelays();
      io.core = core;
      held.push(sidecarWrap(1_790_000_000, 'From Sidecar'));
      const asked = counting(io);
      await createDraftSync(io).sync();
      await createDraftSync(io).sync(); // a reload: a new sync, the same store
      await createDraftSync(io).sync();
      expect(asked.decrypt).toBe(1);
    });

    it('opens a newer version when Sidecar edits it', async () => {
      const { io, held } = fakeRelays();
      io.core = core;
      held.push(sidecarWrap(1_790_000_000, 'From Sidecar'));
      const asked = counting(io);
      await createDraftSync(io).sync();
      held.push(sidecarWrap(1_790_000_500, 'From Sidecar, edited'));
      await createDraftSync(io).sync();
      expect(asked.decrypt).toBe(2);
      expect(loadDrafts()['sidecar-1790000000-a1b2c3'].text).toBe('From Sidecar, edited');
    });

    it('never asks to open a draft this device pushed', async () => {
      const { io } = fakeRelays();
      io.core = core;
      const r = writeDraft({}, {}, null, note('Soup'), 1000, ids);
      storeDrafts(r.all, r.blanks);
      const asked = counting(io);
      await createDraftSync(io).sync();
      await createDraftSync(io).sync();
      expect(asked.decrypt).toBe(0);
    });

    it('a refused draft is reported, and asked about again when a sync is asked for', async () => {
      const { io, held } = fakeRelays();
      io.core = core;
      held.push(sidecarWrap(1_790_000_000, 'From Sidecar'));
      const asked = counting(io, true);
      expect((await createDraftSync(io).sync()).unopened).toBe(1);
      expect((await createDraftSync(io).sync()).unopened).toBe(1); // still so, without asking
      expect(asked.decrypt).toBe(1);
      expect((await createDraftSync(io).sync({ retry: true })).unopened).toBe(1);
      expect(asked.decrypt).toBe(2);
      io.decrypt = async (text) => text.slice('enc:'.length);
      expect((await createDraftSync(io).sync({ retry: true })).unopened).toBeUndefined();
      expect(Object.values(loadDrafts()).map((d) => d.text)).toEqual(['From Sidecar']);
    });

    it('a refused draft is asked about again after a day, not on every open', async () => {
      const { io, held } = fakeRelays();
      io.core = core;
      held.push(sidecarWrap(1_790_000_000, 'From Sidecar'));
      const asked = counting(io, true);
      await createDraftSync(io).sync();
      await createDraftSync(io).sync();
      expect(asked.decrypt).toBe(1);
      const now = io.now;
      io.now = () => now() + 25 * 60 * 60 * 1000;
      await createDraftSync(io).sync();
      expect(asked.decrypt).toBe(2);
    });

    it('a draft saved during a running sync is still sent', async () => {
      const { io, published } = fakeRelays();
      io.core = core;
      const sync = createDraftSync(io);
      // Every read held until released (one per relay, asked in parallel).
      const held: (() => void)[] = [];
      let released = false;
      const release = () => {
        released = true;
        held.splice(0).forEach((ok) => ok());
      };
      const query = io.query;
      io.query = async (r, f) => {
        if (!released) await new Promise<void>((ok) => held.push(ok));
        return query(r, f);
      };
      const opening = sync.sync(); // nothing to send yet; now reading
      await new Promise((ok) => setTimeout(ok, 0));
      const r = writeDraft({}, {}, null, note('Soup'), 1000, ids);
      storeDrafts(r.all, r.blanks); // typed, then closed, mid-read
      const closing = sync.sync({ pull: false });
      release();
      await opening;
      await closing;
      expect(published).toHaveLength(1);
      expect(published[0].tags).toContainEqual(['d', r.id]);
    });

    it('closing sends what changed and opens nothing', async () => {
      const { io, published } = fakeRelays();
      io.core = core;
      const r = writeDraft({}, {}, null, note('Soup'), 1000, ids);
      storeDrafts(r.all, r.blanks);
      const asked = counting(io);
      expect(await createDraftSync(io).sync({ pull: false })).toMatchObject({ pushed: 1 });
      expect(published).toHaveLength(1);
      expect(asked.decrypt).toBe(0);
    });
  });

  describe('staged media', () => {
    const stagedSlot = (localId = 'staged-1', extra: Record<string, unknown> = {}) => ({
      localId,
      isVideo: false,
      mime: 'image/jpeg',
      name: 'photo.jpg',
      ...extra
    });

    it('detects staged media and treats a staged-only draft as having content', () => {
      expect(hasStagedMedia([])).toBe(false);
      expect(hasStagedMedia([{ url: 'https://img.example/a.jpg' }])).toBe(false);
      expect(hasStagedMedia([stagedSlot()])).toBe(true);
      expect(hasStagedMedia([{ localId: 'staged-1', url: 'https://img.example/a.jpg' }])).toBe(false);

      expect(draftHasContent({ text: '', media: [stagedSlot()], poll: null })).toBe(true);
      expect(draftHasContent({ text: '', media: [], poll: null })).toBe(false);
    });

    it('changes contentSum when memeRev increments on a staged picture', () => {
      const before = contentSum(note('', [stagedSlot('s1')]));
      const memed = contentSum(note('', [stagedSlot('s1', { memed: true, memeRev: 1 })]));
      const rememed = contentSum(note('', [stagedSlot('s1', { memed: true, memeRev: 2 })]));
      expect(memed).not.toBe(before);
      expect(rememed).not.toBe(memed);
    });

    it('keeps staged drafts off relays until their pictures are uploaded', async () => {
      const { io, published } = fakeRelays();
      io.core = core;
      const r = writeDraft({}, {}, null, note('Meme draft', [stagedSlot('s1')]), 1000, ids);
      storeDrafts(r.all, r.blanks);
      expect(needsPush(r.all[r.id!])).toBe(false);

      const sync = createDraftSync(io);
      expect(await sync.sync({ pull: false })).toMatchObject({ pushed: 0, failed: 0 });
      expect(published).toHaveLength(0);

      // Once the picture uploads (localId replaced by url), sync pushes the draft.
      const uploaded = writeDraft(
        loadDrafts(),
        loadBlanks(),
        r.id,
        note('Meme draft', [{ url: 'https://img.example/meme.jpg', isVideo: false }]),
        2000,
        ids
      );
      storeDrafts(uploaded.all, uploaded.blanks);
      expect(needsPush(uploaded.all[r.id!])).toBe(true);
      expect(await sync.sync({ pull: false })).toMatchObject({ pushed: 1, failed: 0 });
      expect(published).toHaveLength(1);
    });

    it('preserves local staged drafts alongside newer remote edits without losing staged pictures or remote text', () => {
      const r = writeDraft({}, {}, null, note('Local with staged', [stagedSlot('s1')]), 1000, ids);
      const id = r.id!;
      const localDraft = {
        ...r.all[id],
        relay: { d: id, k: 1, at: 100, sum: 'older-sum' }
      };
      const all: DraftMap = { [id]: localDraft };

      // Same/older remote version does not ask to decrypt
      expect(needsDecrypt({ d: id, at: 100 }, all, {}, {}, 300_000)).toBe(false);
      // Newer remote version IS decrypted so it is not silently overwritten
      expect(needsDecrypt({ d: id, at: 200 }, all, {}, {}, 300_000)).toBe(true);
      const merged = mergeRemote(
        all,
        {},
        [{ d: id, k: 1, at: 200, fields: note('Remote edit') }],
        [],
        ids
      );
      const forkId = merged.forked[id];
      expect(forkId).toBeTruthy();
      expect(merged.all[id].text).toBe('Remote edit');
      expect(merged.all[forkId].text).toBe('Local with staged');
      expect(hasStagedMedia(merged.all[forkId].media)).toBe(true);
      expect(merged.all[forkId].relay).toBeUndefined();
    });

    it('preserves a newer remote draft when the user edits the local copy before sync completes', async () => {
      const { io, held, published } = fakeRelays();
      io.core = core;
      // Start with v1 synced on relays at t1
      const r = writeDraft({}, {}, null, note('v1'), 1000, ids);
      storeDrafts(r.all, r.blanks);
      const sync = createDraftSync(io);
      await sync.sync();
      const firstAt = published[0].created_at;

      // Another device pushes v2 to relays
      held.push({
        id: 'other-device-v2',
        pubkey: me,
        kind: 31234,
        created_at: firstAt + 60,
        content: 'enc:' + JSON.stringify({ kind: 1, content: 'v2 from phone', tags: [], created_at: firstAt + 60 }),
        tags: [['d', r.id!], ['k', '1']]
      });

      // Locally user edits v1 before pull has run
      const edited = writeDraft(loadDrafts(), loadBlanks(), r.id, note('v1 edited on laptop'), 2000, ids);
      storeDrafts(edited.all, edited.blanks);

      const report = await sync.sync();
      const forkId = report.forked?.[r.id!];
      expect(forkId).toBeTruthy();
      const all = loadDrafts();
      // Newer remote draft stays intact under the original id
      expect(all[r.id!].text).toBe('v2 from phone');
      // Local edit is kept under a new draft id and pushed under that new id (never overwriting r.id!)
      expect(all[forkId!].text).toBe('v1 edited on laptop');
      const lastPublishedD = published[published.length - 1].tags.find((t: string[]) => t[0] === 'd')?.[1];
      expect(lastPublishedD).toBe(forkId);
    });

    it('collects drafts across all account scopes for orphan sweeps and returns null when storage is unreadable', () => {
      const acctA = 'a'.repeat(64);
      const acctB = 'b'.repeat(64);
      useDraftScope(acctA);
      const rA = writeDraft({}, {}, null, note('A', [stagedSlot('a-staged')]), 1000, ids);
      storeDrafts(rA.all, rA.blanks);

      useDraftScope(acctB);
      const rB = writeDraft({}, {}, null, note('B', [stagedSlot('b-staged')]), 2000, ids);
      storeDrafts(rB.all, rB.blanks);

      const combined = loadAllScopedDrafts();
      expect(combined).not.toBeNull();
      const localIds = Object.values(combined!).flatMap((d) =>
        (d.media || []).map((m) => m.localId).filter(Boolean)
      );
      expect(localIds).toContain('a-staged');
      expect(localIds).toContain('b-staged');

      // Malformed JSON in any scope fails closed (returns null) so sweep skips deletion
      store.set('zapcooking_composer_drafts_v1:corrupt', '{not-json');
      expect(loadAllScopedDrafts()).toBeNull();
      store.delete('zapcooking_composer_drafts_v1:corrupt');

      // Blocked localStorage throws -> returns null
      const origKey = localStorage.key;
      localStorage.key = () => {
        throw new Error('SecurityError');
      };
      try {
        expect(loadAllScopedDrafts()).toBeNull();
      } finally {
        localStorage.key = origKey;
      }
    });
  });

  describe('copilot review hardening', () => {
    it('aborts push and blank before encrypting or publishing if account switches during relay lookup', async () => {
      const { io, published } = fakeRelays();
      io.core = core;
      let active = me;
      io.selfPubkey = () => active;
      const encryptSpy = vi.fn(io.encrypt);
      io.encrypt = encryptSpy;

      const r = writeDraft({}, {}, null, note('Secret for A'), 1000, ids);
      storeDrafts(r.all, r.blanks);

      io.writeRelays = async () => {
        // Account switches mid-lookup
        active = 'b'.repeat(64);
        return ['wss://drafts.example'];
      };

      const sync = createDraftSync(io);
      const report = await sync.sync({ pull: false });
      expect(report.pushed).toBe(0);
      expect(encryptSpy).not.toHaveBeenCalled();
      expect(published).toHaveLength(0);
    });

    it('tracks pagination progress per relay even when relay B duplicates relay A page 1', async () => {
      const { io } = fakeRelays();
      io.core = core;
      io.readRelays = async () => ['wss://fast.relay', 'wss://deep.relay'];

      // 50 identical newer events on both relays, plus an older draft ONLY on deep.relay page 2
      const sharedPage1 = Array.from({ length: 50 }, (_, i) => ({
        id: `shared-${i}`,
        pubkey: me,
        kind: 31234,
        created_at: 2000 - i,
        content: '',
        tags: [['d', `blank-${i}`], ['k', '1']]
      }));
      const olderUnique = {
        id: 'deep-older',
        pubkey: me,
        kind: 31234,
        created_at: 1000,
        content: 'enc:' + JSON.stringify({ kind: 1, content: 'Only on deep relay', tags: [], created_at: 1000 }),
        tags: [['d', 'deep-draft'], ['k', '1']]
      };

      io.query = async (relays, filter) => {
        const url = relays[0];
        if (filter.kinds && (filter.kinds as number[])[0] === 5) return [];
        const until = filter.until as number | undefined;
        if (url === 'wss://fast.relay') {
          return until === undefined ? sharedPage1 : [];
        }
        if (url === 'wss://deep.relay') {
          return until === undefined ? sharedPage1 : [olderUnique];
        }
        return [];
      };

      const report = await createDraftSync(io).sync();
      expect(report.pulled).toBe(1);
      expect(loadDrafts()['deep-draft']?.text).toBe('Only on deep relay');
    });

    it('queues a deletion covering the published version if a new draft is deleted while its first publish is in flight', async () => {
      const { io, published } = fakeRelays();
      io.core = core;
      const r = writeDraft({}, {}, null, note('Ephemeral'), 1000, ids);
      storeDrafts(r.all, r.blanks);

      const origPublish = io.publish;
      let deletedDuringFirstPush = false;
      io.publish = async (relays, ev, opts) => {
        if (!deletedDuringFirstPush && ev.content) {
          deletedDuringFirstPush = true;
          // User deletes the draft locally before the first publish ack returns
          const gone = removeDraft(loadDrafts(), loadBlanks(), r.id!);
          storeDrafts(gone.all, gone.blanks);
        }
        return origPublish(relays, ev, opts);
      };

      const sync = createDraftSync(io);
      const report = await sync.sync({ pull: false });
      expect(report.pushed).toBe(1);
      // The newly queued blank is also published in the blanking pass of the same sync
      expect(report.blanked).toBe(1);
      expect(published[published.length - 1].content).toBe('');
      expect(published[published.length - 1].tags).toContainEqual(['d', r.id!]);
      expect(loadDrafts()[r.id!]).toBeUndefined();
      expect(loadBlanks()[r.id!]?.sentAt).toBeDefined();
    });

    it('retains acknowledged blank cutoff so a lagging relay cannot resurrect the deleted draft', async () => {
      const { io, held } = fakeRelays();
      io.core = core;
      const r = writeDraft({}, {}, null, note('To delete'), 1000, ids);
      storeDrafts(r.all, r.blanks);
      const sync = createDraftSync(io);
      await sync.sync();

      const originalWrap = held[0];
      const gone = removeDraft(loadDrafts(), loadBlanks(), r.id!);
      storeDrafts(gone.all, gone.blanks);
      await sync.sync({ pull: false });

      // Simulate a subsequent pull reaching only a lagging relay that still only holds the old wrap
      io.query = async (_relays, filter) => {
        if (filter.kinds && (filter.kinds as number[])[0] === 5) return [];
        return [originalWrap];
      };
      const report = await sync.sync();
      expect(report.pulled).toBe(0);
      expect(report.decrypted).toBe(0);
      expect(loadDrafts()[r.id!]).toBeUndefined();
    });

    it('keeps dry-run sync read-only without recording relay pointers or clearing pending blanks', async () => {
      const { io } = fakeRelays();
      io.core = core;
      io.publish = async () => ({ dryRun: true });

      const r = writeDraft({}, {}, null, note('Unsent'), 1000, ids);
      const withBlank = {
        ...r.blanks,
        'old-d': { k: 1, at: 500, queuedAt: 600 }
      };
      storeDrafts(r.all, withBlank);

      const report = await createDraftSync(io).sync({ pull: false });
      expect(report.pushed).toBe(0);
      expect(report.blanked).toBe(0);
      expect(loadDrafts()[r.id!]?.relay).toBeUndefined();
      expect(loadBlanks()['old-d']?.sentAt).toBeUndefined();
    });
  });
});

describe('an untouched draft keeps its time', () => {
  it('saving the same content again keeps updatedAt; an edit moves it', () => {
    let r = writeDraft({}, {}, null, note('Soup'), 1000, ids);
    r = writeDraft(r.all, r.blanks, r.id, note('Soup'), 9000, ids); // opened, Sync now, tab switch
    expect(r.all[r.id!].updatedAt).toBe(1000);
    r = writeDraft(r.all, r.blanks, r.id, note('Soup weather'), 12000, ids);
    expect(r.all[r.id!].updatedAt).toBe(12000);
  });

  it('a relay draft saved unchanged keeps the time it came with', () => {
    const merged = mergeRemote({}, {}, [{ d: 'sidecar-1', k: 1, at: 1_790_000_000, fields: note('From Sidecar') }]);
    const r = writeDraft(merged.all, merged.blanks, 'sidecar-1', note('From Sidecar'), 1_800_000_000_000, ids);
    expect(r.all['sidecar-1'].updatedAt).toBe(1_790_000_000_000);
    expect(needsPush(r.all['sidecar-1'])).toBe(false);
  });
});

describe('drafts deleted in another app', () => {
  const pulled = () =>
    mergeRemote({}, {}, [{ d: 'sidecar-1', k: 1, at: 100, fields: note('From Sidecar') }]);

  it('a deletion newer than the copy held here removes it', () => {
    const { all } = pulled();
    expect(mergeRemote(all, {}, [], [{ d: 'sidecar-1', at: 200 }]).all).toEqual({});
  });

  it('a deletion older than the copy held here leaves it', () => {
    const { all } = pulled();
    expect(Object.keys(mergeRemote(all, {}, [], [{ d: 'sidecar-1', at: 50 }]).all)).toEqual(['sidecar-1']);
  });

  it('a local edit not yet pushed survives the deletion', () => {
    const { all } = pulled();
    const edited = writeDraft(all, {}, 'sidecar-1', note('Edited here'), 150_000, ids).all;
    expect(mergeRemote(edited, {}, [], [{ d: 'sidecar-1', at: 200 }]).all['sidecar-1'].text).toBe('Edited here');
  });

  it('a draft that never reached the relays is not touched', () => {
    const r = writeDraft({}, {}, null, note('Local only'), 1000, ids);
    expect(mergeRemote(r.all, {}, [], [{ d: r.id!, at: 999_999 }]).all).toEqual(r.all);
  });

  it('reads blanks and NIP-09 deletions from the wraps', () => {
    const me = 'e'.repeat(64);
    const w = (d: string, at: number, content: string) => ({
      id: d + at,
      pubkey: me,
      kind: 31234,
      created_at: at,
      content,
      tags: [['d', d], ['k', '1111']]
    });
    expect(blankedWraps([w('a', 1, 'x'), w('a', 2, ''), w('b', 2, ''), w('b', 3, 'y')], me)).toEqual([
      { d: 'a', at: 2 }
    ]);
    const del = (at: number, a: string, pubkey = me) => ({
      id: 'del' + at,
      pubkey,
      kind: 5,
      created_at: at,
      content: '',
      tags: [['a', a]]
    });
    expect(
      nip09Deletions(
        [del(5, `31234:${me}:a`), del(9, `31234:${me}:a`), del(7, `30023:${me}:b`), del(8, `31234:${'f'.repeat(64)}:c`, 'f'.repeat(64))],
        me
      )
    ).toEqual([{ d: 'a', at: 9 }]);
  });
});

describe('sync: deletions and reading every wrap', () => {
  const me = 'c'.repeat(64);
  beforeEach(() => useDraftScope(me));

  function relays() {
    const held: any[] = [];
    const filters: any[] = [];
    let clock = 1_800_000_000_000;
    const io: SyncIO = {
      core,
      NT: nostrTools,
      selfPubkey: () => me,
      encrypt: async (p) => 'enc:' + p,
      decrypt: async (c) => (c.startsWith('enc:') ? c.slice(4) : c),
      writeRelays: async () => ['wss://private.test'],
      readRelays: async () => ['wss://private.test', 'wss://write.test'],
      publish: async (_r, e) => void held.push({ ...e, id: `pub${held.length}`, pubkey: me }),
      // A relay as a relay answers: by kind, #a, until, newest first, capped at limit.
      query: async (r, f: any) => {
        filters.push({ relays: r, ...f });
        let out = held.filter((e) => f.kinds.includes(e.kind));
        if (f['#a']) out = out.filter((e) => e.tags.some((t: string[]) => t[0] === 'a' && f['#a'].includes(t[1])));
        if (f.until !== undefined) out = out.filter((e) => e.created_at <= f.until);
        out.sort((a, b) => b.created_at - a.created_at);
        return f.limit ? out.slice(0, f.limit) : out;
      },
      now: () => (clock += 1000)
    };
    return { io, held, filters };
  }
  const sidecarWrap = (d: string, at: number, content: string) => ({
    id: `${d}@${at}`,
    pubkey: me,
    kind: 31234,
    created_at: at,
    content,
    tags: [['d', d], ['k', '1']]
  });
  const sealed = (text: string) => 'enc:' + JSON.stringify({ kind: 1, content: text, tags: [], created_at: 1 });

  async function pulledOnce(held: any[], io: SyncIO) {
    held.push(sidecarWrap('sidecar-1', 1_790_000_000, sealed('From Sidecar')));
    const sync = createDraftSync(io);
    await sync.sync();
    expect(Object.keys(loadDrafts())).toEqual(['sidecar-1']);
    return sync;
  }

  it('a draft Sidecar blanked is removed here', async () => {
    const { io, held } = relays();
    const sync = await pulledOnce(held, io);
    held.push(sidecarWrap('sidecar-1', 1_790_000_100, ''));
    expect(await sync.sync()).toMatchObject({ removed: 1, blanked: 0 });
    expect(loadDrafts()).toEqual({});
  });

  it('a draft iOS deleted (an encrypted, empty inner note) is removed here', async () => {
    const { io, held } = relays();
    const sync = await pulledOnce(held, io);
    held.push(sidecarWrap('sidecar-1', 1_790_000_100, 'enc:' + JSON.stringify({ kind: 1, content: '', tags: [], created_at: 2 })));
    expect(await sync.sync()).toMatchObject({ removed: 1 });
    expect(loadDrafts()).toEqual({});
  });

  it('a draft deleted with NIP-09, gone from the relays entirely, is removed here', async () => {
    const { io, held } = relays();
    const sync = await pulledOnce(held, io);
    held.length = 0; // the relay honored the deletion: neither copy is left
    held.push({ id: 'k5', pubkey: me, kind: 5, created_at: 1_790_000_100, content: '', tags: [['a', `31234:${me}:sidecar-1`]] });
    expect(await sync.sync()).toMatchObject({ removed: 1 });
    expect(loadDrafts()).toEqual({});
  });

  it('a draft edited here since the deletion is kept, and goes up again', async () => {
    const { io, held } = relays();
    const sync = await pulledOnce(held, io);
    const r = writeDraft(loadDrafts(), loadBlanks(), 'sidecar-1', note('Still writing'), Date.now(), ids);
    storeDrafts(r.all, r.blanks);
    held.push(sidecarWrap('sidecar-1', 1_790_000_100, ''));
    await sync.sync();
    expect(loadDrafts()['sidecar-1'].text).toBe('Still writing');
  });

  it('asks each relay on its own, without #k, and pages past the first 200', async () => {
    const { io, held, filters } = relays();
    for (let i = 0; i < 260; i++) held.push(sidecarWrap(`old-${i}`, 1_700_000_000 + i, ''));
    held.push(sidecarWrap('oldest-live', 1_600_000_000, sealed('Way back')));
    await createDraftSync(io).sync();
    expect(loadDrafts()['oldest-live']?.text).toBe('Way back');
    const wrapQueries = filters.filter((f) => f.kinds.includes(31234));
    expect(wrapQueries.every((f) => f.relays.length === 1 && !('#k' in f))).toBe(true);
    expect(new Set(wrapQueries.map((f) => f.relays[0]))).toEqual(new Set(['wss://private.test', 'wss://write.test']));
    expect(wrapQueries.some((f) => f.until !== undefined)).toBe(true);
  });

  it('one relay failing does not fail the read', async () => {
    const { io, held } = relays();
    held.push(sidecarWrap('sidecar-1', 1_790_000_000, sealed('From Sidecar')));
    const query = io.query;
    io.query = async (r, f) => {
      if (r[0] === 'wss://write.test') throw new Error('timeout');
      return query(r, f);
    };
    expect(await createDraftSync(io).sync()).toMatchObject({ failed: 0, pulled: 1 });
  });

  it('editing while a push is in flight does not create a false second copy on the next sync', async () => {
    const { io, held } = relays();
    let nowMs = 1_790_000_000_000;
    io.now = () => nowMs;

    const r = writeDraft({}, {}, 'd1', note('Soup'), nowMs, ids);
    storeDrafts(r.all, r.blanks);

    // Edit the draft to "Soup weather" while the push of "Soup" is mid-flight.
    const origPublish = io.publish;
    let editedDuringPush = false;
    io.publish = async (urls, ev, opts) => {
      if (!editedDuringPush) {
        editedDuringPush = true;
        const edited = writeDraft(loadDrafts(), loadBlanks(), 'd1', note('Soup weather'), nowMs + 500, ids);
        storeDrafts(edited.all, edited.blanks);
      }
      return origPublish(urls, ev, opts);
    };

    const sync = createDraftSync(io);
    const first = await sync.sync({ pull: false });
    expect(first.pushed).toBe(1);

    // Relay pointer records the sent version ("Soup"), so local "Soup weather" still needs push.
    const afterFirst = loadDrafts()['d1'];
    expect(afterFirst.text).toBe('Soup weather');
    expect(afterFirst.relay?.at).toBe(1_790_000_000);
    expect(afterFirst.relay?.sum).toBe(contentSum(note('Soup')));
    expect(needsPush(afterFirst)).toBe(true);

    // Next sync pulls our own "Soup" wrap back: must NOT fork a second draft,
    // and must push "Soup weather" cleanly.
    nowMs += 2_000;
    const second = await sync.sync({ pull: true });
    expect(second.forked).toBeUndefined();
    expect(second.pushed).toBe(1);
    const finalDrafts = loadDrafts();
    expect(Object.keys(finalDrafts)).toEqual(['d1']);
    expect(finalDrafts['d1'].text).toBe('Soup weather');
    expect(held.length).toBe(2);
  });

  it('refusing or timing out while decrypting a newer remote copy stops local edits from overwriting it', async () => {
    const { io, held } = relays();
    let nowMs = 1_790_000_200_000;
    io.now = () => nowMs;

    // Seed an older synced local draft, then edit it locally.
    const seeded = writeDraft({}, {}, 'sidecar-1', note('Old text'), 1_790_000_000_000, ids);
    seeded.all['sidecar-1'].relay = {
      d: 'sidecar-1',
      k: 1,
      at: 1_790_000_000,
      sum: contentSum(note('Old text'))
    };
    const edited = writeDraft(seeded.all, seeded.blanks, 'sidecar-1', note('Local offline edit'), nowMs, ids);
    storeDrafts(edited.all, edited.blanks);

    // Relay holds a newer remote copy that fails to decrypt (signer refused).
    held.push(sidecarWrap('sidecar-1', 1_790_000_100, sealed('Newer from phone')));
    const origDecrypt = io.decrypt;
    let refuseDecrypt = true;
    io.decrypt = async (ct, owner) => {
      if (refuseDecrypt) throw new Error('signer refused');
      return origDecrypt(ct, owner);
    };

    const sync = createDraftSync(io);
    const first = await sync.sync({ pull: true });
    expect(first.pushed).toBe(0);
    expect(held).toHaveLength(1); // local edit did NOT overwrite the unopened remote copy

    // Even a close-time push-only sync must not overwrite the unopened newer remote copy.
    const pushOnly = await sync.sync({ pull: false });
    expect(pushOnly.pushed).toBe(0);
    expect(held).toHaveLength(1);

    // Once the retry window passes and the signer allows decrypt, both copies are preserved.
    refuseDecrypt = false;
    nowMs += 25 * 60 * 60 * 1000;
    const retry = await sync.sync({ pull: true });
    expect(retry.forked?.['sidecar-1']).toBeTruthy();
    expect(retry.pushed).toBe(1);
    const texts = Object.values(loadDrafts()).map((d) => d.text).sort();
    expect(texts).toEqual(['Local offline edit', 'Newer from phone']);
  });
});

describe('hasUnopenedRemote and post-close uploaded media patching', () => {
  it('hasUnopenedRemote is true only when a failed decrypt is newer than the local relay pointer', () => {
    expect(
      hasUnopenedRemote(
        { id: 'd1', relay: { d: 'd1', k: 1, at: 100, sum: 'abc' } },
        { d1: { at: 200, retryAt: 999 } }
      )
    ).toBe(true);
    expect(
      hasUnopenedRemote(
        { id: 'd1', relay: { d: 'd1', k: 1, at: 200, sum: 'abc' } },
        { d1: { at: 200, retryAt: 999 } }
      )
    ).toBe(false);
    expect(
      hasUnopenedRemote(
        { id: 'd1', relay: { d: 'd1', k: 1, at: 100, sum: 'abc' } },
        { d1: { at: 200 } }
      )
    ).toBe(false);
  });

  it('patches finished upload URLs by localId without clobbering newer text or alt', () => {
    const base = writeDraft(
      {},
      {},
      'd1',
      {
        kind: 'note',
        text: 'Original text\n\nNew paragraph added after reopen',
        media: [{ localId: 'loc-1', name: 'pic.jpg', alt: 'Updated alt text', isVideo: false }],
        poll: null
      },
      1000,
      ids
    );
    storeDrafts(base.all, base.blanks);

    const changed = patchUploadedMediaInStoredDraft('d1', [
      {
        localId: 'loc-1',
        media: {
          url: 'https://cdn.example/uploaded.jpg',
          mime: 'image/jpeg',
          dim: '800x600',
          isVideo: false
        }
      }
    ]);
    expect(changed).toBe(true);
    const stored = loadDrafts()['d1'];
    expect(stored.text).toBe('Original text\n\nNew paragraph added after reopen');
    expect(stored.media).toEqual([
      {
        url: 'https://cdn.example/uploaded.jpg',
        alt: 'Updated alt text',
        mime: 'image/jpeg',
        dim: '800x600',
        isVideo: false
      }
    ]);
  });

  it('does not resurrect a draft deleted while an upload was in flight', () => {
    const res = patchUploadedMediaInDraft({}, 'deleted-draft', [
      {
        localId: 'loc-1',
        media: { url: 'https://cdn.example/uploaded.jpg', isVideo: false }
      }
    ]);
    expect(res.changed).toBe(false);
    expect(res.all).toEqual({});
  });
});

describe('adoptAnonDrafts on sign-in', () => {
  it('moves signed-out drafts into the signed-in account and clears the anon slot', () => {
    const pk = 'f'.repeat(64);
    useDraftScope('');
    const anon = writeDraft({}, {}, null, note('Written while signed out'), 1000, ids);
    storeDrafts(anon.all, anon.blanks, '');

    // Signed-in account already holds a draft of its own
    useDraftScope(pk);
    const existing = writeDraft({}, {}, null, note('Already signed in'), 2000, ids);
    storeDrafts(existing.all, existing.blanks, pk);

    const moved = adoptAnonDrafts(pk, ids);
    expect(moved).toBe(1);

    const ownerDrafts = loadDrafts(pk);
    expect(Object.values(ownerDrafts).map((d) => d.text).sort()).toEqual([
      'Already signed in',
      'Written while signed out'
    ]);
    // Anon slot is cleared so the next signed-out visitor does not see the draft
    expect(loadDrafts('')).toEqual({});
    // Second call is a no-op
    expect(adoptAnonDrafts(pk, ids)).toBe(0);
  });

  it('keeps anon drafts untouched when writing to the signed-in account fails', () => {
    const pk = 'e'.repeat(64);
    useDraftScope('');
    const anon = writeDraft({}, {}, null, note('Do not lose me'), 1000, ids);
    storeDrafts(anon.all, anon.blanks, '');

    const origSet = localStorage.setItem;
    localStorage.setItem = () => {
      throw new DOMException('quota', 'QuotaExceededError');
    };
    try {
      expect(adoptAnonDrafts(pk, ids)).toBe(0);
    } finally {
      localStorage.setItem = origSet;
    }
    expect(Object.values(loadDrafts('')).map((d) => d.text)).toEqual(['Do not lose me']);
  });
});

describe('how a draft is sent', () => {
  const me = 'a'.repeat(64);
  const fields = { kind: 'note' as const, text: 'Soup', media: [], poll: null };
  const pantry = { pantryOnly: true as const };
  /** What another device reads from this one's copy. */
  const inner = (d: Partial<ComposerDraft>) =>
    buildInner({ id: 'n1', createdAt: 1, updatedAt: 1, ...fields, ...d } as ComposerDraft, {
      core,
      selfPubkey: me,
      NT: nostrTools,
      nowSecs: 50
    })!;
  const read = (d: Partial<ComposerDraft>, k = 1) => parseInner(inner(d), k, { core, selfPubkey: me })!;

  /** Two devices and the relay copy between them. */
  let relayAt = 1;
  const pointer = (d: ComposerDraft) => ({ d: 'n1', k: 1, at: relayAt, sum: contentSum(d), words: wordsSum(d) });
  let copy: DraftFields;
  const push = (all: DraftMap): DraftMap => {
    relayAt++;
    copy = read(all.n1);
    return { ...all, n1: { ...all.n1, relay: pointer(all.n1) } };
  };
  const pull = (all: DraftMap) => mergeRemote(all, {}, [{ d: 'n1', k: 1, at: relayAt, fields: copy }]).all;
  const save = (all: DraftMap, now: number, change: Partial<DraftFields>) =>
    writeDraft(all, {}, 'n1', { ...fields, ...all.n1, ...change }, now).all;
  const both = (send?: SendChoices) => push(save({}, 1000, { send }));

  it('stays with it through a save that does not mention it, and another app\'s edit', () => {
    let a = both(pantry);
    a = writeDraft(a, {}, 'n1', { ...fields, text: 'Soup!' }, 2000).all;
    expect(a.n1.send).toMatchObject(pantry);
    a = push(a);
    relayAt++;
    copy = { ...fields, text: 'From another app' };
    a = pull(a);
    expect(a.n1).toMatchObject({ text: 'From another app', send: pantry });
    expect(needsPush(a.n1)).toBe(true); // back up, for the other devices
  });

  it('goes to a second device, all but the time', () => {
    const relays = ['wss://b.example', 'wss://a.example/'];
    for (const has of [{ ...pantry, sensitive: true, sensitiveAt: 9 }, { relays }, { sensitive: true, sensitiveAt: 9 }] as SendChoices[]) {
      const a = both({ ...has, publishAt: 99 });
      const b = pull({});
      const { publishAt, ...rest } = a.n1.send!;
      expect(publishAt).toBe(99);
      expect(b.n1.send).toEqual(rest);
      expect(needsPush(b.n1)).toBe(false);
      const poll = { kind: 'poll' as const, poll: { options: ['a', 'b'], multiple: false }, send: rest };
      expect(read(poll, 1068).send).toEqual(rest);
    }
  });

  it("has an end for another app's poll, or says there is none", () => {
    const poll = (...tags: string[][]) =>
      parseInner({ kind: 1068, content: 'Which?', tags: [['option', '1', 'a'], ...tags] }, 1068, { core, selfPubkey: me })!
        .poll!.ends;
    expect(poll()).toEqual({ kind: 'none' });
    expect(poll(['endsAt', '99'])).toEqual({ kind: 'at', at: 99 });
    expect(poll(['zc-ends', '{'])).toEqual({ kind: 'none' });
    expect(poll(['zc-ends', '{"kind":"in","secs":60}'])).toEqual({ kind: 'in', secs: 60 });
  });

  it('adds nothing to a draft sent the usual way', () => {
    const tags = JSON.stringify(inner({}).tags);
    expect(JSON.stringify(inner({ send: { publishAt: 99 } }).tags)).toBe(tags);
    expect(tags).not.toContain('zapcooking-');
    expect(contentSum({ ...fields, send: { publishAt: 99 } })).toBe(contentSum(fields));
  });

  it('is put back to all relays on the other device too, and only then', () => {
    let a = both(pantry);
    let b = pull({});
    a = push(save(a, 2000, { send: { audienceAt: 2000 } }));
    b = pull(b);
    expect(b.n1.send?.pantryOnly).toBeUndefined();
    expect(needsPush(b.n1)).toBe(false);
    // Pantry only again there; an edit here with the older choice does not undo it.
    b = push(save(b, 3000, { send: { ...pantry, audienceAt: 3000 } }));
    push(save(a, 4000, { text: 'Soup, edited' }));
    b = pull(b);
    expect(b.n1).toMatchObject({ text: 'Soup, edited', send: pantry });
  });

  it('is not made public by the sensitive flag changing elsewhere', () => {
    for (const had of [undefined, { sensitive: true as const, sensitiveAt: 1000 }]) {
      const a = both(had);
      let b = push(save(pull({}), 2000, { send: { ...had, ...pantry, audienceAt: 2000 } }));
      push(save(a, 3000, { send: { ...(had ? {} : { sensitive: true }), sensitiveAt: 3000 } }));
      b = pull(b);
      expect(b.n1.send).toMatchObject(pantry);
      expect(!!b.n1.send!.sensitive).toBe(!had);
    }
  });

  it("takes another app's warning, and it can be switched off again", () => {
    let a = both();
    relayAt++;
    copy = { ...fields, send: { sensitive: true } };
    a = pull(a);
    expect(a.n1.send?.sensitive).toBe(true);
    const at = relayAt * 1000 + 1;
    a = save(a, at, { send: { sensitiveAt: at } });
    expect(a.n1.send?.sensitive).toBeUndefined();
    const b = pull(push(a));
    expect(b.n1.send?.sensitive).toBeUndefined();
  });

  it('is not undone by a save that knows only an older choice', () => {
    const a = both({ ...pantry, audienceAt: 5000, publishAt: 99 });
    expect(save(a, 9000, { text: 'Soup!', send: { sensitive: true, sensitiveAt: 9000 } }).n1.send).toEqual({
      ...pantry,
      audienceAt: 5000,
      sensitive: true,
      sensitiveAt: 9000
    });
  });

  it('settles on one of two choices with no time on them, the narrower', () => {
    const relays = { relays: ['wss://a.example'] };
    const others = { relays: ['wss://b.example'] };
    for (const [x, y, wins] of [[relays, pantry, pantry], [{}, relays, relays], [others, relays, relays]] as SendChoices[][]) {
      expect(mergeSend(x, y)).toEqual(wins);
      expect(mergeSend(y, x)).toEqual(wins);
    }
  });

  it('goes along when both devices wrote on it and it becomes two drafts', () => {
    const a = both();
    const b = save(pull({}), 3000, { text: 'Soup more' });
    push(save(a, 2000, { text: 'Soup, theirs', send: pantry }));
    const drafts = Object.values(pull(b));
    expect(drafts.map((d) => d.text).sort()).toEqual(['Soup more', 'Soup, theirs']);
    for (const d of drafts) expect(d.send).toMatchObject(pantry);
  });

  it('is no reason for two drafts by itself, nor to bring a deleted one back', () => {
    const a = both();
    const b = save(pull({}), 2000, { send: pantry });
    expect(needsPush(b.n1)).toBe(true);
    push(save(a, 3000, { text: 'Soup, edited' }));
    const merged = pull(b);
    expect(Object.keys(merged)).toEqual(['n1']);
    expect(merged.n1).toMatchObject({ text: 'Soup, edited', send: pantry });
    expect(mergeRemote(b, {}, [], [{ d: 'n1', at: relayAt + 5 }]).all).toEqual({});
  });
});
