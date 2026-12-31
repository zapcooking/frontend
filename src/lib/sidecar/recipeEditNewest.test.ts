// @vitest-environment jsdom
/**
 * Publishing an edit replaces the whole recipe. A version saved on another device must not
 * be lost without the cook saying so, and neither must what they typed.
 *
 * The real composer, dialog, check and NDK, against small relays in memory. The cook saves
 * to three of them. `shared` stands for the recipe relays our apps also send to.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get, type Writable } from 'svelte/store';
import NDK, { NDKPrivateKeySigner, type NDKEvent } from '@nostr-dev-kit/ndk';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';

interface Faked {
  pubkey: string;
  listed: string[] | null;
  shared: string[];
  authMethod: string;
  /** What the queue says about a send, and what it does with it. */
  outcome: 'sent' | 'queued' | 'failed';
  deliver: (event: object) => void;
  posted: { id: string; created_at: number; tags: string[][] }[];
  waiting: object[];
}
const h: Faked = vi.hoisted(() => ({
  pubkey: '',
  listed: null,
  shared: [],
  authMethod: 'nsec',
  outcome: 'sent',
  deliver: () => {},
  posted: [],
  waiting: []
}));

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable(null),
    ndkReady: Promise.resolve(),
    userPublickey: writable(''),
    getCurrentRelays: () => [],
    PANTRY_RELAY_URL: 'wss://pantry.example'
  };
});
vi.mock('$lib/relays/relaySets', () => ({
  RELAY_SETS: {
    articles: {
      get relays() {
        return h.shared;
      }
    },
    default: { relays: [] }
  }
}));
vi.mock('$lib/relayListCache', () => ({
  getOutboxRelays: async () => h.listed ?? [],
  getOutboxRelaysMany: async () => new Map(),
  relayListCache: { get: async () => h.listed && { read: [], write: h.listed, updatedAt: 0 } }
}));
vi.mock('$lib/publishQueue', async () => {
  const { writable } = await import('svelte/store');
  return {
    publishQueue: {
      onRecipeGaveUp: () => () => {},
      getPendingPublishes: async () => h.waiting,
      publishWithRetry: async (event: NDKEvent) => {
        if (!event.sig) await event.sign();
        h.posted.push(event.rawEvent() as (typeof h.posted)[number]);
        h.deliver(event.rawEvent());
        return {
          success: h.outcome === 'sent',
          queued: h.outcome === 'queued',
          error: 'No relay took it'
        };
      }
    },
    unsentItems: writable([])
  };
});
vi.mock('$lib/authManager', () => ({
  getAuthManager: () => ({
    ensureNip46SignerReady: async () => {},
    getSignerSwap: () => null,
    getState: () => ({ authMethod: h.authMethod })
  })
}));
vi.mock('$lib/nip37DraftService', () => ({
  fetchRemoteDraftSet: async () => ({ drafts: [], foreignIds: [], complete: true }),
  findDraftCopies: async () => new Map(),
  resumeDraftUploads: vi.fn(),
  publishDraftDebounced: vi.fn(),
  publishDraft: async () => true,
  publishArticleDraftDebounced: vi.fn(),
  findRemoteDrafts: async () => [],
  deleteDraftRemote: async () => 1,
  isDraftSyncAvailable: () => false,
  cancelPendingPublish: vi.fn()
}));
vi.mock('$lib/composerDraftsIO', () => ({
  composerDraftSync: () => ({
    sync: async () => ({ failed: 0 }),
    save: async () => ({ failed: 0 })
  })
}));
vi.mock('$lib/toast', () => ({ showToast: vi.fn() }));
const source = vi.hoisted(() => ({ look: vi.fn(async () => null as string | null) }));
vi.mock('$lib/recipeSource', async (original: () => Promise<object>) => ({
  ...(await original()),
  findSourceDuplicate: source.look
}));
vi.mock('./host', () => ({
  applyAvatar: vi.fn(),
  dryRunRequested: () => false,
  routeGifSearchThroughApp: () => () => {},
  composerPool: () => ({ querySync: async () => [], publish: () => [], close: vi.fn() }),
  buildSidecarDeps: () => ({
    activePubkey: () => h.pubkey,
    NT: { nip19: { npubEncode: (pk: string) => pk, decode: vi.fn() } },
    getProfile: () => null,
    cachedProfile: () => null,
    applyAvatar: vi.fn(),
    shortNpub: (npub: string) => npub,
    fetchPreviewProfile: async () => null
  })
}));

import { ndk as ndkStore, userPublickey } from '$lib/nostr';
import { draftsStore, initializeDraftStore, saveDraft } from '$lib/draftStore';
import { beforeEditing } from '$lib/recipeVersions';
import type { RecipeBasis } from '$lib/recipeBasis';
import { TestRelay, type StoredEvent } from '../../test/testRelay';
import { mountMonoComposer } from './mount';
import { recipeStateFromEvent } from './recipeBridge';

(window as unknown as Record<string, unknown>).SidecarI18n = {
  t: (k: string) => k,
  tn: (k: string) => k,
  fill: (s: string) => [s]
};

const NEWER = "There's a newer version of this recipe";
const NOT_CHECKED = "Your edit isn't published yet";
const DELETED = 'This recipe was deleted somewhere else';
const T0 = Math.floor(Date.now() / 1000) - 10_000;
const secret = generateSecretKey();
const me = getPublicKey(secret);
const ADDRESS = `30023:${me}:pasta`;

const CONTENT =
  '## Details\n\n- ⏲️ Prep time: 1\n- 🍳 Cook time: 1\n- 🍽️ Servings: 2\n\n## Ingredients\n\n- pasta\n\n## Directions\n\n1. Boil.\n';
const recipe = (title: string, after: number, d = 'pasta') =>
  finalizeEvent(
    {
      kind: 30023,
      created_at: T0 + after,
      content: CONTENT,
      tags: [
        ['d', d],
        ['title', title],
        ['summary', 'Good'],
        ['image', 'https://example.com/a.jpg'],
        ['t', 'zapcooking'],
        ['t', 'zapcooking-pasta'],
        ['t', 'zapcooking-italian']
      ]
    },
    secret
  );
/** As the website deletes: a blank replacement and a request. */
const deletion = (after: number) => [
  finalizeEvent(
    {
      kind: 30023,
      created_at: T0 + after,
      content: '',
      tags: [
        ['d', 'pasta'],
        ['deleted', 'true']
      ]
    },
    secret
  ),
  finalizeEvent({ kind: 5, created_at: T0 + after, content: '', tags: [['a', ADDRESS]] }, secret)
];
const old = recipe('Pasta', 0);

let own: TestRelay[];
let shared: TestRelay;
let client: NDK;
let container: HTMLDivElement;
let handle: Awaited<ReturnType<typeof mountMonoComposer>> | null;
const realTimeout = globalThis.setTimeout;

const everywhere = (...events: StoredEvent[]) =>
  [...own, shared].forEach((r) => r.events.push(...events));
const text = () => document.body.textContent ?? '';
const titleField = () => container.querySelector<HTMLInputElement>('.mono-lf-title')!;
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)!;
const post = () => container.querySelector<HTMLButtonElement>('[data-mono="post"]')!;
/** Through the review first, and past the moment where Publish could be half of a double-click. */
async function publish() {
  if (post().textContent!.includes('Review')) post().click();
  for (let i = 0; i < 5; i++) await Promise.resolve();
  const { now } = Date;
  const later = vi.spyOn(Date, 'now').mockImplementation(() => now() + 1000);
  post().click();
  later.mockRestore();
}
const titles = () => h.posted.map((e) => e.tags.find((t) => t[0] === 'title')![1]);
const asked = (title: string) =>
  vi.waitFor(() => expect(text()).toContain(title), { timeout: 5000, interval: 10 });
const sent = (count = 1) =>
  vi.waitFor(() => expect(h.posted).toHaveLength(count), { timeout: 5000, interval: 10 });
/** Pressing it is over, whichever way. */
const idle = () =>
  vi.waitFor(() => expect(post().disabled).toBe(false), { timeout: 5000, interval: 10 });

function type(title: string) {
  // From the review, back to the form.
  if (!titleField()) button('Back to editor').click();
  titleField().value = title;
  titleField().dispatchEvent(new Event('input', { bubbles: true }));
}
async function openFork(event: StoredEvent, unchecked = false) {
  const { NDKEvent } = await import('@nostr-dev-kit/ndk');
  const state = recipeStateFromEvent(new NDKEvent(client, event), me);
  if ('error' in state) throw new Error(state.error);
  handle = await mountMonoComposer(container, {
    tab: 'recipes',
    lockedTab: 'recipes',
    live: true,
    initialRecipeState: { ...state, unchecked }
  });
}
/** As "Edit Recipe" makes it, or with no `basis`, as it did before. */
function draftOf(address: string | undefined, basis?: RecipeBasis, more: object = {}) {
  return saveDraft(
    {
      title: 'Pasta',
      images: ['https://example.com/a.jpg'],
      tags: [{ title: 'Italian' }],
      summary: 'Good',
      chefsnotes: '',
      preptime: '1',
      cooktime: '1',
      servings: '2',
      ingredients: ['pasta'],
      directions: ['Boil.'],
      additionalMarkdown: '',
      address,
      basis,
      ...more
    },
    undefined,
    false
  ).draftId!;
}
async function openDraft(id: string) {
  handle?.destroy();
  handle = await mountMonoComposer(container, {
    tab: 'recipes',
    live: true,
    initialRecipeDraftId: id
  });
}
/** In the form, or in the review of it. */
const shownTitle = () =>
  titleField()?.value ?? container.querySelector('.mono-read-preview-title')?.textContent;
/** Stopped: nothing was sent, and the form is as it was. */
async function stopped(title: string) {
  await asked(title);
  expect(h.posted).toEqual([]);
  expect(shownTitle()).toBe('My pasta');
}

beforeEach(async () => {
  for (const name of ['log', 'warn', 'error'] as const)
    vi.spyOn(console, name).mockImplementation(() => {});
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  vi.stubGlobal('requestAnimationFrame', (run: (now: number) => void) =>
    realTimeout(() => run(performance.now()), 0)
  );
  // A silent relay is waited for for 10 seconds.
  vi.stubGlobal('setTimeout', (run: () => void, ms = 0) => realTimeout(run, ms / 25));
  localStorage.clear();
  own = [new TestRelay(), new TestRelay(), new TestRelay()];
  shared = new TestRelay();
  Object.assign(h, {
    pubkey: me,
    listed: own.map((r) => r.url),
    shared: [shared.url],
    authMethod: 'nsec',
    outcome: 'sent',
    deliver: () => {},
    posted: [],
    waiting: []
  });
  client = new NDK({
    explicitRelayUrls: own.map((r) => r.url),
    signer: new NDKPrivateKeySigner(Buffer.from(secret).toString('hex'))
  });
  void client.connect();
  await vi.waitFor(() => expect(client.pool.connectedRelays()).toHaveLength(3));
  (ndkStore as unknown as Writable<NDK>).set(client);
  (userPublickey as Writable<string>).set(me);
  initializeDraftStore();
  container = document.createElement('div');
  document.body.append(container);
  handle = null;
});
afterEach(() => {
  handle?.destroy();
  for (const relay of client.pool.relays.values()) relay.disconnect();
  [...own, shared].forEach((r) => r.close());
  (userPublickey as Writable<string>).set('');
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('looking before the editor opens', () => {
  const open = () => beforeEditing(client, ADDRESS, old);

  it('finds the newest version, on one relay only or on a shared one', async () => {
    everywhere(old);
    expect(await open()).toEqual({ status: 'newest' });
    shared.events.push(recipe('From my laptop', 10));
    expect(await open()).toMatchObject({ status: 'newer', event: { created_at: T0 + 10 } });
    own[2].events.push(recipe('From my phone', 20));
    expect(await open()).toMatchObject({ status: 'newer', event: { created_at: T0 + 20 } });
  });

  it('leaves out copies that are not signed, or are another recipe', async () => {
    everywhere(old, { ...recipe('Forged', 10), sig: '0'.repeat(128) }, recipe('Soup', 10, 'soup'));
    expect(await open()).toEqual({ status: 'newest' });
  });

  it('says when it was deleted, unless it was published again since', async () => {
    everywhere(old, ...deletion(10));
    expect(await open()).toEqual({ status: 'deleted', at: T0 + 10 });
    everywhere(recipe('Pasta again', 20));
    expect(await open()).toMatchObject({ status: 'newer', event: { created_at: T0 + 20 } });
  });

  it('says when it could not look: no relay answers, or the relay list is not known', async () => {
    everywhere(old);
    h.listed = null;
    expect(await open()).toMatchObject({ status: 'not-checked' });
    h.listed = own.map((r) => r.url);
    [...own, shared].forEach((r) => (r.silent = true));
    expect(await open()).toMatchObject({ status: 'not-checked' });
  });

  it('counts an edit from this browser that is still waiting to be sent', async () => {
    everywhere(old);
    const { kind, content, tags, created_at, pubkey } = recipe('Waiting', 10);
    h.waiting = [{ pubkey, eventData: { kind, content, tags, created_at } }];
    expect(await open()).toMatchObject({
      status: 'newer',
      event: { id: recipe('Waiting', 10).id }
    });
  });

  it('shows the notice in the editor only when it could not look', async () => {
    const notice = () => container.querySelector<HTMLElement>('[data-mono="recipe-unchecked"]')!;
    await openFork(old, true);
    expect(notice().hidden).toBe(false);
    handle!.destroy();
    await openFork(old);
    expect(notice().hidden).toBe(true);
  });
});

// The two ways into an edit.
const ways: Array<[string, () => Promise<void>]> = [
  ['/fork', () => openFork(old)],
  [
    'Edit Recipe',
    () => openDraft(draftOf(ADDRESS, { version: { id: old.id, at: old.created_at } }))
  ]
];
for (const [way, open] of ways) {
  describe(`publishing an edit from ${way}`, () => {
    beforeEach(async () => {
      everywhere(old);
      await open();
      type('My pasta');
    });

    it('publishes when there is nothing newer', async () => {
      await publish();
      await sent();
      expect(titles()).toEqual(['My pasta']);
      expect(text()).not.toContain(NEWER);
    });

    it('stays stopped while the relay list is not known, even if every other relay answers', async () => {
      h.listed = null;
      await publish();
      await stopped(NOT_CHECKED);
      button('Try again').click();
      await idle();
      await stopped(NOT_CHECKED);
    });

    it('asks about a deletion when a relay has only the blank replacement', async () => {
      own[0].events.push(deletion(10)[0]);
      await publish();
      await stopped(DELETED);
    });

    it("asks about a newer version on an app relay that isn't in the cook's list", async () => {
      h.listed = [own[0].url, own[1].url];
      own[2].events.push(recipe('From my laptop', 10));
      await publish();
      await stopped(NEWER);
    });

    it('sends nothing if the account changes while a key kept here signs', async () => {
      const sign = client.signer!.sign.bind(client.signer);
      let signed = false;
      vi.spyOn(client.signer!, 'sign').mockImplementation(
        async (event: Parameters<typeof sign>[0]) => {
          const signature = await sign(event);
          h.pubkey = 'b'.repeat(64);
          (userPublickey as Writable<string>).set(h.pubkey);
          signed = true;
          return signature;
        }
      );
      await publish();
      await vi.waitFor(() => expect(signed).toBe(true), { timeout: 5000, interval: 10 });
      await new Promise((r) => realTimeout(r, 200));
      expect(h.posted).toEqual([]);
    });

    it('asks about a deletion when a relay has only the request', async () => {
      shared.events.push(deletion(10)[1]);
      await publish();
      await stopped(DELETED);
    });

    it('asks about a newer version first, and is dated after it', async () => {
      // From a device whose clock is ahead.
      const newer = recipe('From my laptop', 10_500);
      own[2].events.push(newer);
      await publish();
      await stopped(NEWER);
      button('Publish mine instead').click();
      await sent();
      expect(h.posted[0].created_at).toBeGreaterThan(newer.created_at);
    });

    it('asks again when an even newer one turns up', async () => {
      everywhere(recipe('Second', 10));
      await publish();
      await stopped(NEWER);
      everywhere(recipe('Third', 20));
      button('Publish mine instead').click();
      await idle();
      await stopped(NEWER);
      button('Publish mine instead').click();
      await sent();
    });

    it('shows the newer version to read, and going back keeps what was typed', async () => {
      everywhere(recipe('From my laptop', 10));
      await publish();
      await stopped(NEWER);
      button('See the newer version').click();
      await asked('From my laptop');
      expect(text()).toContain('Boil.');
      button('Keep editing').click();
      await vi.waitFor(() => expect(text()).not.toContain('From my laptop'));
      expect(titleField().value).toBe('My pasta');
      // Reading it isn't an answer.
      await publish();
      await stopped(NEWER);
    });

    it('asks before bringing back a deleted recipe', async () => {
      everywhere(...deletion(10_500));
      await publish();
      await stopped(DELETED);
      button('Publish mine').click();
      await sent();
      expect(h.posted[0].created_at).toBeGreaterThan(T0 + 10_500);
    });

    it('stays stopped while no relay answers', async () => {
      [...own, shared].forEach((r) => (r.silent = true));
      await publish();
      await stopped(NOT_CHECKED);
      button('Try again').click();
      await idle();
      await stopped(NOT_CHECKED);
      [...own, shared].forEach((r) => (r.silent = false));
      button('Try again').click();
      await sent();
    });

    it('goes on without one silent relay, only after Try again', async () => {
      own[2].silent = true;
      await publish();
      await stopped(NOT_CHECKED);
      // Going back to the form and publishing isn't Try again.
      button('Keep editing').click();
      await vi.waitFor(() => expect(text()).not.toContain(NOT_CHECKED));
      await publish();
      await stopped(NOT_CHECKED);
      button('Try again').click();
      await sent();
    });

    it('does not go on without a different one, or without two', async () => {
      own[2].silent = true;
      await publish();
      await stopped(NOT_CHECKED);
      own[2].silent = false;
      own[1].silent = true;
      button('Try again').click();
      await idle();
      await stopped(NOT_CHECKED);
      own[2].silent = true;
      button('Try again').click();
      await idle();
      await stopped(NOT_CHECKED);
    });

    it('asks about a newer version even while a relay is silent', async () => {
      own[2].silent = true;
      own[0].events.push(recipe('From my laptop', 10));
      await publish();
      await stopped(NEWER);
    });

    it('looks again after a signer app was asked', async () => {
      h.authMethod = 'nip46';
      const sign = client.signer!.sign.bind(client.signer);
      vi.spyOn(client.signer!, 'sign').mockImplementation(
        async (event: Parameters<typeof sign>[0]) => {
          everywhere(recipe('From my laptop', 10));
          return sign(event);
        }
      );
      await publish();
      await stopped(NEWER);
    });

    it('knows its own last try, but not a version saved elsewhere since', async () => {
      h.outcome = 'queued';
      h.deliver = (event) => own[1].events.push(event as StoredEvent);
      await publish();
      await sent(1);
      await vi.waitFor(() => expect(text()).toContain('slow to respond'));
      type('My pasta 2');
      await publish();
      await sent(2);
      expect(h.posted[1].created_at).toBeGreaterThan(h.posted[0].created_at);
      expect(text()).not.toContain(NEWER);
      everywhere(recipe('From my laptop', 10_500));
      type('My pasta 3');
      await publish();
      await asked(NEWER);
      expect(h.posted).toHaveLength(2);
    });
  });
}

it('a silent relay is not ignored when the others only have an older copy', async () => {
  everywhere(old);
  await openFork(recipe('Pasta 2', 10));
  type('My pasta');
  own[2].silent = true;
  await publish();
  await stopped(NOT_CHECKED);
  button('Try again').click();
  await idle();
  await stopped(NOT_CHECKED);
});

describe('drafts that do not say what they started from', () => {
  it('an edit is stopped while no relay answers, however often it is tried', async () => {
    await openDraft(draftOf(ADDRESS));
    type('My pasta');
    [...own, shared].forEach((r) => (r.silent = true));
    await publish();
    await stopped(NOT_CHECKED);
    button('Try again').click();
    await idle();
    await stopped(NOT_CHECKED);
  });

  it('a silent relay is not ignored, and a copy on another one is asked about', async () => {
    await openDraft(draftOf(ADDRESS));
    type('My pasta');
    own[2].silent = true;
    await publish();
    await stopped(NOT_CHECKED);
    button('Try again').click();
    await idle();
    await stopped(NOT_CHECKED);
    own[0].events.push(old);
    button('Try again').click();
    await idle();
    await stopped(NEWER);
    button('Publish mine instead').click();
    await idle();
    await stopped(NOT_CHECKED);
    // It's known now which version it replaces.
    button('Try again').click();
    await sent();
  });

  it('one with a first date is an edit, even at an address like its own', async () => {
    const id = draftOf(undefined, undefined, { publishedAt: T0 });
    await openDraft(id);
    type('My pasta');
    [...own, shared].forEach((r) => (r.silent = true));
    await publish();
    await stopped(NOT_CHECKED);
  });

  it('a new recipe publishes without a check', async () => {
    await openDraft(draftOf(undefined));
    type('My pasta');
    [...own, shared].forEach((r) => (r.silent = true));
    await publish();
    await sent();
  });
});

describe('a new recipe', () => {
  /** Not saved as a draft yet, so its address gets a random ending. */
  async function openNew() {
    const { createEmptyRecipeState } = await import('./recipeBridge');
    handle = await mountMonoComposer(container, {
      tab: 'recipes',
      live: true,
      initialRecipeState: {
        ...createEmptyRecipeState(),
        title: 'Pasta',
        images: ['https://example.com/a.jpg'],
        tags: [{ title: 'Italian' }],
        summary: 'Good',
        preptime: '1',
        cooktime: '1',
        servings: '2',
        ingredients: ['pasta'],
        directions: ['Boil.']
      }
    });
  }

  for (const outcome of ['queued', 'failed'] as const) {
    it(`sent a second time after it ${outcome}, also from its draft later, knows its own copy`, async () => {
      await openNew();
      h.outcome = outcome;
      h.deliver = (event) => own[1].events.push(event as StoredEvent);
      type('My pasta');
      await publish();
      await sent(1);
      await vi.waitFor(() => expect(get(draftsStore)[0].basis?.sent).toHaveLength(1));
      const [{ id }] = get(draftsStore);
      await openDraft(id);
      type('My pasta 2');
      await publish();
      await sent(2);
      expect(text()).not.toContain(NEWER);
      expect(h.posted[1].tags[0]).toEqual(h.posted[0].tags[0]);
      expect(h.posted[1].created_at).toBeGreaterThan(h.posted[0].created_at);
      // Changed on another device since.
      const d = h.posted[0].tags[0][1];
      everywhere(recipe('From my laptop', 10_500, d));
      await openDraft(id);
      type('My pasta 3');
      await publish();
      await asked(NEWER);
      expect(h.posted).toHaveLength(2);
    });
  }

  it('is not held back by relays that do not answer the second time', async () => {
    await openNew();
    h.outcome = 'failed';
    await publish();
    await sent(1);
    await idle();
    [...own, shared].forEach((r) => (r.silent = true));
    await publish();
    await sent(2);
  });
});

describe('the signing app', () => {
  it('is asked once for an edit, and once for a new recipe', async () => {
    everywhere(old);
    const sign = vi.spyOn(client.signer!, 'sign');
    await openFork(old);
    type('My pasta');
    await publish();
    await sent();
    expect(sign).toHaveBeenCalledTimes(1);
    await openDraft(draftOf(undefined, { isNew: true }));
    await idle();
    await publish();
    await sent(2);
    expect(sign).toHaveBeenCalledTimes(2);
  });

  it('that never answers sends no edit, and an answer that comes late changes nothing', async () => {
    everywhere(old);
    let answer = (_: string) => {};
    vi.spyOn(client.signer!, 'sign').mockReturnValue(new Promise((r) => (answer = r)));
    await openFork(old);
    type('My pasta');
    await publish();
    await stopped("Your signing app didn't answer");
    await idle();
    answer('0'.repeat(128));
    await new Promise((r) => realTimeout(r, 50));
    expect(h.posted).toEqual([]);
  });
});

it('another recipe from the same link stops a new recipe, not an edit', async () => {
  everywhere(old);
  source.look.mockResolvedValue('/recipe/another');
  const sourceUrl = 'https://example.com/pasta';
  await openDraft(draftOf(ADDRESS, { version: { id: old.id, at: old.created_at } }, { sourceUrl }));
  await publish();
  await vi.waitFor(() => expect(h.posted).toHaveLength(1));
  expect(source.look).not.toHaveBeenCalled();
  await openDraft(draftOf(undefined, { isNew: true }, { sourceUrl }));
  await publish();
  await vi.waitFor(() => expect(container.textContent).toContain('already published a recipe from this source'));
  expect(h.posted).toHaveLength(1);
  source.look.mockResolvedValue(null);
});
