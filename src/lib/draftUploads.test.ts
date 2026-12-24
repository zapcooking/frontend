/**
 * When a sync uploads drafts, and with which date. The relays are stood in for;
 * the sync service, its reads and its signing are the real ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get, type Writable } from 'svelte/store';

const ME = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);

interface Copy {
  id: string;
  text: string;
  created_at: number;
  k?: string;
}
interface Faked {
  account: Writable<string>;
  /** The member's draft relays, and what each has. */
  urls: string[];
  relays: Record<string, Copy[]>;
  /** Relays that never answer. */
  silent: string[];
  /** Relays the first read doesn't wait for. */
  late: string[];
  readFails: boolean;
  /** Ids asked for, one entry per relay asked. */
  asked: string[][];
  onAsk: null | (() => void);
  sent: { id: string; text: string; created_at: number }[];
}
const h: Faked = vi.hoisted(() => ({
  account: null as never,
  urls: [],
  relays: {},
  silent: [],
  late: [],
  readFails: false,
  asked: [],
  onAsk: null,
  sent: []
}));
const has = h.relays;

vi.mock('$app/environment', () => ({ browser: true }));
/** Its own for each test, so pages left from earlier ones don't notice the account. */
const nostr = async () => {
  const { writable, get } = await import('svelte/store');
  h.account = writable('');
  const event = (c: Copy) => ({
    id: `${c.id}-${c.created_at}`,
    content: c.text,
    created_at: c.created_at,
    tags: [
      ['d', c.id],
      ['k', c.k ?? '30023'],
      ['draft-type', c.text.startsWith('article') ? 'article' : 'recipe']
    ]
  });
  const ndk = {
    signer: { user: async () => ({ pubkey: get(h.account) }) },
    fetchEvents: async (filter: { kinds: number[] }): Promise<Set<unknown>> => {
      if (!filter.kinds.includes(31234)) return new Set();
      if (h.readFails) return new Promise(() => {});
      const newest = new Map<string, Copy>();
      for (const url of h.urls.filter((u) => !h.silent.includes(u) && !h.late.includes(u)))
        for (const c of h.relays[url] ?? [])
          if (c.created_at > (newest.get(c.id)?.created_at ?? -1)) newest.set(c.id, c);
      return new Set([...newest.values()].map(event));
    },
    subscribe: (filter: { '#d': string[] }, _: unknown, [url]: string[]) => {
      const on: Record<string, (e?: unknown) => void> = {};
      h.asked.push(filter['#d']);
      setTimeout(() => {
        h.onAsk?.();
        if (h.silent.includes(url)) return;
        for (const c of h.relays[url] ?? []) if (filter['#d'].includes(c.id)) on.event?.(event(c));
        on.eose?.();
      }, 10);
      return { on: (name: string, f: () => void) => (on[name] = f), stop: () => {} };
    }
  };
  return { userPublickey: h.account, ndkReady: Promise.resolve(), getNdkInstance: () => ndk };
};
vi.mock('$lib/encryptionService', () => ({
  hasEncryptionSupport: () => true,
  detectEncryptionMethod: () => 'nip44',
  encrypt: async (_: string, ciphertext: string) => ({ ciphertext }),
  decryptWithSource: async (_: string, text: string) => {
    const title = text.replace('article ', '');
    const plaintext = JSON.stringify({
      kind: 30023,
      content: '',
      created_at: 1,
      tags: [
        ['d', 'x'],
        ['title', title]
      ]
    });
    return { plaintext, source: 'session' };
  },
  noteLegacyMigration: () => {}
}));
vi.mock('$lib/relayListCache', () => ({ getOutboxRelays: async () => h.urls }));
vi.mock('@nostr-dev-kit/ndk', async () => ({
  ...((await vi.importActual('@nostr-dev-kit/ndk')) as object),
  NDKRelaySet: { fromRelayUrls: (urls: string[]) => urls },
  NDKEvent: class {
    content = '';
    tags: string[][] = [];
    created_at = 0;
    async sign() {
      this.created_at ||= Math.floor(Date.now() / 1000);
    }
    async publish() {
      h.sent.push({ id: this.tags[0][1], text: this.content, created_at: this.created_at });
    }
  }
}));

const NOW = 1_797_900_000_000;
const HOUR = 3_600_000;
const sec = (ms: number) => Math.ceil(ms / 1000);
const ID = 'draft_1700000000000_abc1234';
const NEW = 'draft_1700000000001_def5678';
const [R1, R2, R3] = ['wss://one.example', 'wss://two.example', 'wss://three.example'];

// Slow the first time.
await Promise.all([import('turndown'), import('$lib/parser')]);

const storage = new Map<string, string>();
beforeEach(() => {
  vi.resetModules();
  vi.doMock('$lib/nostr', nostr);
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  storage.clear();
  storage.set('nostrcooking_loggedInPublicKey', ME);
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
    key: (i: number) => [...storage.keys()][i] ?? null,
    get length() {
      return storage.size;
    }
  });
  h.urls = [R1, R2, R3];
  for (const url of Object.keys(has)) delete has[url];
  h.silent = [];
  h.late = [];
  h.readFails = false;
  h.asked = [];
  h.onAsk = null;
  h.sent = [];
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const realTimeout = setTimeout;
/**
 * Moves the pretend clock on. The first sync loads a library, and so does an
 * article's upload, 5 s after it: both take real time.
 */
async function pass(ms: number) {
  for (const step of [ms, 6000, 100]) {
    await vi.advanceTimersByTimeAsync(step);
    await new Promise((done) => realTimeout(done, 15));
    await vi.dynamicImportSettled();
  }
}

const kinds = {
  recipe: {
    key: 'zapcooking_recipe_drafts',
    text: (title: string) => title,
    async open() {
      const store = await import('./draftStore');
      store.initializeDraftStore();
      return {
        sync: () => store.syncDrafts(),
        titles: () => get(store.draftsStore).map((d) => d.title),
        edit: (id: string, title: string) =>
          void store.saveDraft({ ...get(store.draftsStore).find((d) => d.id === id)!, title }, id),
        remove: (id: string) => void store.deleteDraft(id),
        refresh: () => store.forceRefreshFromRemote(),
        problem: () => get(store.draftSyncState).syncError
      };
    }
  },
  article: {
    key: 'zapcooking_article_drafts',
    text: (title: string) => `article ${title}`,
    async open() {
      const store = await import('../components/reads/articleDraftStore');
      return {
        sync: () => store.syncDraftsFromRemote(),
        titles: () => get(store.drafts).map((d) => d.title),
        edit: (id: string, title: string) =>
          void store.saveDraft({ ...get(store.drafts).find((d) => d.id === id)!, title }),
        remove: (id: string) => void store.deleteDraft(id)
      };
    }
  }
};

for (const [name, kind] of Object.entries(kinds)) {
  describe(`${name} drafts`, () => {
    const mine = (id: string, title: string, updatedAt: number) => ({
      ...{ id, title, updatedAt, createdAt: 1, images: [], tags: [], summary: '', chefsnotes: '' },
      ...{ preptime: '', cooktime: '', servings: '', ingredients: [], directions: [] },
      ...{ additionalMarkdown: '', subtitle: '', content: '', coverImage: '' }
    });
    const copy = (id: string, title: string, at: number): Copy => ({
      id,
      text: kind.text(title),
      created_at: Math.floor(at / 1000)
    });
    /** One that every relay has, so that a read isn't empty. */
    const other = copy('draft_1600000000000_other99', 'Other', NOW - 9 * HOUR);
    const everywhere = (c: Copy) => {
      for (const url of h.urls) (has[url] ??= []).push(c);
    };
    /** Opens the page with these drafts saved in the browser, and lets it sync. */
    async function start(...drafts: ReturnType<typeof mine>[]) {
      storage.set(`${kind.key}:${ME}`, JSON.stringify(drafts));
      await import('$lib/nostr');
      h.account.set(ME);
      const page = await kind.open();
      await pass(3000);
      return page;
    }
    const sent = (id: string) => h.sent.filter((e) => e.id === id);

    it('a read that times out uploads nothing', async () => {
      h.readFails = true;
      const page = await start(mine(ID, 'Soup', NOW - HOUR));
      await pass(60_000);
      expect(h.sent).toEqual([]);
      expect(h.asked).toEqual([]);
      expect(page.titles()).toEqual(['Soup']);
    });

    it("one a read didn't return is asked for by id, and stays put if it's there", async () => {
      everywhere(other);
      has[R3].push(copy(ID, 'Soup', NOW - HOUR));
      h.late = [R3];
      const page = await start(mine(ID, 'Soup', NOW - HOUR));
      expect(h.asked).toEqual([[ID], [ID], [ID]]);
      expect(h.sent).toEqual([]);
      expect(page.titles()).toContain('Soup');
    });

    it("one changed later on another device isn't replaced", async () => {
      everywhere(other);
      has[R3].push(copy(ID, 'Better soup', NOW - HOUR));
      h.late = [R3];
      await start(mine(ID, 'Soup', NOW - 2 * HOUR));
      expect(h.sent).toEqual([]);
    });

    it("one deleted on another device doesn't go up again", async () => {
      everywhere(other);
      has[R3].push({ ...copy(ID, '', NOW - HOUR), text: '' });
      h.late = [R3];
      await start(mine(ID, 'Soup', NOW - 2 * HOUR));
      expect(h.sent).toEqual([]);
    });

    it("another app's draft under its id is left alone", async () => {
      everywhere(other);
      has[R3].push({ ...copy(ID, 'note', NOW - 3 * HOUR), k: '1' });
      h.late = [R3];
      await start(mine(ID, 'Soup', NOW - HOUR));
      expect(h.sent).toEqual([]);
    });

    it('compares with the newest of the copies there', async () => {
      everywhere(other);
      has[R1].push(copy(ID, 'Better soup', NOW - HOUR));
      has[R2].push(copy(ID, 'Old soup', NOW - 5 * HOUR));
      h.late = [R1, R2];
      await start(mine(ID, 'Soup', NOW - 2 * HOUR));
      expect(h.sent).toEqual([]);
    });

    it('one that is gone everywhere, or was never there, goes up with its own date', async () => {
      everywhere(other);
      await start(mine(ID, 'Soup', NOW - HOUR + 500), mine(NEW, 'Stew', NOW - 2 * HOUR));
      expect(sent(ID).map((e) => e.created_at)).toEqual([sec(NOW - HOUR + 500)]);
      expect(sent(NEW).map((e) => e.created_at)).toEqual([sec(NOW - 2 * HOUR)]);
    });

    it('waits when fewer than half the relays answer, and goes up once they do', async () => {
      everywhere(other);
      h.silent = [R2, R3];
      const page = await start(mine(ID, 'Soup', NOW - HOUR));
      await pass(20_000);
      expect(h.sent).toEqual([]);
      h.silent = [R3];
      const syncing = page.sync();
      await pass(20_000);
      await syncing;
      await pass(3000);
      expect(sent(ID)).toHaveLength(1);
    });

    it("one changed here since goes up, newer than what's there", async () => {
      everywhere(copy(ID, 'Soup', NOW - 2 * HOUR));
      await start(mine(ID, 'Better soup', NOW - HOUR));
      expect(h.asked).toEqual([]);
      expect(sent(ID).map((e) => e.created_at)).toEqual([sec(NOW - HOUR)]);
    });

    it("one changed here since, that a read didn't return, goes up newer than what's there", async () => {
      everywhere(other);
      has[R3].push(copy(ID, 'Soup', NOW - HOUR));
      h.late = [R3];
      await start(mine(ID, 'Better soup', NOW - HOUR + 1));
      expect(sent(ID)).toHaveLength(1);
      expect(sent(ID)[0].created_at).toBeGreaterThan(sec(NOW - HOUR));
    });

    if (name === 'article')
      it("a read that fails doesn't forget the date a copy there has", async () => {
        // Written on a device whose clock is ahead: a deletion has to be newer.
        const ahead = NOW + HOUR;
        everywhere(copy(ID, 'Soup', ahead));
        const page = await start(mine(ID, 'Soup', ahead));
        h.readFails = true;
        const syncing = page.sync();
        await pass(20_000);
        await syncing;
        page.remove(ID);
        await pass(1000);
        expect(sent(ID)).toEqual([{ id: ID, text: '', created_at: ahead / 1000 + 1 }]);
      });

    if (name === 'article')
      it('a read that finds no articles uploads none', async () => {
        await start(mine(ID, 'Soup', NOW - HOUR));
        await pass(20_000);
        expect(h.asked).toEqual([]);
        expect(h.sent).toEqual([]);
      });

    // An article is only sent again when it was changed after its copy was sent.
    if (name === 'recipe')
      it('one changed here after the copy there, which was sent later, goes up newer than it', async () => {
        // Copies here say they were written long ago; their own date is when they were sent.
        everywhere(copy(ID, 'Soup', NOW - HOUR));
        await start(mine(ID, 'Better soup', NOW - 2 * HOUR));
        expect(sent(ID).map((e) => e.created_at)).toEqual([(NOW - HOUR) / 1000 + 1]);
      });

    it('nothing goes up when the account changes while it asks', async () => {
      everywhere(other);
      h.onAsk = () => h.account.set(OTHER);
      await start(mine(ID, 'Soup', NOW - HOUR));
      expect(h.asked.length).toBeGreaterThan(0);
      expect(h.sent).toEqual([]);
    });

    it("one deleted here while it asks doesn't go up", async () => {
      everywhere(other);
      let page: Awaited<ReturnType<typeof start>> | undefined;
      const opening = kind.open;
      storage.set(`${kind.key}:${ME}`, JSON.stringify([mine(ID, 'Soup', NOW - HOUR)]));
      await import('$lib/nostr');
      h.account.set(ME);
      h.onAsk = () => {
        h.onAsk = null;
        page!.remove(ID);
      };
      page = await opening();
      await pass(3000);
      expect(sent(ID).filter((e) => e.text !== '')).toEqual([]);
    });
  });
}

it('a refresh that times out keeps the recipe drafts and says so', async () => {
  storage.set(
    `${kinds.recipe.key}:${ME}`,
    JSON.stringify([
      { id: ID, title: 'Soup', updatedAt: NOW - HOUR, createdAt: 1, ingredients: [] }
    ])
  );
  await import('$lib/nostr');
  h.account.set(ME);
  h.readFails = true;
  const page = await kinds.recipe.open();
  await pass(60_000);
  expect(page.problem()).toBe("your relays didn't answer");
  const refreshing = page.refresh();
  await pass(60_000);
  await refreshing;
  expect(page.titles()).toEqual(['Soup']);
  expect(page.problem()).toBe("your relays didn't answer");
  expect(h.sent).toEqual([]);
});

describe('two saves of one draft', () => {
  const save = (title: string, updatedAt: number) => ({
    id: ID, title, images: [], tags: [], summary: '', chefsnotes: '', preptime: '', cooktime: '', servings: '',
    ingredients: [], directions: [], additionalMarkdown: '', createdAt: NOW, updatedAt
  });

  it('are dated when they were made, and the older one never goes last', async () => {
    const { publishDraft } = await import('./nip37DraftService');
    h.account.set(ME);
    const going = [publishDraft(save('One', NOW - 5000), ME)];
    await pass(0);
    // In the same second as the next one.
    going.push(publishDraft(save('Two', NOW - 900), ME), publishDraft(save('Three', NOW - 100), ME));
    await pass(0);
    going.push(publishDraft(save('Two', NOW - 900), ME));
    await pass(0);
    expect(await Promise.all(going)).toEqual([true, true, true, false]);
    expect(h.sent.map((e) => e.created_at)).toEqual([sec(NOW - 5000), sec(NOW), sec(NOW) + 1]);
  });
});
