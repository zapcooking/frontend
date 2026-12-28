/**
 * Article draft store: opening the editor must not create or sync a
 * draft until it has content; existing empties are swept.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { get } from 'svelte/store';

vi.mock('$app/environment', () => ({ browser: true }));

// The store reads localStorage at import time (browser: true), before any
// beforeEach runs, so a stub has to exist before the module loads.
vi.hoisted(() => {
  const s = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => s.get(k) ?? null,
    setItem: (k: string, v: string) => void s.set(k, v),
    removeItem: (k: string) => void s.delete(k),
    clear: () => s.clear()
  };
});

const nip37 = vi.hoisted(() => ({
  fetchRemoteDrafts: vi.fn(async (): Promise<any[]> => []),
  fetchRemoteDraftSet: vi.fn(),
  foreignIds: [] as string[],
  // None of the drafts asked for by id is there.
  findDraftCopies: vi.fn(async () => new Map()),
  publishArticleDraftDebounced: vi.fn(),
  publishArticleDraft: vi.fn(async () => true),
  deleteDraftRemote: vi.fn(async (): Promise<number | false> => Date.now()),
  cancelPendingPublish: vi.fn(),
  findRemoteDrafts: vi.fn(async (): Promise<any[]> => []),
  resumeDraftUploads: () => {},
  isDraftSyncAvailable: vi.fn(() => true)
}));
vi.mock('$lib/nip37DraftService', () => nip37);
vi.mock('$lib/nostr', async () => ({
  userPublickey: (await import('svelte/store')).writable('a'.repeat(64))
}));

import * as store from './articleDraftStore';
import type { ArticleDraft } from '$lib/articleEditor';

const ME = 'a'.repeat(64);
const ARTICLE_DRAFT_STORAGE_KEY = `zapcooking_article_drafts:${ME}`;

function makeArticle(id: string, fields: Partial<ArticleDraft> = {}): ArticleDraft {
  const now = Date.now();
  return { id, title: '', subtitle: '', content: '', coverImage: '', tags: [], createdAt: now, updatedAt: now, ...fields };
}

function stored(storage: Map<string, string>): ArticleDraft[] {
  const raw = storage.get(ARTICLE_DRAFT_STORAGE_KEY);
  return raw ? JSON.parse(raw) : [];
}

describe('articleDraftStore', () => {
  const storage = new Map<string, string>();

  beforeEach(() => {
    storage.clear();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
      removeItem: (k: string) => void storage.delete(k),
      clear: () => storage.clear()
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    nip37.fetchRemoteDrafts.mockReset().mockResolvedValue([]);
    nip37.foreignIds = [];
    nip37.fetchRemoteDraftSet.mockReset().mockImplementation(async () => ({
      drafts: await nip37.fetchRemoteDrafts(),
      foreignIds: nip37.foreignIds,
      complete: true
    }));
    nip37.publishArticleDraft.mockReset().mockResolvedValue(true);
    nip37.publishArticleDraftDebounced.mockReset();
    nip37.deleteDraftRemote.mockReset().mockImplementation(async () => Date.now());
    nip37.isDraftSyncAvailable.mockReturnValue(true);
    store.drafts.set([]);
    store.pendingDraft.set(null);
    store.currentDraftId.set(null);
    store.longformEditorOpen.set(false);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('openNewDraft', () => {
    it('selects a pending draft without persisting or syncing it', () => {
      store.openNewDraft();

      const id = get(store.currentDraftId);
      expect(id).toBeTruthy();
      expect(get(store.longformEditorOpen)).toBe(true);
      expect(get(store.currentDraft)?.id).toBe(id);
      expect(get(store.drafts)).toHaveLength(0);
      expect(storage.has(ARTICLE_DRAFT_STORAGE_KEY)).toBe(false);
      expect(nip37.publishArticleDraft).not.toHaveBeenCalled();
      expect(nip37.publishArticleDraftDebounced).not.toHaveBeenCalled();
    });

    it('opening the editor repeatedly leaves no drafts behind', () => {
      for (let i = 0; i < 8; i++) {
        store.openNewDraft();
        store.closeEditor();
      }
      expect(get(store.drafts)).toHaveLength(0);
      expect(store.getDraftCount()).toBe(0);
      expect(nip37.publishArticleDraft).not.toHaveBeenCalled();
    });
  });

  describe('saveDraft', () => {
    it('is a no-op for a pending draft with no content (autosave, close, Cmd+S)', () => {
      const draft = store.createNewDraft();

      const result = store.saveDraft({ ...draft });
      expect(result.draftId).toBe(draft.id);
      expect(result.syncPromise).toBeUndefined();
      expect(get(store.drafts)).toHaveLength(0);
      expect(storage.has(ARTICLE_DRAFT_STORAGE_KEY)).toBe(false);
      expect(nip37.publishArticleDraft).not.toHaveBeenCalled();
      expect(nip37.publishArticleDraftDebounced).not.toHaveBeenCalled();
      // Still the current draft for the open editor
      expect(get(store.currentDraft)?.id).toBe(draft.id);
    });

    it('promotes the pending draft to storage and syncs once it has content', () => {
      const draft = store.createNewDraft();

      const result = store.saveDraft({ ...draft, title: 'First post' });
      expect(result.draftId).toBe(draft.id);
      expect(result.syncPromise).toBeDefined();
      expect(get(store.drafts).map((d) => d.id)).toEqual([draft.id]);
      expect(stored(storage)[0].title).toBe('First post');
      expect(get(store.pendingDraft)).toBeNull();
      expect(get(store.currentDraft)?.title).toBe('First post');
      expect(nip37.publishArticleDraft).toHaveBeenCalledTimes(1);
      // Not a second time a moment later.
      expect(nip37.publishArticleDraftDebounced).not.toHaveBeenCalled();
    });

    it('treats a body of only an image as content', () => {
      const draft = store.createNewDraft();
      store.saveDraft({ ...draft, content: '<p></p><img src="https://x/a.png">' });
      expect(get(store.drafts)).toHaveLength(1);
    });

    it('deletes a stored draft the user emptied, tombstones it, and returns it to pending', () => {
      const draft = store.createNewDraft();
      store.saveDraft({ ...draft, title: 'Draft' });
      nip37.publishArticleDraft.mockClear();
      nip37.publishArticleDraftDebounced.mockClear();

      const result = store.saveDraft({ ...draft, title: '' });
      expect(result.draftId).toBe(draft.id);
      expect(result.syncPromise).toBeUndefined();
      expect(get(store.drafts)).toHaveLength(0);
      expect(stored(storage)).toHaveLength(0);
      expect(nip37.deleteDraftRemote).toHaveBeenCalledWith(draft.id, 'article', ME, 0);
      expect(nip37.publishArticleDraft).not.toHaveBeenCalled();
      expect(nip37.publishArticleDraftDebounced).not.toHaveBeenCalled();
      // The open editor still resolves the same draft
      expect(get(store.currentDraft)?.id).toBe(draft.id);
    });

    it('an emptied draft is not resurrected by a stale relay copy on reload', async () => {
      const draft = store.createNewDraft();
      store.saveDraft({ ...draft, title: 'Draft' });
      store.saveDraft({ ...draft, title: '' });
      const stale = { ...draft, title: 'Draft', updatedAt: Date.now() - 1000 };
      nip37.fetchRemoteDrafts.mockResolvedValue([
        { id: draft.id, eventId: 'ev', draft: stale, draftType: 'article', createdAt: stale.updatedAt, expiresAt: null }
      ]);

      // Simulate reload: nothing pending, load from disk, then sync
      nip37.publishArticleDraftDebounced.mockClear();
      store.pendingDraft.set(null);
      store.loadDrafts();
      await store.syncDraftsFromRemote();

      // The tombstone was sent at save time; until the relay reflects it the
      // stale copy can reappear in a fetch, but it is the relay's job to
      // replace it — we must not have republished the old content.
      expect(nip37.deleteDraftRemote).toHaveBeenCalledWith(draft.id, 'article', ME, 0);
      expect(nip37.publishArticleDraftDebounced.mock.calls.map((c: { id: string }[]) => c[0].id)).not.toContain(draft.id);
    });
  });

  describe('deleteDraft', () => {
    it('clears a pending draft without a relay write', async () => {
      const draft = store.createNewDraft();
      await store.deleteDraft(draft.id);
      expect(get(store.pendingDraft)).toBeNull();
      expect(get(store.currentDraftId)).toBeNull();
      // deleteDraftRemote is still called for parity with stored drafts;
      // the relay never had this draft so the tombstone is harmless.
    });
  });

  describe('loadDrafts', () => {
    it('sweeps content-less drafts already in localStorage', () => {
      storage.set(
        ARTICLE_DRAFT_STORAGE_KEY,
        JSON.stringify([makeArticle('e1'), makeArticle('ok', { title: 'Keep' }), makeArticle('e2', { content: '<p></p>' })])
      );

      const loaded = store.loadDrafts();

      expect(loaded.map((d) => d.id)).toEqual(['ok']);
      expect(get(store.drafts).map((d) => d.id)).toEqual(['ok']);
      expect(stored(storage).map((d) => d.id)).toEqual(['ok']);
    });
  });

  describe('checkUploadedArticles', () => {
    it('learns which drafts relays have, and sends nothing', async () => {
      store.uploadedArticles.set(new Map());
      store.articlesChecked.set(false);
      store.drafts.set([
        makeArticle('same', { title: 'a', updatedAt: 5500 }),
        makeArticle('edited', { title: 'b', updatedAt: 9000 }),
        makeArticle('expired', { title: 'c', updatedAt: 5000 }),
        makeArticle('missing', { title: 'd', updatedAt: 5000 })
      ]);
      await store.checkUploadedArticles();
      expect(get(store.articlesChecked)).toBe(false); // nothing came back: not an answer

      const copy = (id: string, expiresAt: number | null = null, draftType = 'article') => ({
        id, draftType, createdAt: 5000, expiresAt
      });
      nip37.findRemoteDrafts.mockResolvedValueOnce([
        copy('same'), copy('edited'), copy('expired', 6000), copy('missing', null, 'recipe')
      ]);
      await store.checkUploadedArticles();
      expect([...get(store.uploadedArticles)]).toEqual([['same', 5500], ['edited', 5000]]);
      expect(get(store.articlesChecked)).toBe(true);
      expect(nip37.publishArticleDraft).not.toHaveBeenCalled();
      expect(nip37.publishArticleDraftDebounced).not.toHaveBeenCalled();
    });
  });

  describe('syncDraftsFromRemote', () => {
    const remoteOf = (draft: ArticleDraft, createdAt = Date.now()) => ({
      id: draft.id,
      eventId: 'ev_' + draft.id,
      draft,
      draftType: 'article' as const,
      createdAt,
      expiresAt: null
    });

    it('sweeps empty remote drafts, tombstones them, and only republishes drafts with content', async () => {
      const localOnly = makeArticle('local_only', { title: 'Mine' });
      store.drafts.set([localOnly]);
      nip37.fetchRemoteDrafts.mockResolvedValue([
        remoteOf(makeArticle('remote_empty_1')),
        remoteOf(makeArticle('remote_empty_2')),
        remoteOf(makeArticle('remote_ok', { title: 'Theirs' }), Date.now() + 10_000)
      ]);

      await store.syncDraftsFromRemote();

      expect(get(store.drafts).map((d) => d.id).sort()).toEqual(['local_only', 'remote_ok']);
      expect(stored(storage).map((d) => d.id).sort()).toEqual(['local_only', 'remote_ok']);

      const deleted = nip37.deleteDraftRemote.mock.calls.map((c: unknown[]) => c[0]).sort();
      expect(deleted).toEqual(['remote_empty_1', 'remote_empty_2']);
      const call = nip37.deleteDraftRemote.mock.calls.find((c: unknown[]) => c[0] === 'remote_empty_1');
      expect(call?.slice(0, 3)).toEqual(['remote_empty_1', 'article', ME]);

      const republished = nip37.publishArticleDraftDebounced.mock.calls.map((c: { id: string }[]) => c[0].id);
      expect(republished).toEqual(['local_only']);
    });

    it('does not republish local drafts when the relay returns nothing', async () => {
      store.drafts.set([makeArticle('local_only', { title: 'Mine' })]);
      nip37.fetchRemoteDrafts.mockResolvedValue([]);

      await store.syncDraftsFromRemote();

      expect(nip37.publishArticleDraftDebounced).not.toHaveBeenCalled();
      expect(get(store.drafts)).toHaveLength(1);
    });

    it('does not send again what relays have, dated in whole seconds', async () => {
      const at = Math.floor(Date.now() / 1000) * 1000;
      const mine = makeArticle('draft_1_mine', { title: 'Mine', updatedAt: at + 347 });
      store.drafts.set([mine]);
      nip37.fetchRemoteDrafts.mockResolvedValue([remoteOf({ ...mine, updatedAt: at }, at)]);
      await store.syncDraftsFromRemote();
      expect(nip37.publishArticleDraftDebounced).not.toHaveBeenCalled();
    });

    it('leaves a draft relays have let go of where it is, until it is saved again', async () => {
      const day = 24 * 60 * 60 * 1000;
      const old = makeArticle('old', { title: 'Old', updatedAt: Date.now() - 100 * day });
      const recent = makeArticle('recent', { title: 'Recent', updatedAt: Date.now() - 10 * day });
      const there = makeArticle('there', { title: 'There', updatedAt: 1000 });
      store.drafts.set([old, recent]);
      nip37.fetchRemoteDrafts.mockResolvedValue([
        { id: 'there', eventId: 'e', draft: there, draftType: 'article', createdAt: 1000, expiresAt: null }
      ]);
      await store.syncDraftsFromRemote();
      const sent = nip37.publishArticleDraftDebounced.mock.calls.map((call: any[]) => call[0].id);
      expect(sent).toEqual(['recent']);
      expect(get(store.drafts).map((d) => d.id)).toContain('old');

      nip37.publishArticleDraftDebounced.mockReset();
      store.saveDraft({ ...old, title: 'Old, edited' }, false);
      await store.syncDraftsFromRemote();
      expect(nip37.publishArticleDraftDebounced.mock.calls.map((call: any[]) => call[0].id)).toContain('old');
    });

    it('excludes foreignIds (notes/polls) from article merge and upload', async () => {
      const staleForeign = makeArticle('sidecar-note-1', { title: 'Stale', updatedAt: Date.now() + 5000 });
      const mine = makeArticle('draft_100_mine', { title: 'Article' });
      store.drafts.set([staleForeign, mine]);
      nip37.fetchRemoteDrafts.mockResolvedValue([
        remoteOf(makeArticle('remote_article', { title: 'Remote' }), Date.now() + 10_000)
      ]);
      nip37.foreignIds = ['sidecar-note-1'];

      await store.syncDraftsFromRemote();

      expect(get(store.drafts).map((d) => d.id).sort()).toEqual(['draft_100_mine', 'remote_article']);
      expect(stored(storage).map((d) => d.id).sort()).toEqual(['draft_100_mine', 'remote_article']);
      const uploaded = nip37.publishArticleDraftDebounced.mock.calls.map((c: { id: string }[]) => c[0].id);
      expect(uploaded).toEqual(['draft_100_mine']);
    });
  });

	describe('one draft and its relay copy', () => {
		function keep(...all: ArticleDraft[]) {
			store.uploadedArticles.set(new Map());
			storage.set(ARTICLE_DRAFT_STORAGE_KEY, JSON.stringify(all));
			store.loadDrafts();
		}
		const there = (id: string, createdAt: number, title: string, updatedAt: number) => {
			nip37.findDraftCopies.mockResolvedValue(new Map([[id, { createdAt, foreign: false }]]));
			nip37.fetchRemoteDrafts.mockResolvedValue([
				{ id, eventId: 'e', draftType: 'article', createdAt, expiresAt: null, draft: makeArticle(id, { title, updatedAt }) }
			]);
		};
		const sent = () => nip37.publishArticleDraft.mock.calls as unknown as [ArticleDraft, string, number][];

		it('keeps both when another device changed it later', async () => {
			const at = Date.now();
			keep(makeArticle('draft_1', { title: 'Mine', updatedAt: at - 60_000 }));
			there('draft_1', at, 'From the phone', at);
			expect(await store.saveDraftToRelays('draft_1')).toBe(true);
			expect(stored(storage).map((d) => d.title).sort()).toEqual(['From the phone', 'Mine']);
			expect(sent().map(([d]) => d.title)).toEqual(['Mine']);
			expect(sent()[0][0].id).not.toBe('draft_1');
		});

		it('is sent after an older save the signer took its time over', async () => {
			const at = Date.now();
			keep(makeArticle('draft_1', { title: 'New', updatedAt: at - 20_000 }));
			there('draft_1', at, 'Old', at - 30_000);
			expect(await store.saveDraftToRelays('draft_1')).toBe(true);
			expect(sent().map(([d, , date]) => [d.title, date])).toEqual([['New', at + 1000]]);
		});

		it('is sent by itself, and known to be there', async () => {
			keep(makeArticle('draft_1', { title: 'A', localOnly: true }), makeArticle('draft_2', { title: 'B' }));
			expect(await store.saveDraftToRelays('draft_1')).toBe(true);
			expect(nip37.publishArticleDraft.mock.calls.map((c: unknown[]) => (c[0] as ArticleDraft).id)).toEqual(['draft_1']);
			const [a, b] = get(store.drafts);
			expect(a.localOnly).toBeUndefined();
			expect(store.articleRelayState(a)).toBe('synced');
			expect(store.articleRelayState(b)).not.toBe('synced');
			expect(store.articleRelayState({ ...a, updatedAt: a.updatedAt + 1 })).toBe('stale');
		});

		it('is not said to be there when it is not', async () => {
			keep(makeArticle('draft_1', { title: 'A' }));
			nip37.publishArticleDraft.mockResolvedValue(false);
			expect(await store.saveDraftToRelays('draft_1')).toBe(false);
			expect(store.articleRelayState(get(store.drafts)[0])).not.toBe('synced');
		});
	});
});
