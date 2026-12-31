import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * Tests for the reply-draft store: persistence, account scoping, the
 * empty-draft delete, the LRU cap, and the separation from the note
 * draft's storage key.
 *
 * The store reads localStorage at module load, so each case re-imports
 * the module with `vi.resetModules()` after seeding the stub.
 */

class LocalStorageStub {
  private data = new Map<string, string>();

  getItem(key: string): string | null {
    return this.data.has(key) ? (this.data.get(key) as string) : null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
}

const STORAGE_KEY = 'zapcooking_reply_drafts';
const NOTE_DRAFT_KEY = 'zapcooking_note_draft';

let stub: LocalStorageStub;
const PK = 'a'.repeat(64);
const OTHER_PK = 'b'.repeat(64);

async function loadModule() {
  vi.resetModules();
  return await import('./replyDraftStore');
}

function seedDraft(targetId: string, text = 'hello', pubkey = PK, savedAt = Date.now()) {
  const existing = JSON.parse(stub.getItem(STORAGE_KEY) || '{}');
  existing[targetId] = {
    targetId,
    pubkey,
    text,
    media: [],
    poll: null,
    preview: text,
    savedAt
  };
  stub.setItem(STORAGE_KEY, JSON.stringify(existing));
}

beforeEach(() => {
  stub = new LocalStorageStub();
  (globalThis as any).localStorage = stub;
});

afterEach(() => {
  delete (globalThis as any).localStorage;
});

describe('saveReplyDraft / getReplyDraft', () => {
  it('round-trips a draft for the same target and account', async () => {
    const { saveReplyDraft, getReplyDraft } = await loadModule();
    saveReplyDraft('note1', PK, { text: 'great soup', media: [], poll: null });
    const d = getReplyDraft('note1', PK);
    expect(d?.text).toBe('great soup');
  });

  it('saves an empty draft as a deletion, not a record', async () => {
    const { saveReplyDraft, getReplyDraft } = await loadModule();
    saveReplyDraft('note1', PK, { text: 'kept', media: [], poll: null });
    saveReplyDraft('note1', PK, { text: '   ', media: [], poll: null });
    expect(getReplyDraft('note1', PK)).toBeNull();
  });

  it('never returns another account draft', async () => {
    const { saveReplyDraft, getReplyDraft } = await loadModule();
    saveReplyDraft('note1', PK, { text: 'mine', media: [], poll: null });
    expect(getReplyDraft('note1', OTHER_PK)).toBeNull();
    expect(getReplyDraft('note1', null)).toBeNull();
  });

  it('counts media and polls as content even with no text', async () => {
    const { saveReplyDraft, getReplyDraft } = await loadModule();
    saveReplyDraft('note1', PK, {
      text: '',
      media: [{ url: 'https://x/y.jpg' }],
      poll: null
    });
    expect(getReplyDraft('note1', PK)?.media).toHaveLength(1);
  });
});

describe('separation from note drafts', () => {
  it('uses its own storage key and never touches the note draft key', async () => {
    const { saveReplyDraft } = await loadModule();
    stub.setItem(NOTE_DRAFT_KEY, '{"text":"note draft"}');
    saveReplyDraft('note1', PK, { text: 'reply', media: [], poll: null });
    expect(stub.getItem(NOTE_DRAFT_KEY)).toBe('{"text":"note draft"}');
    expect(JSON.parse(stub.getItem(STORAGE_KEY) || '{}')).toHaveProperty('note1');
  });
});

describe('retention', () => {
  it('caps stored drafts at 20, evicting the oldest', async () => {
    seedDraft('old0', 'old', PK, Date.now() - 100000);
    for (let i = 1; i < 25; i++) seedDraft(`n${i}`, `t${i}`, PK, Date.now() + i);
    const { getReplyDraft, saveReplyDraft } = await loadModule();
    // any save re-persists through the load-time prune
    saveReplyDraft('fresh', PK, { text: 'x', media: [], poll: null });
    expect(getReplyDraft('old0', PK)).toBeNull();
    expect(getReplyDraft('n24', PK)?.text).toBe('t24');
    expect(getReplyDraft('fresh', PK)?.text).toBe('x');
  });

  it('drops drafts older than 30 days on load', async () => {
    seedDraft('ancient', 'old', PK, Date.now() - 31 * 24 * 3600 * 1000);
    const { getReplyDraft } = await loadModule();
    expect(getReplyDraft('ancient', PK)).toBeNull();
    expect(JSON.parse(stub.getItem(STORAGE_KEY) || '{}')).not.toHaveProperty('ancient');
  });
});

describe('deleteReplyDraft', () => {
  it('removes only the targeted draft', async () => {
    const { saveReplyDraft, getReplyDraft, deleteReplyDraft } = await loadModule();
    saveReplyDraft('a', PK, { text: 'a', media: [], poll: null });
    saveReplyDraft('b', PK, { text: 'b', media: [], poll: null });
    deleteReplyDraft('a');
    expect(getReplyDraft('a', PK)).toBeNull();
    expect(getReplyDraft('b', PK)?.text).toBe('b');
  });
});

describe('reply publishing flight flag', () => {
  it('tracks begin/end per target for composers mounting mid-flight', async () => {
    const { replyPublishingStore, beginReplyPublish, endReplyPublish } = await loadModule();
    const seen: string[][] = [];
    const unsub = replyPublishingStore.subscribe((set) => seen.push([...set]));

    beginReplyPublish('target-a');
    beginReplyPublish('target-b');
    expect(seen.at(-1)).toEqual(['target-a', 'target-b']);

    // First reply lands: its target clears, the other flight is untouched.
    endReplyPublish('target-a');
    expect(seen.at(-1)).toEqual(['target-b']);

    endReplyPublish('target-b');
    expect(seen.at(-1)).toEqual([]);
    unsub();
  });

  it('ignores empty target ids', async () => {
    const { replyPublishingStore, beginReplyPublish, endReplyPublish } = await loadModule();
    const seen: string[][] = [];
    const unsub = replyPublishingStore.subscribe((set) => seen.push([...set]));

    beginReplyPublish('');
    endReplyPublish('');
    expect(seen.at(-1)).toEqual([]);
    unsub();
  });

  it('keeps the draft record on disk during the flight', async () => {
    // The record must survive while publishing: a stopped or failed mine
    // hands these words back. The flag is what composers check, not an
    // early delete.
    const { saveReplyDraft, getReplyDraft, beginReplyPublish } = await loadModule();
    saveReplyDraft('target', PK, { text: 'in flight', media: [], poll: null });
    beginReplyPublish('target');
    expect(getReplyDraft('target', PK)?.text).toBe('in flight');
  });
});

describe('prunePublishedReplyDrafts', () => {
  it('drops the draft whose text matches a published reply', async () => {
    seedDraft('target', 'Fishkill Farms this weekend?', PK);
    const { prunePublishedReplyDrafts, getReplyDraft } = await loadModule();
    prunePublishedReplyDrafts((d) => d.pubkey === PK && d.text === 'Fishkill Farms this weekend?');
    expect(getReplyDraft('target', PK)).toBeNull();
  });

  it('keeps drafts that do not match the published words (edited since)', async () => {
    seedDraft('target', 'an edited version of the reply', PK);
    const { prunePublishedReplyDrafts, getReplyDraft } = await loadModule();
    prunePublishedReplyDrafts((d) => d.text === 'Fishkill Farms this weekend?');
    expect(getReplyDraft('target', PK)?.text).toBe('an edited version of the reply');
  });

  it('keeps another account\u2019s matching draft (pubkey scoped)', async () => {
    seedDraft('target', 'same words', OTHER_PK);
    const { prunePublishedReplyDrafts, getReplyDraft } = await loadModule();
    prunePublishedReplyDrafts((d) => d.pubkey === PK && d.text === 'same words');
    expect(getReplyDraft('target', OTHER_PK)?.text).toBe('same words');
  });

  it('drops only the matching drafts and persists the rest', async () => {
    seedDraft('t1', 'published words', PK);
    seedDraft('t2', 'still cooking this one', PK);
    const { prunePublishedReplyDrafts, getReplyDraft } = await loadModule();
    const dropped = prunePublishedReplyDrafts((d) => d.text === 'published words');
    expect(dropped).toEqual(['t1']);
    expect(getReplyDraft('t1', PK)).toBeNull();
    expect(getReplyDraft('t2', PK)?.text).toBe('still cooking this one');
    const stored = JSON.parse(stub.getItem(STORAGE_KEY) || '{}');
    expect(stored).toHaveProperty('t2');
    expect(stored).not.toHaveProperty('t1');
  });
});

describe('combineDraftsForMediaSweep', () => {
  it('returns null when scoped drafts are unreadable so media cleanup is skipped', async () => {
    const { combineDraftsForMediaSweep } = await loadModule();
    expect(
      combineDraftsForMediaSweep(null, [
        {
          targetId: 't1',
          pubkey: PK,
          text: 'reply',
          media: [],
          poll: null,
          preview: 'reply',
          savedAt: Date.now()
        }
      ])
    ).toBeNull();
  });

  it('merges scoped note drafts with reply drafts when storage is readable', async () => {
    const { combineDraftsForMediaSweep } = await loadModule();
    const combined = combineDraftsForMediaSweep(
      { 'k:d1': { id: 'd1', text: 'note' } },
      [
        {
          targetId: 't1',
          pubkey: PK,
          text: 'reply',
          media: [],
          poll: null,
          preview: 'reply',
          savedAt: 1000
        }
      ]
    );
    expect(combined).not.toBeNull();
    expect(combined).toHaveProperty('k:d1');
    expect(combined).toHaveProperty(`reply:${PK}:t1`);
  });
});

describe('patchReplyDraftUploadedMedia', () => {
  it('patches finished upload URL by localId while keeping newer reply text and alt', async () => {
    const { saveReplyDraft, getReplyDraft, patchReplyDraftUploadedMedia } = await loadModule();
    saveReplyDraft('note1', PK, {
      text: 'Updated reply after reopen',
      media: [{ url: '', localId: 'loc-r1', alt: 'My alt', isVideo: false } as any],
      poll: null
    });

    const changed = patchReplyDraftUploadedMedia('note1', PK, [
      { localId: 'loc-r1', media: { url: 'https://cdn.example/reply.jpg', isVideo: false } }
    ]);
    expect(changed).toBe(true);
    const updated = getReplyDraft('note1', PK);
    expect(updated?.text).toBe('Updated reply after reopen');
    expect(updated?.media).toEqual([
      { url: 'https://cdn.example/reply.jpg', alt: 'My alt', isVideo: false }
    ]);
  });

  it('does not resurrect a reply draft deleted during upload', async () => {
    const { getReplyDraft, patchReplyDraftUploadedMedia } = await loadModule();
    const changed = patchReplyDraftUploadedMedia('deleted', PK, [
      { localId: 'loc-r1', media: { url: 'https://cdn.example/reply.jpg', isVideo: false } }
    ]);
    expect(changed).toBe(false);
    expect(getReplyDraft('deleted', PK)).toBeNull();
  });
});

describe('two tabs', () => {
  const draft = (text: string) => ({ text, media: [], poll: null });
  const stored = () => Object.keys(JSON.parse(stub.getItem(STORAGE_KEY)!)).sort();

  it('keeps what the other tab saved after this one loaded', async () => {
    const one = await loadModule();
    const two = await loadModule();
    one.saveReplyDraft('note1', PK, draft('from the first tab'));
    two.saveReplyDraft('note2', PK, draft('from the second'));
    expect(stored()).toEqual(['note1', 'note2']);
    one.deleteReplyDraft('note1');
    expect(stored()).toEqual(['note2']);
    // A drop of published words writes the list too.
    two.saveReplyDraft('note3', PK, draft('sent'));
    one.saveReplyDraft('note4', PK, draft('still writing'));
    expect(two.prunePublishedReplyDrafts((d) => d.text === 'sent')).toEqual(['note3']);
    expect(stored()).toEqual(['note2', 'note4']);
  });

  it('keeps it when a finished upload is added to a draft', async () => {
    const one = await loadModule();
    const media = [{ url: '', localId: 'm1' }] as never;
    one.saveReplyDraft('note1', PK, { text: 'soup', media, poll: null });
    const two = await loadModule();
    two.saveReplyDraft('note2', PK, draft('from the second'));
    const done = { localId: 'm1', media: { url: 'https://cook.example/soup.jpg' } };
    expect(one.patchReplyDraftUploadedMedia('note1', PK, [done])).toBe(true);
    expect(stored()).toEqual(['note1', 'note2']);
  });

  it('does not bring back a draft the other tab deleted', async () => {
    const one = await loadModule();
    one.saveReplyDraft('note1', PK, draft('sent from the other tab'));
    const two = await loadModule();
    two.deleteReplyDraft('note1');
    one.saveReplyDraft('note2', PK, draft('another reply'));
    expect(stored()).toEqual(['note2']);
    expect(one.getReplyDraft('note1', PK)).toBeNull();
  });

  it('opens the newest words, whichever tab saved them', async () => {
    const one = await loadModule();
    one.saveReplyDraft('note1', PK, draft('first'));
    const two = await loadModule();
    two.saveReplyDraft('note1', PK, draft('first, and more'));
    expect(one.getReplyDraft('note1', PK)?.text).toBe('first, and more');
    expect(one.replyDraftRevision('note1')).toBe(two.replyDraftRevision('note1'));
  });

  it('a draft there is no room for stays on this page, and is stored once there is', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const one = await loadModule();
    const write = stub.setItem;
    stub.setItem = () => {
      throw new Error('QuotaExceededError');
    };
    expect(one.saveReplyDraft('note1', PK, draft('no room'))).toBe(false);
    expect(one.getReplyDraft('note1', PK)?.text).toBe('no room');
    stub.setItem = write;
    expect(one.saveReplyDraft('note2', PK, draft('room again'))).toBe(true);
    expect(stored()).toEqual(['note1', 'note2']);
    one.deleteReplyDraft('note1');
    expect(one.getReplyDraft('note1', PK)).toBeNull();
  });
});

describe('a full storage', () => {
  const draft = (text: string) => ({ text, media: [], poll: null });
  const BIG = 'x'.repeat(2000);
  const stored = () => JSON.parse(stub.getItem(STORAGE_KEY)!) as Record<string, { text: string }>;
  const texts = () => Object.fromEntries(Object.values(stored()).map((r) => [r.text.slice(0, 9), true]));

  /** Room for a few short replies, and not for the long one. */
  async function full() {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const write = stub.setItem.bind(stub);
    stub.setItem = (key, value) => {
      if (value.length > 1500) throw new Error('QuotaExceededError');
      write(key, value);
    };
    const tab = await loadModule();
    let shown: string[] = [];
    tab.replyDraftsStore.subscribe((list) => (shown = list.map((d) => d.targetId).sort()));
    return { ...tab, shown: () => shown };
  }

  it('does not offer a sent reply again', async () => {
    const tab = await full();
    tab.saveReplyDraft('sent', PK, draft('sent'));
    expect(tab.saveReplyDraft('long', PK, draft(BIG))).toBe(false);
    tab.deleteReplyDraft('sent');
    expect(tab.getReplyDraft('sent', PK)).toBeNull();
    expect(Object.keys(stored())).toEqual([]);
    // The one there is no room for is still on this page.
    expect(tab.getReplyDraft('long', PK)?.text).toBe(BIG);
    expect(tab.shown()).toEqual(['long']);
    tab.deleteReplyDraft('long');
    expect(tab.shown()).toEqual([]);
  });

  it('nor one found to be published already', async () => {
    const tab = await full();
    tab.saveReplyDraft('sent', PK, draft('sent'));
    tab.saveReplyDraft('long', PK, draft(BIG));
    expect(tab.prunePublishedReplyDrafts((d) => d.text === 'sent')).toEqual(['sent']);
    expect(tab.getReplyDraft('sent', PK)).toBeNull();
    expect(tab.getReplyDraft('long', PK)?.text).toBe(BIG);
    expect(tab.prunePublishedReplyDrafts((d) => d.text === BIG)).toEqual(['long']);
    expect(tab.getReplyDraft('long', PK)).toBeNull();
  });

  it('keeps the older words of a reply that grew too long', async () => {
    const tab = await full();
    tab.saveReplyDraft('note1', PK, draft('short'));
    tab.saveReplyDraft('sent', PK, draft('sent'));
    tab.saveReplyDraft('note1', PK, draft(BIG));
    tab.deleteReplyDraft('sent');
    expect(texts()).toEqual({ short: true });
    expect(tab.getReplyDraft('note1', PK)?.text).toBe(BIG);
    // Deleted, both go.
    tab.deleteReplyDraft('note1');
    expect(stored()).toEqual({});
    expect(tab.getReplyDraft('note1', PK)).toBeNull();
  });

  it('still stores a short reply next to one there is no room for', async () => {
    const tab = await full();
    tab.saveReplyDraft('long', PK, draft(BIG));
    expect(tab.saveReplyDraft('note1', PK, draft('short'))).toBe(true);
    expect(texts()).toEqual({ short: true });
    // Made short, it fits, and the long version is not used again.
    expect(tab.saveReplyDraft('long', PK, draft('shortened'))).toBe(true);
    expect(texts()).toEqual({ short: true, shortened: true });
    expect(tab.getReplyDraft('long', PK)?.text).toBe('shortened');
  });

  it('a deleted one stays gone while there is no room for another', async () => {
    const tab = await full();
    tab.saveReplyDraft('sent', PK, draft(BIG));
    tab.saveReplyDraft('long', PK, draft(BIG));
    tab.deleteReplyDraft('sent');
    expect(tab.getReplyDraft('sent', PK)).toBeNull();
    expect(tab.shown()).toEqual(['long']);
  });

  it('keeps a finished upload that made the draft fit', async () => {
    const tab = await full();
    const media = [{ url: '', localId: 'm1', sourceUrl: BIG }] as never;
    tab.saveReplyDraft('note1', PK, { text: 'soup', media, poll: null });
    tab.saveReplyDraft('long', PK, draft(BIG));
    const url = 'https://cook.example/soup.jpg';
    tab.patchReplyDraftUploadedMedia('note1', PK, [{ localId: 'm1', media: { url } }]);
    expect(texts()).toEqual({ soup: true });
    expect(tab.getReplyDraft('note1', PK)?.media[0].url).toBe(url);
  });

  it('once stored, a reply the other tab sends stays gone', async () => {
    const tab = await full();
    tab.saveReplyDraft('long', PK, draft(BIG));
    delete (stub as Partial<LocalStorageStub>).setItem;
    tab.saveReplyDraft('note1', PK, draft('room again'));
    (await loadModule()).deleteReplyDraft('long');
    expect(tab.getReplyDraft('long', PK)).toBeNull();
  });

  it('newer words from the other tab win over ones there was no room for', async () => {
    const tab = await full();
    tab.saveReplyDraft('note1', PK, draft(BIG));
    seedDraft('note1', 'newer', PK, Date.now() + 1000);
    expect(tab.getReplyDraft('note1', PK)?.text).toBe('newer');
    tab.saveReplyDraft('note2', PK, draft('another'));
    expect(texts()).toEqual({ newer: true, another: true });
  });
});
