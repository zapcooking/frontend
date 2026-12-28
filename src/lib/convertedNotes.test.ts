// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { get, writable } from 'svelte/store';

// Notes an earlier build saved as recipes: apart from the recipes, never
// uploaded as recipes again, and changed only when their writer says so.

const ME = 'a'.repeat(64);
const h = vi.hoisted(() => ({
  relays: [] as any[],
  published: [] as string[],
  deleted: [] as string[],
  /** The signer says no to deletions. */
  declines: false
}));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', () => ({ userPublickey: writable('') }));
vi.mock('$lib/nip37DraftService', () => ({
  fetchRemoteDraftSet: async () => ({ drafts: h.relays, foreignIds: [], complete: true }),
  findDraftCopies: async () => new Map(),
  publishDraft: async (d: { id: string }) => (h.published.push(d.id), true),
  publishDraftDebounced: vi.fn(),
  deleteDraftRemote: async (id: string) => (h.deleted.push(id), h.declines ? false : Date.now()),
  findRemoteDrafts: async () => [],
  isDraftSyncAvailable: () => true,
  cancelPendingPublish: vi.fn()
}));

import { userPublickey } from '$lib/nostr';
import { draftsStore, initializeDraftStore, syncDrafts, type RecipeDraft } from '$lib/draftStore';
import { RECIPE_DRAFTS, draftKey } from '$lib/draftStorage';
import { loadDrafts, needsPush, storeDrafts } from '$lib/composerDrafts';
import { monoDraftCount } from '$lib/monoComposerStore';
import { convertedNotes, deleteConvertedNotes, turnIntoNotes } from './convertedNotes';

const NOTE = 'sidecar-1792000000-a1b2c3';
const day = 86400_000;
const draft = (id: string, fields: Partial<RecipeDraft> = {}): RecipeDraft => ({
  id, title: '', images: [], tags: [], summary: '', chefsnotes: '', preptime: '', cooktime: '',
  servings: '', ingredients: [], directions: [], additionalMarkdown: '',
  createdAt: Date.now() - day, updatedAt: Date.now() - day, ...fields
});
const remote = (d: RecipeDraft) => ({
  id: d.id, eventId: `ev_${d.id}`, draft: d, draftType: 'recipe', createdAt: d.updatedAt, expiresAt: null
});
const secs = (ms: number) => Math.floor(ms / 1000);
const ids = () => convertedNotes(ME).map((d) => d.id);

/** Open the app with these here, and `h.relays` there. */
async function open(...local: RecipeDraft[]) {
  localStorage.setItem(draftKey(RECIPE_DRAFTS, ME), JSON.stringify(local));
  initializeDraftStore();
  await new Promise((r) => setTimeout(r, 0));
}

beforeEach(() => {
  localStorage.clear();
  h.relays = [];
  h.published = [];
  h.deleted = [];
  userPublickey.set(ME);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('notes saved as recipes', () => {
  it('are apart from the recipes, and not counted', async () => {
    await open(
      draft(NOTE, { summary: 'Soup weather' }),
      draft('sidecar-1-real', { summary: 'Rich', ingredients: ['beer'] }),
      draft('draft_1_mine', { summary: 'Only a summary so far' })
    );
    expect(ids()).toEqual([NOTE]);
    expect(get(draftsStore).map((d) => d.id).sort()).toEqual(['draft_1_mine', 'sidecar-1-real']);
    expect(monoDraftCount(ME)).toBe(2);
  });

  it('are not uploaded as recipes again, even when relays have an older one', async () => {
    const note = draft(NOTE, { summary: 'Soup weather' });
    h.relays = [remote({ ...note, updatedAt: note.updatedAt - day })];
    await open(note, draft('draft_1_mine', { title: 'Stew' }));
    expect(h.published).toEqual(['draft_1_mine']);
    expect(h.deleted).toEqual([]);
    expect(ids()).toEqual([NOTE]);
  });
});

describe('turning one into a note', () => {
  it('puts it under its own d-tag, to replace the recipe there, and deletes nothing', async () => {
    const note = draft(NOTE, { summary: 'Soup weather' });
    h.relays = [remote(note)];
    await open(note);
    expect(turnIntoNotes([NOTE], ME)).toBe(1);
    const saved = loadDrafts(ME)[NOTE];
    expect(saved).toMatchObject({ kind: 'note', text: 'Soup weather', updatedAt: note.updatedAt });
    // Newer than the recipe when it's sent.
    expect(saved.relay!.at).toBe(secs(note.updatedAt));
    expect(needsPush(saved)).toBe(true);
    expect(h.deleted).toEqual([]);
    // A sync that still finds the recipe doesn't offer it again.
    await syncDrafts();
    expect(ids()).toEqual([]);
    expect(h.published).toEqual([]);
  });

  it('gives it a new id when the recipe was not seen on relays: the original may be there', async () => {
    await open(draft(NOTE, { summary: 'Soup weather' }));
    expect(turnIntoNotes([NOTE], ME)).toBe(1);
    const [saved] = Object.values(loadDrafts(ME));
    expect(saved.id).not.toBe(NOTE);
    expect(saved.relay).toBeUndefined();
    expect(ids()).toEqual([]);
  });

  it('keeps a note that is already here, and sends both', async () => {
    const note = draft(NOTE, { summary: 'As it was then' });
    const here = { id: NOTE, kind: 'note' as const, text: 'Edited since', media: [], poll: null, createdAt: 1, updatedAt: 1 };
    storeDrafts({ [NOTE]: { ...here, relay: { d: NOTE, k: 1, at: 5, sum: 'x' } } }, {}, ME);
    h.relays = [remote(note)];
    await open(note);
    expect(ids()).toEqual([NOTE]);
    turnIntoNotes([NOTE], ME);
    const all = Object.values(loadDrafts(ME));
    expect(all.map((d) => d.text).sort()).toEqual(['As it was then', 'Edited since']);
    expect(all.every(needsPush)).toBe(true);
    expect(loadDrafts(ME)[NOTE].relay!.at).toBe(secs(note.updatedAt));
  });

  it('leaves it where it is when the browser is full', async () => {
    await open(draft(NOTE, { summary: 'Soup weather' }));
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('full');
    });
    expect(turnIntoNotes([NOTE], ME)).toBe(0);
    full.mockRestore();
    expect(ids()).toEqual([NOTE]);
  });
});

describe('deleting them', () => {
  it('deletes the chosen ones, here and on relays, and says how far it is', async () => {
    const [a, b, c] = ['x-1', 'x-2', 'x-3'].map((id) => draft(id, { summary: id }));
    h.relays = [remote(a), remote(b)];
    await open(a, b, c);
    const progress: number[] = [];
    expect(await deleteConvertedNotes(['x-1', 'x-3'], ME, (n) => progress.push(n))).toBe(2);
    expect(progress).toEqual([1, 2]);
    // x-3 was not seen there: what is under its id may be another app's.
    expect(h.deleted).toEqual(['x-1']);
    expect(ids()).toEqual(['x-2']);
  });

  it('stops at the first one the signer turns down, and keeps the rest', async () => {
    // Newest first, so x-1 is the first one asked about.
    const all = ['x-1', 'x-2', 'x-3'].map((id, i) => draft(id, { summary: id, updatedAt: Date.now() - (i + 1) * day }));
    h.relays = all.map(remote);
    await open(...all);
    h.declines = true;
    expect(await deleteConvertedNotes(['x-1', 'x-2', 'x-3'], ME)).toBe(0);
    h.declines = false;
    expect(h.deleted).toEqual(['x-1']);
    expect(ids()).toHaveLength(2);
  });

  it('never deletes a note that has the same d-tag', async () => {
    const note = draft(NOTE, { summary: 'As it was then' });
    const here = { id: NOTE, kind: 'note' as const, text: 'Edited since', media: [], poll: null, createdAt: 1, updatedAt: 1 };
    storeDrafts({ [NOTE]: { ...here, relay: { d: NOTE, k: 1, at: 5, sum: 'x' } } }, {}, ME);
    h.relays = [remote(note)];
    await open(note);
    await deleteConvertedNotes([NOTE], ME);
    expect(h.deleted).toEqual([]);
    expect(needsPush(loadDrafts(ME)[NOTE])).toBe(true);
    expect(ids()).toEqual([]);
  });

  it('stops when the account changes', async () => {
    await open(draft('x-1', { summary: 'a' }), draft('x-2', { summary: 'b' }));
    await deleteConvertedNotes(['x-1', 'x-2'], ME, () => userPublickey.set('b'.repeat(64)));
    userPublickey.set(ME);
    expect(ids()).toHaveLength(1);
  });
});
