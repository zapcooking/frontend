/**
 * Recipe draft store: the empty-draft guard, the recipe/article type
 * filter on sync, the sweep of content-less drafts, and other apps' drafts
 * (same kind 31234) left alone.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { get } from 'svelte/store';

vi.mock('$app/environment', () => ({ browser: true }));

const nip37 = vi.hoisted(() => ({
  fetchRemoteDrafts: vi.fn(async (): Promise<any[]> => []),
  // The store reads the set; it hands back whatever fetchRemoteDrafts is
  // mocked to, plus the d-tags of other apps' drafts set per test.
  fetchRemoteDraftSet: vi.fn(),
  foreignIds: [] as string[],
  complete: true,
  // The newest copy of each draft that a read by id finds; null: too few answers.
  findDraftCopies: vi.fn(
    async (): Promise<Map<string, { createdAt: number; foreign: boolean; deleted?: boolean }> | null> => new Map()
  ),
  publishDraftDebounced: vi.fn(),
  publishDraft: vi.fn(async () => true),
  deleteDraftRemote: vi.fn(async (): Promise<number | false> => Date.now()),
  findRemoteDrafts: vi.fn(async () => []),
  resumeDraftUploads: () => {},
  isDraftSyncAvailable: vi.fn(() => true),
  cancelPendingPublish: vi.fn()
}));
vi.mock('$lib/nip37DraftService', () => nip37);
vi.mock('$lib/nostr', async () => ({
  userPublickey: (await import('svelte/store')).writable('a'.repeat(64))
}));

import {
  saveDraft,
  syncDrafts,
  initializeDraftStore,
  draftsStore,
  clearAllDrafts,
  canSaveDraftToRelays,
  draftRelayState,
  getDraft,
  saveDraftToRelays,
  type RecipeDraft
} from './draftStore';

const ME = 'a'.repeat(64);
const STORAGE_KEY = `zapcooking_recipe_drafts:${ME}`;

const emptyFields = {
  title: '',
  images: [],
  tags: [],
  summary: '',
  chefsnotes: '',
  preptime: '',
  cooktime: '',
  servings: '',
  ingredients: [],
  directions: [],
  additionalMarkdown: ''
};

function storedDrafts(storage: Map<string, string>): RecipeDraft[] {
  const raw = storage.get(STORAGE_KEY);
  return raw ? JSON.parse(raw) : [];
}

function makeDraft(id: string, fields: Partial<RecipeDraft> = {}): RecipeDraft {
  const now = Date.now();
  return { id, ...emptyFields, createdAt: now, updatedAt: now, ...fields };
}

function remote(draft: RecipeDraft | Record<string, unknown>, draftType: 'recipe' | 'article', createdAt = Date.now()) {
  return { id: (draft as any).id, eventId: 'ev_' + (draft as any).id, draft, draftType, createdAt, expiresAt: null };
}

describe('recipe draftStore', () => {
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
      complete: nip37.complete
    }));
    nip37.complete = true;
    nip37.findDraftCopies.mockReset().mockResolvedValue(new Map());
    nip37.publishDraft.mockReset().mockResolvedValue(true);
    nip37.publishDraftDebounced.mockReset();
    nip37.deleteDraftRemote.mockReset().mockImplementation(async () => Date.now());
    nip37.cancelPendingPublish.mockReset();
    nip37.isDraftSyncAvailable.mockReturnValue(true);
  });

  afterEach(() => {
    clearAllDrafts();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('one draft and its relay copy', () => {
    const soup = { ...emptyFields, title: 'Soup' };
    const MIN = 60_000;
    const idle = () => syncDrafts(); // the one initializing began
    beforeEach(() => void vi.useFakeTimers());
    /** A recipe here, last changed a minute ago, that relays don't have. */
    async function here(id = 'draft_1_a', fields: Partial<RecipeDraft> = {}) {
      const at = Date.now() - MIN;
      storage.set(STORAGE_KEY, JSON.stringify([makeDraft(id, { title: 'Soup', createdAt: at, updatedAt: at, ...fields })]));
      nip37.findDraftCopies.mockResolvedValue(null); // so that the sync leaves it here
      initializeDraftStore();
      await idle();
      nip37.findDraftCopies.mockResolvedValue(new Map());
      nip37.publishDraft.mockClear();
      return id;
    }

    it('stays with those on relays once edited, and is up to date when the upload is through', async () => {
      const old = makeDraft('draft_1_a', { title: 'Soup', updatedAt: Date.now() - MIN });
      nip37.fetchRemoteDrafts.mockResolvedValue([remote(old, 'recipe', old.updatedAt)]);
      initializeDraftStore();
      await idle();
      expect(draftRelayState(old.id)).toBe('synced');
      saveDraft({ ...soup, title: 'Better soup' }, old.id);
      expect(draftRelayState(old.id)).toBe('stale');
      const [, , done] = nip37.publishDraftDebounced.mock.calls[0];
      done(false);
      expect(draftRelayState(old.id)).toBe('stale');
      done(true);
      expect(draftRelayState(old.id)).toBe('synced');
      expect(canSaveDraftToRelays(old.id)).toBe(false);
    });

    it('is not said to be here only before relays were read', async () => {
      storage.set(STORAGE_KEY, JSON.stringify([makeDraft('draft_1_a', { title: 'Soup' })]));
      nip37.complete = false;
      initializeDraftStore();
      await idle();
      expect(draftRelayState('draft_1_a')).toBe('unknown');
      expect(canSaveDraftToRelays('draft_1_a')).toBe(true);
    });

    it('is sent by itself, dated when it was changed', async () => {
      const id = await here();
      const changed = getDraft(id)!.updatedAt;
      expect(draftRelayState(id)).toBe('device');
      expect(await saveDraftToRelays(id)).toBe(true);
      expect(nip37.publishDraft).toHaveBeenCalledTimes(1);
      const [sent, author, date] = nip37.publishDraft.mock.calls[0] as unknown as [RecipeDraft, string, number];
      expect([sent.id, sent.title, author, date]).toEqual([id, 'Soup', ME, changed]);
      expect(draftRelayState(id)).toBe('synced');
    });

    it('is sent when it was kept here only, or relays let go of it', async () => {
      const id = await here('draft_1_a', { localOnly: true, updatedAt: Date.now() - 100 * 24 * 60 * MIN });
      expect(await saveDraftToRelays(id)).toBe(true);
      expect(storedDrafts(storage)[0].localOnly).toBeUndefined();
    });

    it('says so when it did not get there', async () => {
      const id = await here();
      nip37.publishDraft.mockResolvedValueOnce(false);
      expect(await saveDraftToRelays(id)).toBe(false);
      expect(draftRelayState(id)).toBe('device');
      nip37.findDraftCopies.mockResolvedValue(null); // too few relays answer
      nip37.publishDraft.mockClear();
      expect(await saveDraftToRelays(id)).toBe(false);
      expect(nip37.publishDraft).not.toHaveBeenCalled();
    });

    const onThem = (id: string, createdAt: number) =>
      nip37.findDraftCopies.mockResolvedValue(new Map([[id, { createdAt, foreign: false }]]));

    it('keeps both when another device changed it later', async () => {
      const id = await here();
      const at = Date.now();
      onThem(id, at);
      nip37.fetchRemoteDrafts.mockResolvedValue([
        remote(makeDraft(id, { title: 'Soup from the phone', updatedAt: at }), 'recipe', at)
      ]);
      expect(await saveDraftToRelays(id)).toBe(true);
      expect(getDraft(id)!.title).toBe('Soup from the phone');
      const sent = (nip37.publishDraft.mock.calls as unknown as [RecipeDraft][]).map(([d]) => d);
      expect(sent.map((d) => d.title)).toEqual(['Soup']);
      expect(sent[0].id).not.toBe(id);
      expect(storedDrafts(storage).map((d) => d.title).sort()).toEqual(['Soup', 'Soup from the phone']);
    });

    it('is not sent over a later copy that could not be opened', async () => {
      const id = await here();
      onThem(id, Date.now());
      expect(await saveDraftToRelays(id)).toBe(false);
      expect(nip37.publishDraft).not.toHaveBeenCalled();
      expect(getDraft(id)!.title).toBe('Soup');
    });

    it('leaves what another tab saved meanwhile', async () => {
      const id = await here('draft_1_a', { localOnly: true });
      storage.set(STORAGE_KEY, JSON.stringify([...storedDrafts(storage), makeDraft('draft_2_b', { title: 'From tab B' })]));
      expect(await saveDraftToRelays(id)).toBe(true);
      expect(storedDrafts(storage).map((d) => d.title).sort()).toEqual(['From tab B', 'Soup']);
    });

    it('goes back after it was deleted there, dated after the deletion', async () => {
      const id = await here();
      const gone = Date.now();
      nip37.findDraftCopies.mockResolvedValue(new Map([[id, { createdAt: gone, foreign: false, deleted: true }]]));
      expect(await saveDraftToRelays(id)).toBe(true);
      expect((nip37.publishDraft.mock.calls[0] as unknown[])[2]).toBe(gone + 1000);
    });

    it("never takes another app's id", async () => {
      const id = await here();
      nip37.findDraftCopies.mockResolvedValue(new Map([[id, { createdAt: 1, foreign: true }]]));
      expect(await saveDraftToRelays(id)).toBe(false);
      const note = await here('sidecar-1');
      expect(canSaveDraftToRelays(note)).toBe(false);
      expect(await saveDraftToRelays(note)).toBe(false);
      expect(nip37.publishDraft).not.toHaveBeenCalled();
    });
  });

  describe('saveDraft guard', () => {
    beforeEach(() => {
      vi.useFakeTimers(); // keep the auto-sync interval inert
      initializeDraftStore();
    });

    it('creates nothing for a content-less new draft', () => {
      const result = saveDraft(emptyFields);
      expect(result.draftId).toBeNull();
      expect(result.draft).toBeNull();
      expect(get(draftsStore)).toHaveLength(0);
      expect(storedDrafts(storage)).toHaveLength(0);
      expect(nip37.publishDraft).not.toHaveBeenCalled();
      expect(nip37.publishDraftDebounced).not.toHaveBeenCalled();
    });

    it('creates nothing when the only "content" is whitespace or blank rows', () => {
      const result = saveDraft({ ...emptyFields, title: '  ', ingredients: ['', ' '] });
      expect(result.draftId).toBeNull();
      expect(get(draftsStore)).toHaveLength(0);
    });

    it('keeps imported source attribution when the draft is saved and edited', () => {
      const sourceUrl = 'https://example.com/soup';
      const result = saveDraft({ ...emptyFields, title: 'Soup', sourceUrl,
        additionalMarkdown: `Original recipe: <${sourceUrl}>` });
      saveDraft({ ...result.draft!, title: 'My soup' }, result.draftId!);
      expect(storedDrafts(storage)[0].sourceUrl).toBe(sourceUrl);
      expect(storedDrafts(storage)[0].additionalMarkdown).toContain(sourceUrl);
    });

    it('creates and queues a sync once any field has content', () => {
      const result = saveDraft({ ...emptyFields, title: 'Soup' });
      expect(result.draftId).toMatch(/^draft_/);
      expect(get(draftsStore)).toHaveLength(1);
      expect(storedDrafts(storage)[0].title).toBe('Soup');
      expect(nip37.publishDraftDebounced).toHaveBeenCalledTimes(1);
    });

    it('sends the draft once when it is closed: the older copy still waiting is dropped', () => {
      const { draftId } = saveDraft({ ...emptyFields, title: 'Soup' });
      nip37.cancelPendingPublish.mockClear();
      saveDraft({ ...emptyFields, title: 'Stew' }, draftId!, true);
      expect(nip37.cancelPendingPublish).toHaveBeenCalledWith(draftId);
      expect(nip37.publishDraft).toHaveBeenCalledTimes(1);
    });

    it('is uploaded when the sign-in was restored after the store loaded', () => {
      nip37.isDraftSyncAvailable.mockReturnValue(false);
      initializeDraftStore();
      nip37.isDraftSyncAvailable.mockReturnValue(true);
      saveDraft({ ...emptyFields, title: 'Soup' }, undefined, true);
      expect(nip37.publishDraft).toHaveBeenCalledTimes(1);
    });

    it('deletes an existing draft the user emptied and tombstones it on relays', () => {
      const { draftId } = saveDraft({ ...emptyFields, title: 'Soup' });
      nip37.publishDraftDebounced.mockClear();

      const result = saveDraft(emptyFields, draftId!, true);
      expect(result.draftId).toBeNull();
      expect(result.draft).toBeNull();
      expect(result.deletedId).toBe(draftId);
      expect(get(draftsStore)).toHaveLength(0);
      expect(storedDrafts(storage)).toHaveLength(0);
      expect(nip37.cancelPendingPublish).toHaveBeenCalledWith(draftId);
      expect(nip37.deleteDraftRemote).toHaveBeenCalledWith(draftId, 'recipe', ME, 0);
      expect(nip37.publishDraft).not.toHaveBeenCalled();
      expect(nip37.publishDraftDebounced).not.toHaveBeenCalled();
    });

    it('an emptied draft does not come back from a stale relay copy on the next sync', async () => {
      const { draftId } = saveDraft({ ...emptyFields, title: 'Soup' });
      saveDraft(emptyFields, draftId!);
      // The relay still has the old contentful version until the tombstone lands
      nip37.fetchRemoteDrafts.mockResolvedValue([
        remote(makeDraft(draftId!, { title: 'Soup', updatedAt: Date.now() - 1000 }), 'recipe')
      ]);

      initializeDraftStore(); // reload: load-time sweep, then sync
      await syncDrafts();

      // Deletion happened at save time, so nothing was left to resurrect;
      // the store may re-fetch the stale event but it was tombstoned already.
      expect(nip37.deleteDraftRemote).toHaveBeenCalledWith(draftId, 'recipe', ME, 0);
      expect(nip37.publishDraft).not.toHaveBeenCalled();
    });

    it('returns null when the id to update no longer exists and there is no content', () => {
      expect(saveDraft(emptyFields, 'draft_gone').draftId).toBeNull();
      expect(get(draftsStore)).toHaveLength(0);
    });
  });

  describe('initializeDraftStore', () => {
    it('sweeps content-less drafts left in localStorage', () => {
      vi.useFakeTimers();
      nip37.isDraftSyncAvailable.mockReturnValue(false);
      storage.set(
        STORAGE_KEY,
        JSON.stringify([makeDraft('keep', { title: 'Bread' }), makeDraft('empty1'), makeDraft('empty2')])
      );

      initializeDraftStore();

      expect(get(draftsStore).map((d) => d.id)).toEqual(['keep']);
      expect(storedDrafts(storage).map((d) => d.id)).toEqual(['keep']);
      expect(nip37.cancelPendingPublish).toHaveBeenCalledWith('empty1');
      // Nothing known to be on a relay: no remote delete
      expect(nip37.deleteDraftRemote).not.toHaveBeenCalled();
    });
  });

  describe('syncDrafts', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      nip37.isDraftSyncAvailable.mockReturnValue(false);
      initializeDraftStore();
      nip37.isDraftSyncAvailable.mockReturnValue(true);
    });

    async function runSync() {
      // syncDrafts reads syncAvailable from store state set at init
      const { updateSyncAvailability } = await import('./draftStore');
      updateSyncAvailability(); // kicks off a background sync; await a clean one next
      await syncDrafts();
    }

    it('is one sync however often it is asked for, and says whether relays were read', async () => {
      let answer = (_: unknown) => {};
      nip37.fetchRemoteDraftSet.mockImplementationOnce(() => new Promise((done) => (answer = done)));
      const first = syncDrafts();
      const second = syncDrafts();
      answer({ drafts: [], foreignIds: [], complete: false });
      expect(await Promise.all([first, second])).toEqual([false, false]);
      expect(nip37.fetchRemoteDraftSet).toHaveBeenCalledTimes(1);
      expect(await syncDrafts()).toBe(true);
    });

    it('restores source attribution from a synced imported recipe draft', async () => {
      const sourceUrl = 'https://example.com/soup';
      nip37.fetchRemoteDrafts.mockResolvedValue([
        remote(makeDraft('imported', { title: 'Soup', sourceUrl,
          additionalMarkdown: `Original recipe: <${sourceUrl}>` }), 'recipe')
      ]);
      await runSync();
      expect(storedDrafts(storage)[0].sourceUrl).toBe(sourceUrl);
      expect(storedDrafts(storage)[0].additionalMarkdown).toContain(sourceUrl);
    });

    it('ignores article drafts on the relay instead of listing them as recipes', async () => {
      const article = { id: 'draft_article', title: '', subtitle: '', content: '', coverImage: '', tags: [], createdAt: 1, updatedAt: 1 };
      nip37.fetchRemoteDrafts.mockResolvedValue([
        remote(makeDraft('draft_recipe', { title: 'Stew' }), 'recipe'),
        remote(article, 'article')
      ]);

      await runSync();

      expect(get(draftsStore).map((d) => d.id)).toEqual(['draft_recipe']);
      expect(storedDrafts(storage).map((d) => d.id)).toEqual(['draft_recipe']);
    });

    it('drops a stale local copy of an article draft rather than republishing it as a recipe', async () => {
      // An earlier build merged article drafts into this store; a local
      // copy under the article's d-tag must not be pushed back as a recipe.
      const leaked = makeDraft('draft_article', { title: 'My article', updatedAt: Date.now() + 5000 });
      storage.set(STORAGE_KEY, JSON.stringify([leaked]));
      nip37.fetchRemoteDrafts.mockResolvedValue([
        remote({ id: 'draft_article', title: 'My article', subtitle: '', content: '<p>x</p>', coverImage: '', tags: [], createdAt: 1, updatedAt: 1 }, 'article')
      ]);

      await runSync();

      expect(get(draftsStore)).toHaveLength(0);
      expect(nip37.publishDraft).not.toHaveBeenCalled();
    });

    it('sweeps content-less drafts on both sides and tombstones the remote ones', async () => {
      // Local drafts carry the ids this app makes (draft_<ms>_<random>).
      storage.set(STORAGE_KEY, JSON.stringify([makeDraft('draft_1_localempty'), makeDraft('draft_2_localok', { title: 'Cake' })]));
      nip37.fetchRemoteDrafts.mockResolvedValue([
        remote(makeDraft('remote_empty_1'), 'recipe'),
        remote(makeDraft('remote_empty_2'), 'recipe'),
        remote(makeDraft('remote_ok', { chefsnotes: 'yum' }), 'recipe')
      ]);

      await runSync();

      const ids = get(draftsStore).map((d) => d.id).sort();
      expect(ids).toEqual(['draft_2_localok', 'remote_ok']);
      expect(storedDrafts(storage).map((d) => d.id).sort()).toEqual(['draft_2_localok', 'remote_ok']);

      const deleted = nip37.deleteDraftRemote.mock.calls.map((c: unknown[]) => c[0]).sort();
      expect(deleted).toEqual(['remote_empty_1', 'remote_empty_2']);
      const call = nip37.deleteDraftRemote.mock.calls.find((c: unknown[]) => c[0] === 'remote_empty_1');
      expect(call?.slice(0, 3)).toEqual(['remote_empty_1', 'recipe', ME]);
      // Local-only empties are dropped without a relay write
      expect(deleted).not.toContain('draft_1_localempty');

      // Only the local-only draft with content is pushed
      expect(nip37.publishDraft.mock.calls.map((c: { id: string }[]) => c[0].id)).toEqual(['draft_2_localok']);
    });

    // Another app's draft (a Sidecar note, k=1) that an earlier build read in
    // as an untitled recipe, saved locally under the note's own d-tag.
    const SIDECAR_D = 'sidecar-1792000000-a1b2c3';
    const leakedNote = () =>
      makeDraft(SIDECAR_D, { summary: 'Soup weather at last', updatedAt: Date.now() + 5000 });

    it("drops a local copy of another app's draft instead of republishing it as a recipe", async () => {
      storage.set(STORAGE_KEY, JSON.stringify([leakedNote(), makeDraft('draft_3_mine', { title: 'Stew' })]));
      nip37.fetchRemoteDrafts.mockResolvedValue([remote(makeDraft('draft_3_mine', { title: 'Stew' }), 'recipe')]);
      nip37.foreignIds = [SIDECAR_D];

      await runSync();

      expect(get(draftsStore).map((d) => d.id)).toEqual(['draft_3_mine']);
      expect(storedDrafts(storage).map((d) => d.id)).toEqual(['draft_3_mine']);
      // Not ours: never written over, never tombstoned.
      expect(nip37.publishDraft.mock.calls.map((c: { id: string }[]) => c[0].id)).not.toContain(SIDECAR_D);
      expect(nip37.deleteDraftRemote).not.toHaveBeenCalled();
    });

    it("does not republish another app's draft when the relays did not return it", async () => {
      // A failed or partial fetch: the note is not reported as foreign, and
      // is not on the relays as far as this sync knows.
      storage.set(STORAGE_KEY, JSON.stringify([leakedNote(), makeDraft('draft_4_new', { title: 'Pie' })]));
      nip37.fetchRemoteDrafts.mockResolvedValue([]);

      await runSync();

      // Kept locally (phase 2's cleanup decides), but nothing writes over the note.
      const published = nip37.publishDraft.mock.calls.map((c: { id: string }[]) => c[0].id);
      expect(published).toEqual(['draft_4_new']);
      expect(nip37.deleteDraftRemote).not.toHaveBeenCalled();
    });

    it('leaves a draft relays have let go of where it is, until it is saved again', async () => {
      const day = 24 * 60 * 60 * 1000;
      const published = () => nip37.publishDraft.mock.calls.map((c: { id: string }[]) => c[0].id);
      storage.set(
        STORAGE_KEY,
        JSON.stringify([
          makeDraft('draft_5_old', { title: 'Old', updatedAt: Date.now() - 100 * day }),
          makeDraft('draft_6_recent', { title: 'Recent', updatedAt: Date.now() - 10 * day })
        ])
      );
      nip37.fetchRemoteDrafts.mockResolvedValue([]);

      await runSync();
      expect(published()).toEqual(['draft_6_recent']);
      expect(storedDrafts(storage).map((d) => d.id)).toContain('draft_5_old');

      nip37.publishDraft.mockClear();
      saveDraft({ ...emptyFields, title: 'Old, edited' }, 'draft_5_old');
      await runSync();
      expect(published()).toContain('draft_5_old');
    });

    it("blocks manual saveDraft and deleteDraft from writing or tombstoning an unconfirmed foreign draft ID", async () => {
      const { deleteDraft } = await import('./draftStore');
      storage.set(STORAGE_KEY, JSON.stringify([leakedNote()]));
      nip37.fetchRemoteDrafts.mockResolvedValue([]);
      await runSync();
      nip37.publishDraft.mockClear();
      nip37.publishDraftDebounced.mockClear();
      nip37.deleteDraftRemote.mockClear();

      // Manual save keeps local edit without overwriting the foreign relay d-tag
      const saved = saveDraft({ ...emptyFields, title: 'Edited note' }, SIDECAR_D, true);
      expect(saved.draftId).toBe(SIDECAR_D);
      expect(saved.syncPromise).toBeUndefined();
      expect(nip37.publishDraft).not.toHaveBeenCalled();
      expect(nip37.publishDraftDebounced).not.toHaveBeenCalled();

      // Deleting removes locally without tombstoning the foreign relay d-tag
      expect(deleteDraft(SIDECAR_D)).toBe(true);
      expect(nip37.deleteDraftRemote).not.toHaveBeenCalled();
    });

    it("allows editing and syncing a confirmed remote recipe with a non-draft_ ID", async () => {
      nip37.fetchRemoteDrafts.mockResolvedValue([
        remote(makeDraft('remote-recipe-slug', { title: 'Original' }), 'recipe')
      ]);
      await runSync();
      nip37.publishDraft.mockClear();

      const saved = saveDraft({ ...emptyFields, title: 'Updated' }, 'remote-recipe-slug', true);
      expect(saved.syncPromise).toBeDefined();
      await saved.syncPromise;
      expect(nip37.publishDraft).toHaveBeenCalledTimes(1);
    });

    it("drops known foreign drafts during forceRefreshFromRemote", async () => {
      const { forceRefreshFromRemote } = await import('./draftStore');
      storage.set(STORAGE_KEY, JSON.stringify([leakedNote(), makeDraft('draft_5_keep', { title: 'Bread' })]));
      nip37.fetchRemoteDrafts.mockResolvedValue([]);
      nip37.foreignIds = [SIDECAR_D];

      await forceRefreshFromRemote();

      expect(get(draftsStore).map((d) => d.id)).toEqual(['draft_5_keep']);
      expect(storedDrafts(storage).map((d) => d.id)).toEqual(['draft_5_keep']);
    });
  });
});
