import { beforeEach, describe, expect, it, vi } from 'vitest';
import { get, type Writable } from 'svelte/store';

// Unfinished posts, recipes and articles belong to the account that wrote them.
// Real stores and sync service; only the browser's storage, the encryption and
// the relays are stood in for.

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const RECIPES = 'zapcooking_recipe_drafts';
const ARTICLES = 'zapcooking_article_drafts';
const NOTE = 'zapcooking_note_draft';

interface Faked {
  account: Writable<string>;
  /** Everything sent to a relay. */
  sent: { pubkey: string; id: string; text: string; relays: string[]; created_at: number }[];
  /** Runs just before something is signed. */
  beforeSign: null | (() => void);
  /** Holds back what relays answer. */
  fetching: Promise<void>;
  /** How long the signer takes, in ms. */
  signing: number;
  /** The session isn't restored yet. */
  locked: boolean;
  /** No relay is connected yet, so nothing is found. */
  connecting: boolean;
  /** No relay takes anything. */
  refusing: boolean;
  /** The signer's answer to a request to encrypt: an error message, or '' to allow it. */
  declining: string;
  /** Everything the signer was asked to encrypt. */
  asked: { to: string; text: string }[];
  /** The relay connection isn't ready yet. */
  starting: Promise<void>;
}
const h: Faked = vi.hoisted(() => ({
  account: null as never,
  sent: [],
  beforeSign: null,
  fetching: Promise.resolve(),
  signing: 0,
  locked: false,
  connecting: false,
  refusing: false,
  declining: '',
  asked: [],
  starting: Promise.resolve()
}));

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  h.account = writable('');
  const ndk = {
    signer: {
      user: async () => {
        h.beforeSign?.();
        return { pubkey: get(h.account) };
      }
    },
    fetchEvents: async (filter: { kinds: number[]; authors: string[] }) => {
      await h.fetching;
      if (h.connecting) return new Set();
      const newest = new Map<string, Faked['sent'][number]>();
      for (const e of h.sent)
        if (filter.kinds.includes(31234) && filter.authors.includes(e.pubkey))
          if (e.created_at > (newest.get(e.id)?.created_at ?? -1)) newest.set(e.id, e);
      return new Set(newest.values());
    },
    subscribe: (filter: { authors: string[]; '#d': string[] }) => {
      const on: Record<string, (e?: unknown) => void> = {};
      void h.fetching?.then(() => {
        if (h.connecting) return;
        for (const e of h.sent)
          if (filter.authors.includes(e.pubkey) && filter['#d'].includes(e.id)) on.event?.(e);
        on.eose?.();
      });
      return { on: (name: string, f: () => void) => (on[name] = f), stop: () => {} };
    }
  };
  return { userPublickey: h.account, ndkReady: { then: (...then: never[]) => h.starting.then(...then) }, getNdkInstance: () => ndk };
});
// Also cleared when the account changes; not what these tests are about.
vi.mock('$lib/groupCacheStorage', () => ({ groupCache: { clearAll: async () => {} } }));
vi.mock('$lib/publishQueue', () => ({ publishQueue: { clearQueue: async () => {}, clearOthers: async () => 0 } }));
vi.mock('$lib/offlineStorage', () => ({ offlineStorage: { clearAll: async () => {} } }));
vi.mock('$lib/encryptionService', () => ({
  hasEncryptionSupport: () => !h.locked,
  detectEncryptionMethod: () => 'nip44',
  encrypt: async (to: string, ciphertext: string) => {
    h.asked.push({ to, text: ciphertext });
    if (h.declining) throw new Error(h.declining);
    return { ciphertext };
  },
  decryptWithSource: async (_: string, plaintext: string) => ({ plaintext, source: 'session' }),
  noteLegacyMigration: () => {}
}));
vi.mock('$lib/relayListCache', () => ({
  getOutboxRelays: async (pubkey: string) => [`wss://${pubkey.slice(0, 4)}.example`]
}));
vi.mock('@nostr-dev-kit/ndk', async () => ({
  ...((await vi.importActual('@nostr-dev-kit/ndk')) as object),
  NDKRelaySet: { fromRelayUrls: (relays: string[]) => relays },
  NDKEvent: class {
    content = '';
    tags: string[][] = [];
    pubkey = '';
    created_at = 0;
    async sign() {
      this.pubkey = get(h.account);
      this.created_at ||= Math.floor(Date.now() / 1000);
      if (h.signing) await new Promise((resolve) => setTimeout(resolve, h.signing));
    }
    async publish(relays: string[]) {
      if (h.refusing) throw new Error('Not enough relays received the event');
      h.sent.push({
        pubkey: this.pubkey,
        id: this.tags[0][1],
        text: this.content,
        relays,
        content: this.content,
        tags: this.tags,
        created_at: this.created_at
      } as never);
    }
  }
}));

const recipe = (title: string) => ({
  title,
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
});
const old = (id: string, title: string) => ({
  ...recipe(title),
  id,
  subtitle: '',
  content: '',
  coverImage: '',
  createdAt: 1,
  // Recent enough to upload: relays let go of a draft after 90 days.
  updatedAt: Date.now() - 24 * 60 * 60 * 1000
});

let storage: Map<string, string>;
let recipes: typeof import('./draftStore');
let articles: typeof import('../components/reads/articleDraftStore');
let notes: typeof import('./draftStorage');
let owner: typeof import('./draftOwner');

/** Load the page, signed in as `who`, or '' for nobody. */
async function openPage(who: string, { recipePage = true } = {}) {
  vi.resetModules();
  const now = Date.now();
  vi.clearAllTimers();
  vi.setSystemTime(now); // clearing timers also turns the clock back
  if (who) storage.set('nostrcooking_loggedInPublicKey', who);
  else storage.delete('nostrcooking_loggedInPublicKey');
  // As in the app: whose the old drafts are is noted before anyone signs in.
  const { clearAccountDataForUserChange } = await import('./sessionCleanup');
  await import('$lib/nostr');
  h.account.set(who);
  if (who) clearAccountDataForUserChange(who);
  notes = await import('./draftStorage');
  owner = await import('./draftOwner');
  recipes = await import('./draftStore');
  articles = await import('../components/reads/articleDraftStore');
  if (recipePage) recipes.initializeDraftStore(); // this one syncs every 5 minutes
  await settle();
}

/** Sign in as `who`, or out with '', while the page stays open. */
async function change(who: string) {
  const { clearAccountDataForUserChange } = await import('./sessionCleanup');
  if (who) clearAccountDataForUserChange(who);
  h.account.set(who);
  recipes.updateSyncAvailability();
  await settle();
}

/**
 * Move the pretend clock on. Uploading an article loads a library, which takes real
 * time: wait for that too, then let what was waiting for it finish.
 */
async function pass(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(100);
}
const settle = () => pass(100);
/** Past the wait before an upload, and past a whole round of automatic syncing. */
const later = () => pass(6 * 60 * 1000);

const kinds = {
  recipe: {
    titles: () => get(recipes.draftsStore).map((d) => d.title),
    write: (title: string) => recipes.saveDraft(recipe(title)).draftId!,
    edit: (id: string, title: string) => void recipes.saveDraft(recipe(title), id),
    remove: (id: string) => void recipes.deleteDraft(id),
    sync: () => recipes.syncDrafts(),
    key: RECIPES
  },
  article: {
    titles: () => get(articles.drafts).map((d) => d.title),
    write: (title: string) => articles.saveDraft({ ...articles.createNewDraft(), title }).draftId,
    edit: (id: string, title: string) =>
      void articles.saveDraft({ ...get(articles.drafts).find((d) => d.id === id)!, title }),
    remove: (id: string) => void articles.deleteDraft(id),
    sync: () => articles.syncDraftsFromRemote(),
    key: ARTICLES
  }
};

/** Everything sent as `who`, by draft id. */
const sentAs = (who: string) => h.sent.filter((e) => e.pubkey === who);
/** What the browser has for `who`, as saved. */
const saved = (key: string, who: string) => storage.get(`${key}:${who}`);

beforeEach(async () => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  storage = new Map();
  vi.stubGlobal('document', { cookie: '' });
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
    key: (i: number) => [...storage.keys()][i] ?? null,
    get length() {
      return storage.size;
    }
  });
  h.sent = [];
  h.beforeSign = null;
  h.fetching = Promise.resolve();
  h.signing = 0;
  h.refusing = false;
  h.locked = false;
  h.connecting = false;
});

for (const kind of ['recipe', 'article'] as const) {
  describe(`${kind} drafts`, () => {
    const k = kinds[kind];

    for (const how of ['signing out first', 'without signing out', 'reloading'] as const) {
      it(`are only shown to, and uploaded as, their author: ${how}`, async () => {
        await openPage(A);
        k.write("A's soup");
        await later();
        if (how === 'reloading') await openPage(B);
        else {
          if (how === 'signing out first') {
            await change('');
            expect(k.titles()).toEqual([]);
          }
          await change(B);
        }
        expect(k.titles()).toEqual([]);
        // An article is only uploaded by a sync once its account has one there.
        k.write("B's bread");
        await later();
        await k.sync();
        await later();
        expect(k.titles()).toEqual(["B's bread"]);
        expect(sentAs(B).some((e) => e.text.includes('soup'))).toBe(false);
        expect(sentAs(A).some((e) => e.text.includes('bread'))).toBe(false);
        expect(sentAs(A).some((e) => e.text.includes('soup'))).toBe(true);
      });
    }

    it('are all there, unchanged, when their author signs back in', async () => {
      await openPage(A);
      k.write('Soup');
      k.write('Stew');
      const before = saved(k.key, A);
      expect(JSON.parse(before!)).toHaveLength(2);

      await change('');
      await change(B);
      const bread = k.write('Bread');
      k.edit(bread, 'Rye');
      k.remove(bread);
      k.write('Cake');
      await recipes.forceRefreshFromRemote();
      await k.sync();
      await later();
      recipes.clearAllDrafts();
      expect(saved(k.key, A)).toBe(before);

      await change(A);
      expect(k.titles().sort()).toEqual(['Soup', 'Stew']);
      expect(saved(k.key, A)).toBe(before);
    });

    it("deleting as another account doesn't touch them, here or on relays", async () => {
      await openPage(A);
      const id = k.write('Soup');
      await later();
      const before = saved(k.key, A);
      await change(B);
      const sentBefore = sentAs(A).length;
      k.remove(id);
      k.edit(k.write('Bread'), '');
      await later();
      expect(saved(k.key, A)).toBe(before);
      expect(sentAs(A)).toHaveLength(sentBefore);
      expect(sentAs(B).map((e) => e.id)).not.toContain(id);
    });

    it("an upload that's waiting when the account changes isn't sent", async () => {
      await openPage(A);
      k.write('Soup');
      await change(B);
      await later();
      expect(h.sent.filter((e) => e.text.includes('Soup') && e.pubkey !== A)).toEqual([]);
    });

    it('one being prepared when the account changes is never signed', async () => {
      await openPage(A);
      h.beforeSign = () => {
        h.beforeSign = null;
        h.account.set(B);
      };
      if (kind === 'recipe') recipes.saveDraft(recipe('Soup'), undefined, true);
      else k.write('Soup');
      await later();
      expect(h.sent.filter((e) => e.text.includes('Soup'))).toEqual([]);
    });

    it("a sync that finishes after the account changed doesn't bring its drafts along", async () => {
      await openPage(A);
      k.write('Soup');
      await later();
      let answer = () => {};
      h.fetching = new Promise<void>((resolve) => (answer = resolve));
      const syncing = k.sync();
      await settle();
      h.account.set(B);
      answer();
      await syncing;
      await later();
      expect(k.titles()).toEqual([]);
      expect(saved(k.key, B) ?? '').not.toContain('Soup');
      expect(sentAs(B)).toEqual([]);
    });

    it("each account's drafts go to its own relays", async () => {
      await openPage(A);
      k.write('Soup');
      await later();
      await change(B);
      k.write('Bread');
      await later();
      for (const e of h.sent) expect(e.relays).toEqual([`wss://${e.pubkey.slice(0, 4)}.example`]);
      expect(sentAs(B).length).toBeGreaterThan(0);
    });

    describe('once deleted', () => {
      /** What the relays have for the draft now: '' is a deletion. */
      const onRelays = (id: string) =>
        h.sent.filter((e) => e.id === id).sort((a, b) => b.created_at - a.created_at)[0]?.text;
      const rounds = async () => {
        for (let i = 0; i < 3; i++) {
          await k.sync();
          await later();
        }
      };
      /** A synced draft, in this browser as it was before drafts had an author. */
      async function fromBefore() {
        await openPage(A);
        const id = k.write('Soup');
        await later();
        expect(onRelays(id)).toContain('Soup');
        storage.set(k.key, saved(k.key, A)!);
        storage.delete(`${k.key}:${A}`);
        storage.set('nostrcooking_lastUserPubkey', A);
        return id;
      }

      for (const when of ['before the first sync has answered', 'after relays failed to answer'])
        it(`stay deleted: ${when}`, async () => {
          const id = await fromBefore();
          let answer = () => {};
          h.fetching = new Promise<void>((resolve, reject) => {
            answer = when.startsWith('before') ? resolve : () => reject(new Error('offline'));
          });
          h.fetching.catch(() => {});
          await openPage(A);
          if (when.startsWith('after')) {
            answer();
            await settle();
          }
          expect(k.titles()).toEqual(['Soup']);
          k.remove(id);
          await settle();
          if (when.startsWith('before')) answer();
          else h.fetching = Promise.resolve();
          await rounds();
          expect(k.titles()).toEqual([]);
          expect(onRelays(id)).toBe('');
        });

      it('are sent after a reload, by their author only, until a relay takes them', async () => {
        await openPage(A);
        const id = k.write('Soup');
        await later();
        h.refusing = true;
        k.remove(id);
        await rounds();
        expect(onRelays(id)).toContain('Soup');
        expect(k.titles()).toEqual([]);

        h.refusing = false;
        await openPage(B);
        await rounds();
        expect(sentAs(B)).toEqual([]);

        await openPage(A);
        expect(k.titles()).toEqual([]);
        await rounds();
        expect(onRelays(id)).toBe('');
        const sent = h.sent.length;
        await openPage(A);
        await rounds();
        expect(h.sent).toHaveLength(sent);
      });

      it("a relay that missed it can't bring them back, however often the page is opened", async () => {
        await openPage(A);
        const id = k.write('Soup');
        await later();
        k.remove(id);
        await later();
        expect(onRelays(id)).toBe('');
        // Only a relay with the old copy answers from now on.
        h.sent = h.sent.filter((e) => e.text);
        const sent = h.sent.length;
        for (let i = 0; i < 2; i++) {
          await openPage(A);
          await rounds();
          expect(k.titles()).toEqual([]);
        }
        // It's already deleted: the cook isn't asked to sign that again.
        expect(h.sent).toHaveLength(sent);

        // Another draft's deletion doesn't make it forget this one.
        k.remove(k.write('Bread'));
        await later();
        h.sent = h.sent.filter((e) => e.text);
        await openPage(A);
        await rounds();
        expect(k.titles()).toEqual([]);

        // Written again on another device since: that's the one to show.
        const last = h.sent.filter((e) => e.id === id).pop()!;
        const text = last.text.replaceAll('Soup', 'Stew');
        const created_at = Math.floor(Date.now() / 1000);
        h.sent.push({ ...last, text, content: text, created_at } as never);
        await openPage(A);
        await rounds();
        expect(k.titles()).toEqual(['Stew']);
      });

      it('are found and sent without a sync, once the session is restored', async () => {
        const id = await fromBefore();
        h.locked = true;
        await openPage(A, { recipePage: false });
        k.remove(id);
        await settle();
        h.locked = false;
        h.connecting = true;
        await pass(6000);
        expect(onRelays(id)).toContain('Soup');
        h.connecting = false;
        await pass(6000);
        expect(onRelays(id)).toBe('');
      });

      it('left from last time are sent when their author signs in, without a sync', async () => {
        await openPage(A);
        const id = k.write('Soup');
        await later();
        h.refusing = true;
        k.remove(id);
        await settle();
        h.refusing = false;
        await openPage('');
        await later();
        expect(onRelays(id)).toContain('Soup');
        h.account.set(A);
        await settle();
        expect(onRelays(id)).toBe('');
      });

      it('are looked for again after each deletion, however long the page has been open', async () => {
        await openPage(A);
        const ids = [k.write('Soup'), k.write('Stew')];
        await later();
        storage.set(k.key, saved(k.key, A)!);
        storage.delete(`${k.key}:${A}`);
        storage.set('nostrcooking_lastUserPubkey', A);
        await openPage(A, { recipePage: false });
        h.connecting = true;
        k.remove(ids[0]);
        for (let i = 0; i < 4; i++) await later();
        k.remove(ids[1]);
        await settle();
        h.connecting = false;
        await pass(6000);
        expect(ids.map(onRelays)).toEqual(['', '']);
      });

      it('are tried again later if no relay takes them, without a sync', async () => {
        await openPage(A, { recipePage: false });
        const id = k.write('Soup');
        await later();
        h.refusing = true;
        k.remove(id);
        await settle();
        h.refusing = false;
        await later();
        expect(onRelays(id)).toBe('');
      });

      it("aren't sent if another device already deleted it", async () => {
        await openPage(A);
        const id = k.write('Soup');
        await later();
        h.refusing = true;
        k.remove(id);
        await settle();
        const last = h.sent.filter((e) => e.id === id).pop()!;
        h.sent.push({ ...last, text: '', content: '', created_at: last.created_at + 1 } as never);
        h.refusing = false;
        const sent = h.sent.length;
        await openPage(A);
        await rounds();
        expect(h.sent).toHaveLength(sent);
      });

      it('are tried a few times, not for as long as the page is open', async () => {
        await openPage(A);
        const id = k.write('Soup');
        await later();
        h.refusing = true;
        let asked = 0;
        k.remove(id);
        h.beforeSign = () => void asked++;
        for (let i = 0; i < 8; i++) await later();
        expect(asked).toBe(3);
        expect(k.titles()).toEqual([]);
      });

      it('in the same second as the upload, the deletion is the newer one', async () => {
        await openPage(A);
        vi.setSystemTime(Math.ceil(Date.now() / 1000) * 1000);
        const id =
          kind === 'recipe'
            ? recipes.saveDraft(recipe('Soup'), undefined, true).draftId!
            : k.write('Soup');
        await settle();
        expect(onRelays(id)).toContain('Soup');
        k.remove(id);
        await settle();
        expect(onRelays(id)).toBe('');
      });

      it('just after saving, the waiting upload is stopped', async () => {
        await openPage(A);
        const id = k.write('Soup');
        await settle();
        k.remove(id);
        await rounds();
        expect(onRelays(id) ?? '').toBe('');
        expect(k.titles()).toEqual([]);
      });

      it('an upload the signer is slow to sign is older than the deletion', async () => {
        await openPage(A);
        h.signing = 20_000;
        const id = k.write('Soup');
        await vi.advanceTimersByTimeAsync(10_000);
        k.remove(id);
        await rounds();
        expect(onRelays(id)).toBe('');
        expect(k.titles()).toEqual([]);
      });

      it('come back if another device changed them afterwards', async () => {
        await openPage(A);
        const id = k.write('Soup');
        await later();
        h.refusing = true;
        k.remove(id);
        await settle();
        const last = h.sent.filter((e) => e.id === id).pop()!;
        const text = last.text.replaceAll('Soup', 'Stew');
        const created_at = Math.floor(Date.now() / 1000) + 60;
        h.sent.push({ ...last, text, content: text, created_at } as never);
        h.refusing = false;
        await rounds();
        expect(k.titles()).toEqual(['Stew']);
        expect(onRelays(id)).toContain('Stew');
      });
    });

    describe('from before drafts had an author', () => {
      const before = (last: string | null) => {
        storage.set(k.key, JSON.stringify([old('draft_old', 'Old soup')]));
        if (last) storage.set('nostrcooking_lastUserPubkey', last);
      };

      it('go to the last account, whoever signs in first', async () => {
        before(A);
        await openPage('');
        expect(k.titles()).toEqual([]);
        await change(B);
        expect(k.titles()).toEqual([]);
        await openPage(B);
        expect(k.titles()).toEqual([]);
        await change(A);
        expect(k.titles()).toEqual(['Old soup']);
        await openPage(B);
        expect(k.titles()).toEqual([]);
      });

      it('go to the account still signed in, if that was never recorded', async () => {
        before(null);
        await openPage(A);
        expect(k.titles()).toEqual(['Old soup']);
      });

      it('are kept but shown to nobody if the last account is unknown', async () => {
        before(null);
        await openPage('');
        await change(B);
        await openPage(B);
        await openPage(A);
        expect(k.titles()).toEqual([]);
        expect(storage.get(k.key)).toContain('Old soup');
        expect(h.sent).toEqual([]);
      });

      it("aren't uploaded until the cook saves them", async () => {
        before(A);
        await openPage(A);
        k.write('New soup');
        await later();
        await k.sync();
        await recipes.migrateLocalDraftsToRemote();
        await later();
        expect(h.sent.map((e) => e.id)).not.toContain('draft_old');

        await openPage(A); // still remembered after a reload
        await k.sync();
        await later();
        expect(h.sent.map((e) => e.id)).not.toContain('draft_old');

        k.edit('draft_old', 'Old soup, finished');
        await later();
        expect(sentAs(A).some((e) => e.id === 'draft_old')).toBe(true);
      });

      it("can be deleted without their id going to relays, and aren't lost in a refresh", async () => {
        before(A);
        await openPage(A);
        await recipes.forceRefreshFromRemote();
        expect(k.titles()).toEqual(['Old soup']);
        k.remove('draft_old');
        await later();
        expect(k.titles()).toEqual([]);
        expect(h.sent).toEqual([]);
        await openPage(A);
        expect(k.titles()).toEqual([]);
      });
    });

    it('written while signed out go to whoever signs in, not uploaded until saved', async () => {
      await openPage('');
      k.write('Soup');
      expect(k.titles()).toEqual(['Soup']);
      await change(A);
      expect(k.titles()).toEqual(['Soup']);
      await k.sync();
      await later();
      expect(h.sent).toEqual([]);
      await change('');
      expect(k.titles()).toEqual([]);
      await change(B);
      expect(k.titles()).toEqual([]);
    });

    it('stay where they are if the browser is full', async () => {
      storage.set(k.key, JSON.stringify([old('draft_old', 'Old soup')]));
      storage.set('nostrcooking_lastUserPubkey', A);
      const set = localStorage.setItem;
      localStorage.setItem = (key: string, value: string) => {
        if (key.startsWith(`${k.key}:`)) throw new Error('QuotaExceededError');
        set(key, value);
      };
      await openPage(A);
      expect(k.titles()).toEqual(['Old soup']);
      expect(storage.get(k.key)).toContain('Old soup');
    });
  });
}

describe('recipe drafts', () => {
  it('a page that only saves one keeps the others', async () => {
    await openPage(A);
    recipes.saveDraft(recipe('Soup'));
    vi.resetModules();
    await import('$lib/nostr');
    h.account.set(A);
    const fresh = await import('./draftStore');
    fresh.saveDraft(recipe('Stew')); // Cheffy and "fork" save without loading the list
    expect(JSON.parse(saved(RECIPES, A)!)).toHaveLength(2);
  });

  it('one that is on relays is not uploaded again by each sync', async () => {
    await openPage(A);
    vi.setSystemTime(Math.floor(Date.now() / 1000) * 1000 + 400);
    recipes.saveDraft(recipe('Soup'));
    await later();
    const sent = h.sent.length;
    expect(sent).toBeGreaterThan(0);
    await recipes.syncDrafts();
    await later();
    await recipes.syncDrafts();
    await later();
    expect(h.sent).toHaveLength(sent);
    const [soup] = get(recipes.draftsStore);
    expect(recipes.getDraftWithSyncState(soup.id)?.syncStatus).toBe('synced');
  });

  it('the one-time move to synced drafts only moves your own', async () => {
    await openPage(A);
    recipes.saveDraft(recipe('Soup'));
    await change(B);
    recipes.saveDraft(recipe('Bread'));
    h.sent = [];
    await recipes.migrateLocalDraftsToRemote();
    expect(h.sent.every((e) => e.pubkey === B && !e.text.includes('Soup'))).toBe(true);
  });

  it("an edit made while a sync is uploading isn't undone by it", async () => {
    await openPage('');
    storage.set(`${RECIPES}:${A}`, JSON.stringify([old('draft_1', 'Soup')]));
    h.beforeSign = () => {
      h.beforeSign = null;
      recipes.saveDraft(recipe('Soup with leeks'), 'draft_1');
    };
    await change(A);
    expect(get(recipes.draftsStore).map((d) => d.title)).toEqual(['Soup with leeks']);
    // The older one was uploaded, not this one.
    expect(recipes.getDraftWithSyncState('draft_1')?.syncStatus).not.toBe('synced');
    expect(saved(RECIPES, A)).toContain('leeks');
  });
});

describe('where a recipe draft is published', () => {
  const titles = () => get(recipes.draftsStore).map((d) => d.title);

  for (const address of [`30023:${A}:soup-1a2b3c4d`, `30023:${A}:https://example.com/soup`]) {
    it(`comes along to another device: ${address}`, async () => {
      await openPage(A);
      recipes.saveDraft({ ...recipe('Soup'), address });
      await later();
      storage.clear(); // another device: only what's on relays
      await openPage(A);
      await later();
      expect(get(recipes.draftsStore)).toMatchObject([{ title: 'Soup', address }]);
    });
  }

  it('comes along with the version it replaces and its first date', async () => {
    await openPage(A);
    const basis = { version: { id: 'v1', at: 100 }, sent: [{ id: 's1', at: 200 }] };
    recipes.saveDraft({ ...recipe('Soup'), address: `30023:${A}:soup`, basis, publishedAt: 1700000000 });
    await later();
    storage.clear();
    await openPage(A);
    await later();
    expect(get(recipes.draftsStore)).toMatchObject([
      { title: 'Soup', basis, publishedAt: 1700000000 }
    ]);
  });

  it('is chosen at the first save, so a copy on another device has it too', async () => {
    await openPage(A);
    const { draft } = recipes.saveDraft(recipe('Soup'));
    expect(draft!.address).toMatch(new RegExp(`^30023:${A}:soup-[a-z0-9]{10}$`));
    await later();
    storage.clear();
    await openPage(A);
    await later();
    expect(get(recipes.draftsStore)).toMatchObject([{ title: 'Soup', address: draft!.address }]);
  });

  it("is never another cook's", async () => {
    await openPage(A);
    const { draft } = recipes.saveDraft({ ...recipe('Soup'), address: `30023:${B}:soup` });
    expect(draft!.address).toMatch(new RegExp(`^30023:${A}:soup-`));
  });

  it("a tab that opened the draft before it had one can't erase or change it", async () => {
    await openPage(A);
    const { draft } = recipes.saveDraft(recipe('Soup'));
    const { draftId, draft: renamed } = recipes.saveDraft(recipe('Leek soup'), draft!.id);
    expect([draftId, renamed!.address]).toEqual([draft!.id, draft!.address]);
    // Another tab has stored one since.
    const key = `${RECIPES}:${A}`;
    const address = `30023:${A}:from-the-other-tab`;
    const list = JSON.parse(storage.get(key)!);
    storage.set(key, JSON.stringify([{ ...list[0], address }]));
    const other = { ...recipe('Onion soup'), address: draft!.address };
    expect(recipes.saveDraft(other, draft!.id).draft!.address).toBe(address);
  });

  it("a newer copy from an older version of the app doesn't erase it", async () => {
    await openPage(A);
    const { draft } = recipes.saveDraft(recipe('Soup'));
    await later();
    const { publishDraft } = await import('$lib/nip37DraftService');
    const { address: _, ...old } = draft!;
    await publishDraft({ ...old, title: 'Leek soup', updatedAt: old.updatedAt + 5000 }, A);
    await openPage(A);
    await later();
    expect(get(recipes.draftsStore)).toMatchObject([
      { title: 'Leek soup', address: draft!.address }
    ]);
  });

  for (const newer of ['here', 'on relays']) {
    it(`a copy without one doesn't hide it: newest ${newer}`, async () => {
      await openPage(A);
      const { draft } = recipes.saveDraft(recipe('Soup'));
      await later();
      const key = `${RECIPES}:${A}`;
      const [local] = JSON.parse(storage.get(key)!);
      // An old copy here, with no address; the relays have one.
      const updatedAt = local.updatedAt + (newer === 'here' ? 1000 : -1000);
      storage.set(key, JSON.stringify([{ ...local, address: undefined, updatedAt }]));
      await openPage(A);
      await later();
      expect(get(recipes.draftsStore)).toMatchObject([{ address: draft!.address }]);
    });
  }

  it('once sent, the draft is deleted, here and on relays, and the others stay', async () => {
    await openPage(A);
    recipes.saveDraft(recipe('Stew'));
    const { draft } = recipes.saveDraft(recipe('Soup'));
    await later();
    recipes.deletePublishedDraft(draft!);
    await later();
    expect(titles()).toEqual(['Stew']);
    expect(
      sentAs(A)
        .filter((e) => e.id === draft!.id)
        .at(-1)
    ).toMatchObject({ text: '' });
  });

  it("once sent, a draft changed since isn't deleted", async () => {
    await openPage(A);
    const { draft } = recipes.saveDraft(recipe('Soup'));
    await later();
    recipes.saveDraft(recipe('Soup with leeks'), draft!.id);
    recipes.deletePublishedDraft(draft!);
    expect(titles()).toEqual(['Soup with leeks']);
  });

  it("goes by what's stored, when another tab changed the drafts", async () => {
    await openPage(A);
    const soup = recipes.saveDraft(recipe('Soup')).draft!;
    const stew = recipes.saveDraft(recipe('Stew')).draft!;
    const list = JSON.parse(saved(RECIPES, A)!);
    const changed = list.map((d: { id: string }) =>
      d.id === soup.id ? { ...d, title: 'Soup with leeks', updatedAt: soup.updatedAt + 1 } : d
    );
    storage.set(`${RECIPES}:${A}`, JSON.stringify([...changed, old('draft_3', 'Pie')]));
    recipes.deletePublishedDraft(soup);
    recipes.deletePublishedDraft(stew);
    const left = JSON.parse(saved(RECIPES, A)!).map((d: { title: string }) => d.title);
    expect(left.sort()).toEqual(['Pie', 'Soup with leeks']);
  });

  it("never touches another account's drafts", async () => {
    await openPage(A);
    const { draft } = recipes.saveDraft(recipe('Soup'));
    await change(B);
    recipes.deletePublishedDraft(draft!);
    expect(saved(RECIPES, A)).toContain('Soup');
  });
});

it("a draft deleted while a sync uploads the others isn't uploaded after all", async () => {
  await openPage('');
  storage.set(
    `${RECIPES}:${A}`,
    JSON.stringify([old('draft_1', 'Soup'), old('draft_2', 'Stew'), old('draft_3', 'Pie')])
  );
  let first = true;
  h.beforeSign = () => {
    if (first) for (const id of ['draft_2', 'draft_3']) recipes.deleteDraft(id);
    first = false;
  };
  await change(A);
  await later();
  await recipes.syncDrafts();
  await later();
  expect(h.sent.filter((e) => e.text).map((e) => e.id)).toEqual(['draft_1']);
  expect(get(recipes.draftsStore).map((d) => d.title)).toEqual(['Soup']);
});

describe('article drafts', () => {
  it('one emptied and then written again is kept', async () => {
    await openPage(A);
    const id = kinds.article.write('Soup');
    await later();
    h.refusing = true;
    kinds.article.edit(id, '');
    await settle();
    expect(get(articles.drafts)).toEqual([]);
    h.refusing = false;
    articles.saveDraft({ ...get(articles.pendingDraft)!, title: 'Stew' });
    expect(storage.get(`zapcooking_deleted_drafts:${A}`)).toBe('[]');
    await later();
    await articles.syncDraftsFromRemote();
    await later();
    expect(kinds.article.titles()).toEqual(['Stew']);
    const last = h.sent.sort((a, b) => a.created_at - b.created_at).pop()!;
    expect(last.text).toContain('Stew');
  });

  it('an open editor closes for another account, but not for someone signing in', async () => {
    await openPage('');
    articles.openNewDraft();
    await change(A);
    expect(get(articles.longformEditorOpen)).toBe(true);
    expect(get(articles.currentDraft)).not.toBeNull();
    await change(B);
    expect(get(articles.longformEditorOpen)).toBe(false);
    expect(get(articles.currentDraft)).toBeNull();
  });

  it("an autosave of an old one doesn't count as saving it", async () => {
    storage.set(ARTICLES, JSON.stringify([old('draft_old', 'Old')]));
    storage.set('nostrcooking_lastUserPubkey', A);
    await openPage(A);
    articles.saveDraft({ ...get(articles.drafts)[0], title: 'Old, edited' }, false);
    articles.saveDraft({ ...articles.createNewDraft(), title: 'New' });
    await later();
    await articles.syncDraftsFromRemote();
    await later();
    expect(h.sent.map((e) => e.id)).not.toContain('draft_old');
  });
});

describe('the unfinished post', () => {
  const post = (content: string, extra = {}) => JSON.stringify({ content, ...extra });
  const content = (who: string) => {
    const raw = notes.readNoteDraft(who);
    return raw && JSON.parse(raw).content;
  };
  const keep = (who: string, raw: string) => storage.set(notes.draftKey(NOTE, who), raw);

  it('is only for its author', async () => {
    await openPage(A);
    keep(A, post('soup'));
    expect(content(B)).toBeNull();
    expect(content('')).toBeNull();
    expect(content(A)).toBe('soup');
  });

  it('from before goes to the last account, or to nobody', async () => {
    storage.set(NOTE, post('old'));
    storage.set('nostrcooking_lastUserPubkey', A);
    await openPage(B);
    expect(content(B)).toBeNull();
    expect(content('')).toBeNull();
    expect(content(A)).toBe('old');

    storage.clear();
    storage.set(NOTE, post('old'));
    await openPage('');
    await change(B);
    expect(content(B)).toBeNull();
    expect(storage.get(NOTE)).toBe(post('old'));
  });

  it('written before signing in is the one to go on with; the other comes back after', async () => {
    storage.set(NOTE, post('old'));
    storage.set('nostrcooking_lastUserPubkey', A);
    await openPage('');
    keep(A, post('parked'));
    keep('', post('just written'));
    await change(A);
    expect(content(A)).toBe('just written');
    storage.delete(notes.draftKey(NOTE, A)); // posted
    expect(content(A)).toBe('parked');
    storage.delete(notes.draftKey(NOTE, A));
    expect(content(A)).toBe('old');
    storage.delete(notes.draftKey(NOTE, A));
    expect(content(A)).toBeNull();
  });

  it('copied from a scheduled post is not passed on', async () => {
    await openPage('');
    keep('', post('scheduled', { rescheduling: { id: '1' } }));
    await change(A);
    expect(content(A)).toBeNull();
  });

  it('leaves the screen with its author, and stays for someone signing in', async () => {
    await openPage('');
    const composer = await import('./monoComposerStore');
    composer.openMonoComposer('notes');
    await change(A);
    expect(get(composer.monoComposerOpen)).toBe(true);
    await change('');
    expect(get(composer.monoComposerOpen)).toBe(false);
  });
});

it('an open editor saves for the account that wrote it', async () => {
  await openPage(A);
  owner.beforeDraftOwnerChanges(() => void recipes.saveDraft(recipe('Last words')));
  await change(B);
  expect(saved(RECIPES, A)).toContain('Last words');
  expect(saved(RECIPES, B) ?? '').not.toContain('Last words');
  await later();
  expect(sentAs(B)).toEqual([]);
});

it('Sync works when the page opened before the sign-in was restored', async () => {
  h.locked = true;
  await openPage(A);
  h.locked = false;
  kinds.recipe.write('Soup');
  await kinds.recipe.sync();
  expect(sentAs(A).length).toBeGreaterThan(0);
});

describe('what the signer is asked to encrypt', () => {
  beforeEach(() => {
    h.declining = '';
    h.asked = [];
    h.starting = Promise.resolve();
  });

  for (const kind of ['recipe', 'article'] as const) {
    it(`${kind}: nothing once its author has left`, async () => {
      await openPage(A);
      let start = () => {};
      h.starting = new Promise((resolve) => (start = resolve));
      const saving =
        kind === 'recipe'
          ? recipes.saveDraft(recipe('Soup'), undefined, true).syncPromise
          : articles.saveDraft({ ...articles.createNewDraft(), title: 'Soup' }).syncPromise;
      await change(B);
      start();
      await later();
      expect(await saving).toBe(false);
      expect(h.asked.filter((a) => a.to === A)).toEqual([]);
    });
  }

  it('a "no" is not followed by another prompt every few minutes', async () => {
    await openPage(A);
    h.declining = 'You rejected this request';
    kinds.recipe.write('Soup');
    await later();
    // Pages from earlier tests share the pretend account, so not always 1.
    const asked = h.asked.length;
    expect(asked).toBeGreaterThan(0);
    await later();
    await later();
    expect(h.asked).toHaveLength(asked);
    expect(kinds.recipe.titles()).toEqual(['Soup']); // still here

    // Pressing Save or Sync asks again.
    h.declining = '';
    const { resumeDraftUploads } = await import('./nip37DraftService');
    resumeDraftUploads();
    await later();
    expect(sentAs(A)).not.toEqual([]);
  });

  it('several drafts due at once: a "no" to the first is a "no" to them all', async () => {
    await openPage(A);
    h.asked = [];
    h.declining = 'You rejected this request';
    const { publishArticleDraft } = await import('./nip37DraftService');
    const drafts = ['1', '2', '3'].map((id) => old(id, `Read ${id}`));
    const sent = await Promise.all(drafts.map((d) => publishArticleDraft(d as never, A)));
    expect(sent).toEqual([false, false, false]);
    expect(h.asked).toHaveLength(1);
  });

  it('a "no" from one account does not stop the next', async () => {
    await openPage(A);
    h.declining = 'You rejected this request';
    kinds.recipe.write('Soup');
    await later();
    h.declining = '';
    await change(B);
    kinds.recipe.write('Bread');
    await later();
    expect(sentAs(B)).not.toEqual([]);
  });
});
