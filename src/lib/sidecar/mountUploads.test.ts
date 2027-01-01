// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bottomDockOccupied } from '$lib/stores/bottomDock';
import { get, writable } from 'svelte/store';

// What an upload brings back goes to the draft it was started in, whatever is on
// screen (or not) when it arrives.

const h = vi.hoisted(() => ({
  pubkey: 'a'.repeat(64),
  uploads: [] as Array<{ name: string; done: (url: string) => void; fail: (e: Error) => void }>,
  toasts: [] as Array<[string, string]>,
  toastAction: undefined as { label: string; onClick(): void } | undefined,
  /** Held until the test lets the signer answer. */
  signer: Promise.resolve() as Promise<unknown>,
  asked: 0,
  /** The signature itself, for each event asked about. */
  sign: (async () => 'f'.repeat(128)) as () => Promise<string>,
  /** The relay copy's deletion, held until the test lets it finish. */
  blank: Promise.resolve(1) as Promise<number>,
  syncs: false,
  /** Draft syncs asked for, and what they come to. */
  synced: [] as Array<{ retry?: boolean }>,
  report: { failed: 0 } as { failed: number; unopened?: number },
  /** What relays say they have. */
  found: [] as Array<{ id: string; draftType: string; createdAt: number; expiresAt: number | null }>,
  /** What publishing a recipe comes to. */
  sent: { success: true } as Record<string, unknown>,
  /** Notes and polls handed to the publish queue. */
  posted: [] as Array<{ content: string; tags: string[][]; mode: string }>,
  /** Set: each post is saved at once, then waits for one of these before it's sent. */
  queueWaits: [] as Promise<unknown>[],
  /** Mining, until the test lets it finish. */
  mined: Promise.resolve() as Promise<unknown>,
  /** What a relay says to a mined post. */
  relay: (async () => 'ok') as () => Promise<unknown>,
  /** How each post handed to the scheduler is to be sent. */
  scheduled: [] as object[],
  /** And the last one's tags. */
  scheduledTags: [] as string[][],
  gaveUp: (_address: string) => {},
  /** The draft the queue deletes once the recipe is sent, if it is still as it was. */
  queuedDraft: undefined as { id: string; updatedAt: number } | undefined,
  /** The recipe and article drafts on relays, and whether they could be read. */
  remote: [] as unknown[],
  readable: true,
  /** Notes sent by their own button, and whether that works. */
  savedNotes: [] as string[],
  saves: true,
  sentArticles: [] as string[],
  /** What a sync of notes and polls does before it is done. */
  onSync: (async () => {}) as () => Promise<any>
}));

vi.mock('$lib/nostr', () => ({
  ndk: writable({
    fetchEvent: async () => null,
    fetchEvents: async () => new Set(),
    signer: { user: async () => ({ pubkey: h.pubkey }), sign: () => h.sign() },
    assertSigner: () => {},
    getUser: (who: { pubkey: string }) => ({ ...who, fetchProfile: async () => null }),
    debug: { extend: () => () => {} },
    pool: { relays: new Map() }
  }),
  ndkReady: Promise.resolve(),
  userPublickey: writable(''),
  getCurrentRelays: () => ['wss://one.example', 'wss://two.example'],
  PANTRY_RELAY_URL: 'wss://pantry.example'
}));
vi.mock('$lib/scheduleClient', async () => ({
  ...((await vi.importActual('$lib/scheduleClient')) as object),
  signForSchedule: async (event: object) => ({ ok: true, event }),
  scheduleEvent: async (event: { tags: string[][] }, how: object) => {
    h.scheduledTags = event.tags;
    h.scheduled.push(how);
    return { ok: true };
  }
}));
vi.mock('$lib/nip37DraftService', () => ({
  fetchRemoteDraftSet: async () => ({ drafts: h.remote, foreignIds: [], complete: h.readable }),
  findDraftCopies: async () => new Map(),
  resumeDraftUploads: vi.fn(),
  publishDraftDebounced: vi.fn(),
  publishDraft: async () => true,
  publishArticleDraftDebounced: vi.fn(),
  publishArticleDraft: async (d: { id: string }) => (h.sentArticles.push(d.id), true),
  findRemoteDrafts: async () => h.found,
  deleteDraftRemote: () => h.blank,
  isDraftSyncAvailable: () => h.syncs,
  cancelPendingPublish: vi.fn()
}));
vi.mock('$lib/publishQueue', () => ({
  publishQueue: {
    onRecipeGaveUp: (tell: (address: string) => void) => {
      h.gaveUp = tell;
      return () => {};
    },
    publishWithRetry: async (event: { pubkey: string; content: string; tags: string[][] }, mode: string, draft?: { id: string; updatedAt: number }, _replaces?: string[], onSaved?: () => void) => {
      event.pubkey = h.pubkey;
      h.queuedDraft = draft;
      h.posted.push({ content: event.content, tags: event.tags, mode });
      if (h.queueWaits.length) {
        onSaved?.();
        await h.queueWaits.shift();
      }
      return h.sent;
    }
  },
  unsentItems: writable([])
}));
vi.mock('$lib/powMiner', async () => ({
  ...((await vi.importActual('$lib/powMiner')) as object),
  minePow: async (event: { tags: string[][] }) => {
    await h.mined;
    return { event: { ...event, tags: [...event.tags, ['nonce', '1', '16']] } };
  }
}));
vi.mock('$lib/relayListCache', () => ({
  getOutboxRelays: async () => [],
  getOutboxRelaysMany: async () => new Map(),
  relayListCache: { get: async () => null }
}));
vi.mock('$lib/nip65Routing', () => ({
  resolveAuthorRelayHint: async () => null,
  resolveAuthorRelayHints: async () => new Map(),
  buildInboxAwareRelaySet: async () => null
}));
vi.mock('$lib/relayHints', () => ({ observedEventRelays: () => [], replyHintAuthors: () => [], lookupRelayHint: () => '' }));
vi.mock('$lib/mediaUpload', () => ({
  uploadImage: (_ndk: unknown, file: File) =>
    new Promise((done, fail) => h.uploads.push({ name: file.name, done, fail }))
}));
vi.mock('$lib/composerDraftsIO', () => ({
  composerDraftSync: () => ({
    sync: async (opts?: { retry?: boolean }) => {
      h.synced.push(opts ?? {});
      return (await h.onSync()) ?? h.report;
    },
    save: async (id: string) => (h.savedNotes.push(id), { failed: 0, saved: h.saves })
  })
}));
vi.mock('$lib/toast', () => ({
  showToast: (
    variant: string,
    message: string,
    _ms?: number,
    _link?: unknown,
    action?: { label: string; onClick(): void }
  ) => {
    h.toasts.push([variant, message]);
    h.toastAction = action;
  }
}));
vi.mock('$lib/authManager', () => ({
  getAuthManager: () => ({
    ensureNip46SignerReady: () => {
      h.asked++;
      return h.signer;
    }
  })
}));
vi.mock('./cleanComposerMedia', () => ({
  cleanComposerMediaFile: async (file: File) => file,
  wrapComposerWithMediaCleaner: (composer: Record<string, unknown>) => {
    composer.uploadMedia = (file: File) =>
      new Promise((done, fail) => h.uploads.push({ name: file.name, done, fail }));
    return composer;
  }
}));
vi.mock('./host', () => ({
  applyAvatar: vi.fn(),
  dryRunRequested: () => false,
  routeGifSearchThroughApp: () => () => {},
  composerPool: () => ({ querySync: async () => [], publish: (relays: string[]) => relays.map(() => h.relay()), close: vi.fn() }),
  buildSidecarDeps: () => ({
    activePubkey: () => h.pubkey,
    NT: { nip19: { npubEncode: (pk: string) => `npub1${pk.slice(0, 8)}`, decode: vi.fn() } },
    getProfile: () => null,
    cachedProfile: () => null,
    applyAvatar: vi.fn(),
    shortNpub: (npub: string) => npub,
    fetchPreviewProfile: async () => null,
    call: async (msg: { event: object }) => ({ ...msg.event, id: 'c'.repeat(64), sig: await h.sign() })
  })
}));

import { openedUnchecked } from '$lib/recipeBasis';
import { mountMonoComposer, type MountOptions } from './mount';
import { userPublickey } from '$lib/nostr';
import { unsentItems } from '$lib/publishQueue';
import { draftsStore as recipes, initializeDraftStore, saveDraft as saveRecipe, syncDrafts as syncRecipes } from '$lib/draftStore';
import {
  deleteDraft as deleteArticle,
  drafts as articles,
  saveDraft as saveArticle,
  syncDraftsFromRemote as syncArticles
} from '../../components/reads/articleDraftStore';
import { timerSettings } from '$lib/timerSettings';
import { currentDraftId } from '../../components/reads/articleDraftStore';
import { createEmptyDraft } from '$lib/articleEditor';
import { createEmptyRecipeState } from './recipeBridge';
import { nip19 } from 'nostr-tools';
import { NDKEvent } from '@nostr-dev-kit/ndk';
import { SIGNER_WAIT_MS } from '$lib/signerWait';
import { NOTE_DRAFT, RECIPE_DRAFTS, draftKey } from '$lib/draftStorage';
import { restoreForComposer } from '$lib/scheduledList';
import {
  COMPOSER_SEEN_KEY,
  contentSum,
  createDraftSync,
  loadDrafts as loadNotes,
  restoredSince,
  storeDrafts as storeNotes,
  useDraftScope,
  wordsSum,
  type ComposerDraft
} from '$lib/composerDrafts';
import { deleteReplyDraft, getReplyDraft, saveReplyDraft } from '$lib/replyDraftStore';
import { revealPost } from '$lib/contentWarning';
import { forgetSent, sendingPosts } from '$lib/stores/sendingPosts';

(window as unknown as Record<string, unknown>).SidecarI18n = {
  t: (k: string) => k, tn: (k: string) => k, fill: (s: string) => [s]
};

const settle = () => new Promise((r) => setTimeout(r, 0));
const recipe = (title: string) => ({
  title, images: [] as string[], imageAlts: {}, tags: [], summary: '', chefsnotes: '', preptime: '',
  cooktime: '', servings: '', ingredients: ['flour'], directions: ['bake'], additionalMarkdown: ''
});

let container: HTMLDivElement;
const mounted: Array<{ destroy(): void }> = [];
async function mount(opts: MountOptions) {
  const handle = await mountMonoComposer(container, { live: false, ...opts });
  mounted.push(handle);
  return handle;
}
afterEach(() => mounted.splice(0).forEach((handle) => handle.destroy()));
const body = () => container.querySelector<HTMLTextAreaElement>('textarea[placeholder*="Write your article"]')!;
/** Give files to the picker whose accept and place match. */
function choose(input: HTMLInputElement, ...files: File[]) {
  Object.defineProperty(input, 'files', { configurable: true, value: files });
  input.dispatchEvent(new Event('change', { bubbles: true }));
}
const picture = (name = 'a.jpg') => new File(['x'], name, { type: 'image/jpeg' });
const articlePicker = () => container.querySelector<HTMLInputElement>('.mono-toolbar ~ input[type=file]')!;
const recipePicker = () => container.querySelector<HTMLInputElement>('.mono-cover-wrap input[type=file]')!;

function twoArticles() {
  const a = { ...createEmptyDraft(), id: 'draft_a', title: 'A', content: 'Text of A', updatedAt: 2 };
  const b = { ...createEmptyDraft(), id: 'draft_b', title: 'B', content: 'Text of B', updatedAt: 1 };
  saveArticle(b, false);
  saveArticle(a, false);
  currentDraftId.set('draft_a');
}
const article = (id: string) => get(articles).find((d) => d.id === id)!;

const full = {
  ...createEmptyRecipeState(), title: 'Bread', images: ['https://cdn.example/b.jpg'],
  tags: [{ title: 'Bread' }], summary: 'Good', preptime: '1', cooktime: '1', servings: '2',
  ingredients: ['flour'], directions: ['bake']
};
/** Review a recipe or a Read, then publish it: once Publish can't be the other half of a double-click. */
async function reviewAndPublish() {
  const post = container.querySelector<HTMLButtonElement>('[data-mono="post"]')!;
  post.click();
  for (let i = 0; i < 5; i++) await Promise.resolve();
  const { now } = Date;
  const later = vi.spyOn(Date, 'now').mockImplementation(() => now() + 1000);
  post.click();
  later.mockRestore();
}
async function publishRecipe() {
  const title = container.querySelector<HTMLInputElement>('.mono-lf-title')!;
  title.value = 'Better bread';
  title.dispatchEvent(new Event('input', { bubbles: true }));
  await reviewAndPublish();
}

describe('an upload and its draft', () => {
  beforeEach(() => {
    localStorage.clear();
    h.uploads.length = 0;
    h.toasts.length = 0;
    userPublickey.set('');
    userPublickey.set(h.pubkey);
    container = document.createElement('div');
    document.body.replaceChildren(container);
  });
  afterEach(() => currentDraftId.set(null));

  it('puts an article picture in its article after another was opened', async () => {
    twoArticles();
    const handle = await mount({ tab: 'reads' });
    expect(body().value).toBe('Text of A');
    choose(articlePicker(), picture());
    currentDraftId.set('draft_b');
    expect(body().value).toBe('Text of B');
    h.uploads[0].done('https://cdn.example/a.jpg');
    await settle();
    expect(body().value).toBe('Text of B');
    expect(article('draft_a').content).toContain('![](https://cdn.example/a.jpg)');
    handle.destroy();
    expect(article('draft_b').content).toBe('Text of B');
  });

  it('keeps what was just typed when another article is opened', async () => {
    twoArticles();
    await mount({ tab: 'reads' });
    body().value = 'Text of A, and more';
    body().dispatchEvent(new Event('input', { bubbles: true }));
    currentDraftId.set('draft_b');
    expect(article('draft_a').content).toBe('Text of A, and more');
  });

  it('puts it there after the composer closed, and in one opened since', async () => {
    twoArticles();
    const first = await mount({ tab: 'reads' });
    choose(articlePicker(), picture('one.jpg'), picture('one.jpg'));
    first.destroy();
    h.uploads[0].done('https://cdn.example/1.jpg');
    await settle();
    expect(article('draft_a').content).toContain('https://cdn.example/1.jpg');
    const second = await mount({ tab: 'reads' });
    h.uploads[1].done('https://cdn.example/2.jpg');
    await settle();
    expect(body().value).toContain('https://cdn.example/1.jpg');
    expect(body().value).toContain('https://cdn.example/2.jpg');
    expect(body().value).not.toContain('Uploading');
    second.destroy();
  });

  it('takes the placeholder out when it fails', async () => {
    twoArticles();
    const handle = await mount({ tab: 'reads' });
    choose(articlePicker(), picture());
    expect(body().value).toContain('Uploading');
    h.uploads[0].fail(new Error('server said no'));
    await settle();
    expect(body().value.trim()).toBe('Text of A');
    expect(h.toasts).toContainEqual(['error', 'server said no']);
    handle.destroy();
  });

  it('puts a recipe photo in its recipe after another was opened', async () => {
    const a = saveRecipe(recipe('A'), undefined, false).draftId!;
    const b = saveRecipe(recipe('B'), undefined, false).draftId!;
    const handle = await mount({ tab: 'recipes', initialRecipeDraftId: a });
    choose(recipePicker(), picture());
    handle.openRecipeDraft(b);
    h.uploads[0].done('https://cdn.example/a.jpg');
    await settle();
    handle.destroy();
    const images = (id: string) => get(recipes).find((d) => d.id === id)!.images;
    expect(images(a)).toEqual(['https://cdn.example/a.jpg']);
    expect(images(b)).toEqual([]);
  });

  it('is drawn like the cover picker of a Read', async () => {
    await mount({ tab: 'recipes' });
    const css = [...document.querySelectorAll('style')].map((el) => el.textContent).join('');
    const picker = recipePicker().parentElement!;
    for (const el of picker.querySelectorAll('button, button > span, .mono-lf-url-row')) {
      const classes = [...el.classList];
      expect(classes.some((c) => css.includes(`.${c} {`)), el.outerHTML).toBe(true);
    }
  });

  it('does not bring back a recipe deleted meanwhile', async () => {
    const a = saveRecipe(recipe('A'), undefined, false).draftId!;
    const { deleteDraft } = await import('$lib/draftStore');
    const handle = await mount({ tab: 'recipes', initialRecipeDraftId: a });
    choose(recipePicker(), picture());
    handle.destroy();
    deleteDraft(a);
    h.uploads[0].done('https://cdn.example/a.jpg');
    await settle();
    expect(get(recipes)).toEqual([]);
    expect(h.toasts.some(([v, m]: [string, string]) => v === 'error' && /is gone/.test(m))).toBe(true);
  });

  it('keeps a video for a note that was closed before it finished', async () => {
    const handle = await mount({ tab: 'notes', initialText: 'Look at this' });
    const picker = container.querySelector<HTMLInputElement>('input[type=file]')!;
    choose(picker, new File(['x'], 'clip.mp4', { type: 'video/mp4' }));
    await vi.waitFor(() => expect(h.uploads).toHaveLength(1));
    handle.destroy();
    h.uploads[0].done('https://cdn.example/clip.mp4');
    await vi.waitFor(() => {
      const [note] = Object.values(loadNotes(h.pubkey));
      expect(note.text).toBe('Look at this');
      expect(note.media.map((m) => m.url)).toEqual(['https://cdn.example/clip.mp4']);
    }, 8000);
  }, 10000);
});

describe('an upload and a draft that was not saved yet', () => {
  beforeEach(() => {
    localStorage.clear();
    h.uploads.length = 0;
    h.toasts.length = 0;
    userPublickey.set('');
    userPublickey.set(h.pubkey);
    container = document.createElement('div');
    document.body.replaceChildren(container);
  });
  const errors = () => h.toasts.filter(([v]: [string, string]) => v === 'error');

  it('starts the article with its cover', async () => {
    const handle = await mount({ tab: 'reads' });
    choose(container.querySelector<HTMLInputElement>('.mono-lf-cover-wrap input[type=file]')!, picture());
    handle.destroy();
    h.uploads[0].done('https://cdn.example/cover.jpg');
    await settle();
    expect(get(articles).map((d) => d.coverImage)).toEqual(['https://cdn.example/cover.jpg']);
    expect(errors()).toEqual([]);
  });

  it('keeps a video out of the last draft when an unsent post is being edited', async () => {
    const first = await mount({ tab: 'notes', initialText: 'An older draft' });
    first.destroy();
    localStorage.setItem(draftKey(NOTE_DRAFT, h.pubkey), JSON.stringify({ content: 'The unsent post', media: [] }));
    const restore = {
      poll: null, relayMode: 'all' as const, sensitive: false, publishAt: 0, openPicker: false, rescheduling: null
    };
    const handle = await mount({ tab: 'notes', initialRestore: restore });
    choose(
      container.querySelector<HTMLInputElement>('input[type=file]')!,
      new File(['x'], 'clip.mp4', { type: 'video/mp4' })
    );
    await vi.waitFor(() => expect(h.uploads).toHaveLength(1));
    handle.destroy();
    h.uploads[0].done('https://cdn.example/clip.mp4');
    await vi.waitFor(() => expect(Object.values(loadNotes(h.pubkey))).toHaveLength(2), 8000);
    const older = Object.values(loadNotes(h.pubkey)).find((d) => d.text === 'An older draft')!;
    expect(older.media).toEqual([]);
  }, 10000);

  it('follows its option when one before it is removed, after leaving and coming back', async () => {
    const handle = await mount({ tab: 'polls' });
    const labels = () => [...container.querySelectorAll<HTMLInputElement>('.poll-option-input')];
    container.querySelector<HTMLButtonElement>('.poll-add-option, .poll-option-add')?.click();
    await settle();
    expect(labels()).toHaveLength(3);
    ['one', 'two', 'three'].forEach((text, i) => {
      labels()[i].value = text;
      labels()[i].dispatchEvent(new Event('input', { bubbles: true }));
    });
    const created = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
      if (this.type === 'file') choose(this, picture());
    });
    container.querySelectorAll<HTMLButtonElement>('.mono-poll-opt-img-btn')[2].click();
    created.mockRestore();
    expect(h.uploads).toHaveLength(1);
    handle.setTab('notes');
    handle.setTab('polls');
    container.querySelector<HTMLButtonElement>('.poll-option-x')!.click();
    await settle();
    h.uploads[0].done('https://cdn.example/three.jpg');
    await settle();
    handle.destroy();
    const [poll] = Object.values(loadNotes(h.pubkey));
    expect(poll.poll!.options).toEqual(['two', 'three']);
    expect(poll.poll!.optionImages![1]).toBe('https://cdn.example/three.jpg');
  });
});

describe('the composer', () => {
  beforeEach(() => {
    localStorage.clear();
    h.toasts.length = 0;
    userPublickey.set('');
    userPublickey.set(h.pubkey);
    container = document.createElement('div');
    document.body.replaceChildren(container);
  });

  it('holds still while an article goes out, and says so if you leave first', async () => {
    const id = 'draft_long';
    saveArticle({ ...createEmptyDraft(), id, title: 'Long', content: 'word '.repeat(60) }, false);
    currentDraftId.set(id);
    let answer = () => {};
    h.signer = new Promise<void>((done) => (answer = done));
    h.asked = 0;
    const posting: boolean[] = [];
    const tabs: string[] = [];
    const handle = await mount({
      tab: 'reads',
      live: true,
      onPostingChange: (on) => posting.push(on),
      onTabChange: (tab) => tabs.push(tab)
    });
    await reviewAndPublish();
    container.querySelector<HTMLButtonElement>('[data-mono="post"]')!.click();
    await vi.waitFor(() => expect(h.asked).toBe(1));
    expect(posting).toEqual([true]);
    tabs.length = 0;
    handle.setTab('notes');
    await settle();
    expect(container.querySelector('.mono-read-preview')).not.toBeNull();
    expect(tabs).toEqual(['reads']);
    handle.destroy();
    answer();
    await vi.waitFor(() =>
      expect(h.toasts.some(([v, m]: [string, string]) => v === 'error' && /^Not published: you left/.test(m))).toBe(true)
    );
    expect(posting).toEqual([true, false]);
    expect(article(id).title).toBe('Long');
  });

  it('saves one draft of the list to relays, and goes back to writing from the top', async () => {
    h.syncs = true;
    h.savedNotes.length = 0;
    const [mine, other] = [saveRecipe(recipe('Mine'), undefined, false).draftId!, saveRecipe(recipe('Other'), undefined, false).draftId!];
    h.remote = [{ id: other, draftType: 'recipe', createdAt: Date.now(), draft: { ...recipe('Other'), id: other, createdAt: 1, updatedAt: Date.now() } }];
    const handle = await mount({ tab: 'notes', initialText: 'A thought' });
    await syncRecipes();
    // Edited since, and not sent yet: relays still have the last copy.
    saveRecipe(recipe('Other, edited'), other, false);
    handle.showDrafts();
    const heading = (text: string) => {
      const row = [...container.querySelectorAll('.mono-draft')].find((el) => el.textContent?.includes(text))!;
      let at = row.previousElementSibling;
      while (at && !at.classList.contains('mono-drafts-heading')) at = at.previousElementSibling;
      return at?.textContent;
    };
    const button = (text: string) =>
      [...container.querySelectorAll('.mono-draft')]
        .find((el) => el.textContent?.includes(text))!
        .querySelector<HTMLButtonElement>('.mono-draft-save');
    expect(heading('Other, edited')).toBe('On your relays');
    button('Other, edited')!.focus();
    button('Other, edited')!.click();
    expect(button('Other, edited')!.textContent).toBe('Saving…');
    await vi.waitFor(() => expect(button('Other, edited')).toBeNull());
    expect(document.activeElement?.textContent).toContain('Other, edited');
    expect(mine).not.toBe(other);

    button('A thought')!.click();
    await vi.waitFor(() => expect(h.toasts.filter(([, m]: [string, string]) => m === 'Saved to your relays.')).toHaveLength(2));
    expect(h.savedNotes).toHaveLength(1);
    h.saves = false;
    button('A thought')!.click();
    await vi.waitFor(() => expect(h.toasts.at(-1)![0]).toBe('error'));

    const back = container.querySelectorAll<HTMLButtonElement>('.mono-drafts-back');
    expect(back).toHaveLength(1);
    expect(back[0].querySelector('svg')).not.toBeNull();
    // One header: the list's own, in the composer's top row, gone with the list.
    const head = container.querySelector('.compose-head > .mono-drafts-head')!;
    expect([...head.children].map((e) => e.textContent || e.getAttribute('aria-label'))).toEqual([
      'Back to writing',
      'Saved drafts',
      'Sync now'
    ]);
    expect(container.querySelector('.mono-drafts-new')!.textContent).toBe('New note');
    back[0].click();
    expect(container.querySelector('.compose-drafts-pane')).toBeNull();
    expect(container.querySelector('.mono-drafts-head')).toBeNull();
    expect(container.querySelector<HTMLElement>('.compose-editor')!.textContent).toContain('A thought');
    handle.destroy();
    h.saves = true;
    h.syncs = false;
    h.remote = [];
  });

  it('does not write in an article while its deletion waits on the signer', async () => {
    let answer = () => {};
    h.blank = new Promise((done) => (answer = () => done(1)));
    h.syncs = true;
    const id = 'draft_gone';
    saveArticle({ ...createEmptyDraft(), id, title: 'Gone', content: 'Old words' }, true);
    currentDraftId.set(id);
    const handle = await mount({ tab: 'reads' });
    expect(body().value).toBe('Old words');
    handle.showDrafts();
    const trash = container.querySelector<HTMLButtonElement>('.mono-draft-del')!;
    trash.click();
    trash.click();
    container.querySelector<HTMLButtonElement>('.mono-drafts-back')?.click();
    expect(body().value).toBe('');
    body().value = 'New words';
    body().dispatchEvent(new Event('input', { bubbles: true }));
    answer();
    await settle();
    expect(body().value).toBe('New words');
    handle.destroy();
    h.syncs = false;
    expect(get(articles).map((d) => [d.id === id, d.content])).toEqual([[false, 'New words']]);
  });

  const post = () => container.querySelector<HTMLButtonElement>('[data-mono="post"]')!;
  const back = () => container.querySelector<HTMLButtonElement>('[data-mono="review-back"]')!;
  const titleField = () => container.querySelector<HTMLInputElement>('.mono-lf-title');

  /** What a reload finds: storage as it is now, with nothing on the page saving on its way out. */
  const storedRecipes = () =>
    JSON.parse(localStorage.getItem(draftKey(RECIPE_DRAFTS, h.pubkey)) ?? '[]') as Array<{
      id: string; title: string; address?: string; publishedAt?: number; images: string[];
    }>;
  const ownRecipe = () => ({
    ...full, isFork: true, publishedAt: 1700000000, address: `30023:${h.pubkey}:bread-1`
  });

  it('keeps changes to a published recipe while a signing app is asked', async () => {
    h.signer = Promise.resolve();
    let answer!: (sig: string) => void;
    h.sign = () => new Promise((done) => (answer = done));
    try {
      let draft: string | null = null;
      await mount({
        tab: 'recipes', lockedTab: 'recipes', live: true,
        initialRecipeState: ownRecipe(), onRecipeDraftChange: (id) => (draft = id)
      });
      await publishRecipe();
      await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
      // The browser unloads the page here. It's opened again as the same recipe, not a new one.
      const [stored] = storedRecipes();
      expect(stored).toMatchObject({
        id: draft, title: 'Better bread', address: `30023:${h.pubkey}:bread-1`, publishedAt: 1700000000
      });
      h.posted.length = 0;
      h.sent = { success: true };
      answer('f'.repeat(128));
      await vi.waitFor(() => expect(h.posted).toHaveLength(1));
      expect(h.posted[0].tags).toContainEqual(['d', 'bread-1']);
      await vi.waitFor(() => expect(storedRecipes()).toEqual([]));
    } finally {
      h.sign = async () => 'f'.repeat(128);
    }
  });

  it("keeps changes to someone else's recipe at an address of your own", async () => {
    h.signer = Promise.resolve();
    h.sent = { success: true };
    h.posted.length = 0;
    const theirs = `30023:${'b'.repeat(64)}:bread-1`;
    await mount({
      tab: 'recipes', lockedTab: 'recipes', live: true, initialRecipeState: { ...ownRecipe(), address: theirs }
    });
    const title = container.querySelector<HTMLInputElement>('.mono-lf-title')!;
    title.value = 'My bread';
    title.dispatchEvent(new Event('input', { bubbles: true }));
    title.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true }));
    const { address } = storedRecipes()[0];
    expect(address).toMatch(new RegExp(`^30023:${h.pubkey}:`));
    await reviewAndPublish();
    await vi.waitFor(() => expect(h.posted).toHaveLength(1));
    expect(h.posted[0].tags).toContainEqual(['d', address!.split(':')[2]]);
  });

  it('keeps the draft of a change to a published recipe that is queued, and hears if it fails', async () => {
    h.signer = Promise.resolve();
    h.sent = { success: false, queued: true };
    let naddr = '';
    await mount({
      tab: 'recipes', lockedTab: 'recipes', live: true,
      initialRecipeState: ownRecipe(),
      onRecipePublished: (done) => (naddr = done.naddr)
    });
    await publishRecipe();
    await vi.waitFor(() => expect(naddr).not.toBe(''));
    expect(h.queuedDraft?.id).toBe(storedRecipes()[0].id);
    h.gaveUp(`30023:${h.pubkey}:bread-1`);
    expect(container.textContent).toContain("It's saved in your drafts");
    h.sent = { success: true };
  });

  it('keeps which version a change is based on, and whether a newer one was looked for', async () => {
    const basis = { version: { id: 'v1', at: 1700000000 } };
    const handle = await mount({
      tab: 'recipes', lockedTab: 'recipes', initialRecipeState: { ...ownRecipe(), basis, unchecked: true }
    });
    const change = () => {
      const title = container.querySelector<HTMLInputElement>('.mono-lf-title')!;
      title.value = 'Better bread';
      title.dispatchEvent(new Event('input', { bubbles: true }));
      title.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true }));
    };
    change();
    const [stored] = storedRecipes();
    expect(stored).toMatchObject({ basis });
    expect(openedUnchecked.has(stored.id)).toBe(true);
    // Another recipe started in the same editor has nothing to look for.
    handle.showDrafts();
    container.querySelector<HTMLButtonElement>('.mono-drafts-new')!.click();
    change();
    const other = storedRecipes().find((d) => d.id !== stored.id)!;
    expect(openedUnchecked.has(other.id)).toBe(false);
  });

  it("says so when the browser can't store a recipe, and leaves the address until it can", async () => {
    const told: (string | null)[] = [];
    await mount({
      tab: 'recipes', lockedTab: 'recipes', initialRecipeState: ownRecipe(), onRecipeDraftChange: (id) => told.push(id)
    });
    told.length = 0;
    const type = (value: string) => {
      const title = container.querySelector<HTMLInputElement>('.mono-lf-title')!;
      title.value = value;
      title.dispatchEvent(new Event('input', { bubbles: true }));
      title.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, bubbles: true }));
    };
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    try {
      type('Better bread');
      expect(container.textContent).toContain('Could not save');
      expect(h.toasts.map(String).join()).not.toContain('Draft saved');
      expect(told).toEqual([]);
    } finally {
      full.mockRestore();
    }
    type('Best bread');
    expect(container.textContent).not.toContain('Could not save');
    expect(told).toEqual([storedRecipes()[0].id]);
  });

  it('makes no draft of a published recipe that was only looked at', async () => {
    const handle = await mount({ tab: 'recipes', lockedTab: 'recipes', initialRecipeState: ownRecipe() });
    container.querySelector<HTMLButtonElement>('[data-mono="subtab-preview"]')!.click();
    handle.showDrafts();
    container.querySelector<HTMLButtonElement>('.mono-drafts-new')!.click();
    handle.destroy();
    expect(storedRecipes()).toEqual([]);
  });

  it('keeps a picture that arrives after a published recipe was left', async () => {
    const handle = await mount({ tab: 'recipes', lockedTab: 'recipes', initialRecipeState: ownRecipe() });
    choose(recipePicker(), picture('late.jpg'));
    handle.destroy();
    h.uploads.find((u: { name: string }) => u.name === 'late.jpg')!.done('https://cdn.example/new.jpg');
    await vi.waitFor(() =>
      expect(storedRecipes()[0]?.images).toEqual(['https://cdn.example/b.jpg', 'https://cdn.example/new.jpg'])
    );
  });

  it('leaves a queued recipe as it was sent, so the queue can delete its draft', async () => {
    const change = async (leave: (handle: Awaited<ReturnType<typeof mount>>, id: string) => unknown) => {
      h.signer = Promise.resolve();
      h.sent = { success: false, queued: true };
      let queued = false;
      const id = saveRecipe({ ...recipe('Bread'), ...full }, undefined, false).draftId!;
      const handle = await mount({
        tab: 'recipes', live: true, initialRecipeDraftId: id, onRecipePublished: () => (queued = true)
      });
      await publishRecipe();
      await vi.waitFor(() => expect(queued).toBe(true));
      await new Promise((r) => setTimeout(r, 5));
      await leave(handle, id);
      const changed = get(recipes).find((d) => d.id === id)!.updatedAt !== h.queuedDraft!.updatedAt;
      handle.destroy();
      return { changed };
    };
    const startNew = (handle: Awaited<ReturnType<typeof mount>>) => {
      handle.showDrafts();
      container.querySelector<HTMLButtonElement>('.mono-drafts-new')!.click();
    };
    expect(await change(startNew)).toEqual({ changed: false });
    expect(await change((handle) => handle.saveRecipeDraftNow())).toEqual({ changed: false });
    // The autosave of the last edit, landing after Publish.
    expect(await change(() => new Promise((r) => setTimeout(r, 900)))).toEqual({ changed: false });
    // Opened again before it was sent.
    expect(
      await change((handle, id) => {
        handle.openRecipeDraft(null);
        handle.openRecipeDraft(id);
        startNew(handle);
      })
    ).toEqual({ changed: false });
    // An edit made since is kept.
    expect(
      await change((handle) => {
        back().click();
        const title = container.querySelector<HTMLInputElement>('.mono-lf-title[aria-label="Recipe name"]')!;
        title.value = 'Best bread';
        title.dispatchEvent(new Event('input', { bubbles: true }));
        startNew(handle);
      })
    ).toEqual({ changed: true });
    h.sent = { success: true };
  });

  it('says how many posts are not sent, and leads to them', async () => {
    const items = unsentItems as unknown as { set(items: object[]): void };
    let closed = 0;
    await mount({ tab: 'notes', onClose: () => closed++ });
    const link = container.querySelector<HTMLAnchorElement>('[data-mono="unsent"]')!;
    expect(link.hidden).toBe(true);
    items.set([{}, {}]);
    expect(link.hidden).toBe(false);
    expect(link.textContent).toBe('2 not sent');
    expect(link.getAttribute('href')).toBe('/my-kitchen/scheduled');
    link.click();
    expect(closed).toBe(1);
    items.set([]);
    expect(link.hidden).toBe(true);
  });

  it('lets go of the draft of a recipe it published', async () => {
    h.signer = Promise.resolve();
    h.sent = { success: true };
    const drafts: Array<string | null> = [];
    const id = saveRecipe({ ...recipe('Bread'), ...full }, undefined, false).draftId!;
    await mount({
      tab: 'recipes', live: true, initialRecipeDraftId: id, onRecipeDraftChange: (d) => drafts.push(d)
    });
    await publishRecipe();
    await vi.waitFor(() => expect(container.textContent).toContain('Recipe published!'));
    expect(drafts.at(-1)).toBeNull();
    expect(get(recipes)).toEqual([]);
  });

  for (const tab of ['recipes', 'reads'] as const) it(`shows ${tab} as they will read before they are published`, async () => {
    h.signer = Promise.resolve();
    h.asked = 0;
    if (tab === 'reads') {
      saveArticle({ ...createEmptyDraft(), id: 'draft_r', title: 'Bread', content: 'word '.repeat(60) }, false);
      currentDraftId.set('draft_r');
    }
    const id = tab === 'recipes' ? saveRecipe({ ...recipe('Bread'), ...full }, undefined, false).draftId : undefined;
    const handle = await mount({ tab, live: true, initialRecipeDraftId: id });
    expect(post().textContent).toContain('Review');
    expect(back().hidden).toBe(true);

    post().click();
    expect(container.textContent).toContain(tab === 'recipes' ? 'Review your recipe' : 'Review your article');
    expect(container.querySelector('.mono-read-preview-title')!.textContent).toBe('Bread');
    expect(titleField()).toBeNull();
    expect(post().textContent).toContain('Publish');
    // The second half of a double-click.
    post().click();
    await settle();
    expect(h.asked).toBe(0);

    back().click();
    expect(titleField()!.value).toBe('Bread');
    expect(back().hidden).toBe(true);
    expect(post().textContent).toContain('Review');
    // Back to the start: the next press is a review again.
    await new Promise((r) => setTimeout(r, 650));
    post().click();
    await settle();
    expect(h.asked).toBe(0);
    handle.destroy();
  });

  it('reviews again after something else was opened', async () => {
    h.signer = Promise.resolve();
    h.asked = 0;
    const id = saveRecipe({ ...recipe('Bread'), ...full }, undefined, false).draftId!;
    const other = saveRecipe({ ...recipe('Soup'), ...full, title: 'Soup' }, undefined, false).draftId!;
    const handle = await mount({ tab: 'recipes', live: true, initialRecipeDraftId: id });
    post().click();
    handle.openRecipeDraft(other);
    expect(titleField()!.value).toBe('Soup');
    expect(container.querySelector('.mono-reviewing')).toBeNull();
    await new Promise((r) => setTimeout(r, 650));
    post().click();
    await settle();
    expect(h.asked).toBe(0);
    expect(container.querySelector('.mono-read-preview-title')!.textContent).toBe('Soup');
    handle.destroy();
  });

  it('says so when a recipe draft in the address is gone', async () => {
    const handle = await mount({ tab: 'recipes', initialRecipeDraftId: 'draft_gone' });
    expect(h.toasts).toContainEqual(['error', 'Draft not found. It may have been deleted.']);
    handle.destroy();
  });

  it("shows a note's attachments on the Notes tab only, and keeps them", async () => {
    const id = 'zapcooking-1-abc';
    const media = [{ url: 'https://cdn.example/a.jpg', mime: 'image/jpeg' }];
    storeNotes(
      { [id]: { id, kind: 'note', text: 'With a picture', media, poll: null, createdAt: 1, updatedAt: 1 } },
      {},
      h.pubkey
    );
    await mount({ tab: 'notes' });
    const strip = container.querySelector<HTMLElement>('.compose-thumbs')!;
    const shown = () => strip.childElementCount > 0 && strip.style.display !== 'none';
    const go = (tab: string) =>
      container.querySelector<HTMLButtonElement>(`.compose-mode[data-tab="${tab}"]`)!.click();
    expect(shown()).toBe(true);
    for (const tab of ['recipes', 'reads', 'polls']) {
      go(tab);
      expect(shown(), tab).toBe(false);
      go('notes');
      expect(shown(), `back from ${tab}`).toBe(true);
    }
    expect(loadNotes(h.pubkey)[id].media).toHaveLength(1);
  });

  it('keeps its icons when another one closes', async () => {
    const first = await mount({ tab: 'notes' });
    const icons = container.querySelectorAll('.mono-ico svg').length;
    expect(icons).toBeGreaterThan(0);
    const other = document.createElement('div');
    document.body.append(other);
    const second = await mountMonoComposer(other, { tab: 'notes', live: false });
    second.destroy();
    expect(container.querySelectorAll('.mono-ico svg')).toHaveLength(icons);
    first.destroy();
  });

  it('keeps one relay chosen', async () => {
    const handle = await mount({ tab: 'notes' });
    container.querySelector<HTMLElement>('[aria-haspopup="dialog"]')!.click();
    const boxes = [...container.querySelectorAll<HTMLInputElement>('.mono-relay-list input')];
    expect(boxes).toHaveLength(2);
    boxes.forEach((box) => box.click());
    expect(boxes.map((box) => box.checked)).toEqual([false, true]);
    handle.destroy();
  });
});

describe('the saved drafts list', () => {
  beforeEach(() => {
    localStorage.clear();
    h.found = [];
    userPublickey.set('');
    userPublickey.set(h.pubkey);
    container = document.createElement('div');
    document.body.replaceChildren(container);
  });
  afterEach(() => {
    h.syncs = false;
    h.found = [];
    currentDraftId.set(null);
  });

  const toggle = () => container.querySelector<HTMLButtonElement>('.mono-drafts')!.click();
  const chips = () =>
    [...container.querySelectorAll<HTMLElement>('.mono-drafts-filter')].map((b) => b.textContent);
  const chip = (kind: string) =>
    container.querySelector<HTMLButtonElement>(`.mono-drafts-filter[data-filter="${kind}"]`)!;
  const rows = () =>
    [...container.querySelectorAll('.mono-draft-snip')].map((row) => row.textContent);
  const cloudOf = (title: string) =>
    [...container.querySelectorAll('.mono-draft')]
      .find((row) => row.textContent!.includes(title))!
      .querySelector<HTMLElement>('.mono-draft-cloud')!.title;

  it('narrows to one kind, keeps the keyboard there, and opens on all of them again', async () => {
    twoArticles();
    saveRecipe(recipe('Soup'));
    await mount({ tab: 'notes' });
    toggle();
    expect(chips()).toEqual(['All 3', 'Notes 0', 'Recipes 1', 'Reads 2']);
    expect(rows()).toHaveLength(3);
    chip('reads').focus();
    chip('reads').click();
    expect(rows().sort()).toEqual(['A', 'B']);
    expect(chip('reads').getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(chip('reads'));
    toggle();
    toggle();
    expect(rows()).toHaveLength(3);
  });

  it('says so when there are none of a kind, and stays on it', async () => {
    twoArticles();
    const { draftId } = saveRecipe(recipe('Soup'));
    await mount({ tab: 'notes' });
    toggle();
    chip('recipes').click();
    expect(rows()).toEqual(['Soup']);
    expect(draftId).toBeTruthy();
    const trash = () => container.querySelector<HTMLButtonElement>('.mono-draft-del')!;
    trash().click();
    trash().click();
    expect(chips()).toEqual(['All 2', 'Notes 0', 'Recipes 0', 'Reads 2']);
    expect(rows()).toEqual([]);
    expect(container.querySelector('.mono-drafts-empty')!.textContent).toBe('No recipe drafts.');
    chip('all').click();
    expect(rows().sort()).toEqual(['A', 'B']);
  });

  it('keeps notes saved as recipes on their own screen, to turn back or delete', async () => {
    const old = { ...recipe(''), ingredients: [], directions: [], createdAt: 1, updatedAt: 1 };
    localStorage.setItem(
      draftKey(RECIPE_DRAFTS, h.pubkey),
      JSON.stringify(['One', 'Two', 'Three'].map((summary) => ({ ...old, id: `sidecar-${summary}`, summary })))
    );
    userPublickey.set('');
    userPublickey.set(h.pubkey);
    h.syncs = true;
    initializeDraftStore();
    await mount({ tab: 'notes' });
    toggle();
    const button = (name: string) =>
      [...container.querySelectorAll('button')].find((b) => b.textContent!.startsWith(name))!;
    const pick = (text: string) =>
      [...container.querySelectorAll<HTMLElement>('.mono-converted-row')]
        .find((r) => r.textContent!.includes(text))!
        .querySelector('input')!
        .click();
    expect(container.textContent).toContain('3 notes were saved as recipes by mistake.');
    expect(rows()).toEqual([]);
    button('Review').click();
    expect(rows()).toHaveLength(3);
    expect(button('Turn into notes').disabled).toBe(true);

    pick('One');
    button('Turn into notes (1)').click();
    await settle();
    expect(Object.values(loadNotes(h.pubkey)).map((d) => d.text)).toEqual(['One']);

    pick('Two');
    button('Delete (1)').click();
    await settle();
    expect(rows()).toHaveLength(2); // asked first
    button('Tap again to delete 1').click();
    await settle();
    expect(rows()).toEqual(['Three']);

    container.querySelector<HTMLButtonElement>('[aria-label="Back to saved drafts"]')!.click();
    expect(container.textContent).toContain('1 note was saved as a recipe by mistake.');
    expect(rows()).toEqual(['One']);
  });

  it('asks relays which Reads they have, and says so', async () => {
    const now = Date.now();
    for (const [id, title] of [['there', 'There'], ['gone', 'Gone']]) {
      saveArticle({ ...createEmptyDraft(), id, title, content: title }, false);
    }
    h.syncs = true;
    await mount({ tab: 'notes' });
    toggle();
    expect(cloudOf('Gone')).toBe('In this browser; not found on your relays yet');
    toggle();
    h.found = [{ id: 'there', draftType: 'article', createdAt: now + 1000, expiresAt: null }];
    toggle();
    await settle();
    expect(cloudOf('There')).toBe('On your relays');
    expect(cloudOf('Gone')).toBe('In this browser only');
  });
});

describe('drafts the signer did not open', () => {
  beforeEach(() => {
    localStorage.clear();
    h.synced.length = 0;
    h.report = { failed: 0, unopened: 2 };
    userPublickey.set('');
    userPublickey.set(h.pubkey);
    container = document.createElement('div');
    document.body.replaceChildren(container);
  });
  afterEach(() => void (h.report = { failed: 0 }));

  it('are counted in the list, and asked for again by Sync now', async () => {
    twoArticles();
    await mount({ tab: 'notes' });
    await settle();
    container.querySelector<HTMLButtonElement>('.mono-drafts')!.click();
    const status = () => container.querySelector('.mono-drafts-status')!.textContent;
    expect(status()).toContain("2 drafts on your relays couldn't be opened");
    h.report = { failed: 0 };
    [...container.querySelectorAll('button')].find((b) => b.textContent === 'Sync now')!.click();
    await settle();
    expect(h.synced.at(-1)).toEqual({ retry: true });
    expect(status()).toBe('Up to date with your relays.');
    currentDraftId.set(null);
  });
});

describe('closing the composer', () => {
  beforeEach(() => {
    localStorage.clear();
    h.toastAction = undefined;
    userPublickey.set('');
    userPublickey.set(h.pubkey);
    container = document.createElement('div');
    document.body.replaceChildren(container);
  });
  afterEach(() => currentDraftId.set(null));

  it('offers the draft it saved again, to the same account', async () => {
    twoArticles();
    const reopened: unknown[] = [];
    const handle = await mount({ tab: 'reads', onReopen: (saved) => reopened.push(saved) });
    body().value = 'Text of A, and more';
    body().dispatchEvent(new Event('input', { bubbles: true }));
    handle.destroy();
    expect(article('draft_a').content).toBe('Text of A, and more');
    expect(h.toastAction?.label).toBe('Reopen');
    h.toastAction!.onClick();
    expect(reopened).toEqual([{ tab: 'reads', id: 'draft_a' }]);
    const me = h.pubkey;
    h.pubkey = 'b'.repeat(64);
    h.toastAction!.onClick();
    h.pubkey = me;
    expect(reopened).toHaveLength(1);
  });
});

describe('a quote or shared text and the draft in progress', () => {
  const picture = 'https://cdn.example/soup.jpg';
  const quote = { nevent: 'nevent1quoted', event: { id: 'q', kind: 1, content: 'Quoted', tags: [] } } as never;
  const ref = 'nostr:nevent1quoted';
  const text = () => container.querySelector<HTMLElement>('.compose-editor')!;
  const notes = () => Object.values(loadNotes(h.pubkey));
  const save = (over: Record<string, unknown> = {}) => {
    const note = { id: 'soup', kind: 'note', text: 'Soup is good food.', media: [{ url: picture }], poll: null, updatedAt: 5 };
    storeNotes({ ...loadNotes(h.pubkey), [String(over.id ?? 'soup')]: { ...note, ...over } } as never, {}, h.pubkey);
  };
  const type = (value: string) => {
    text().textContent = value;
    text().dispatchEvent(new Event('input', { bubbles: true }));
  };
  beforeEach(() => {
    localStorage.clear();
    userPublickey.set('');
    userPublickey.set(h.pubkey);
    container = document.createElement('div');
    document.body.replaceChildren(container);
    save();
  });

  it('quotes in a new note and leaves the draft as it was', async () => {
    const handle = await mount({ tab: 'notes', initialQuote: quote });
    expect(text().textContent).toBe('');
    expect(container.innerHTML).not.toContain(picture);
    type('Try this one');
    handle.destroy();
    expect(notes()).toHaveLength(2);
    expect(notes().find((d) => d.id === 'soup')).toMatchObject({ text: 'Soup is good food.', media: [{ url: picture }] });
    const quoted = notes().find((d) => d.id !== 'soup')!;
    expect(quoted.text).toBe('Try this one');
    expect(quoted.media.map((m) => m.quote)).toEqual([ref]);
  });

  it('saves nothing for a quote closed untouched', async () => {
    (await mount({ tab: 'notes', initialQuote: quote })).destroy();
    expect(notes().map((d) => d.id)).toEqual(['soup']);
  });

  it('goes back to the draft that already quotes the note', async () => {
    save({ id: 'quoting', text: 'Started this', media: [{ quote: ref }], updatedAt: 1 });
    const handle = await mount({ tab: 'notes', initialQuote: quote });
    expect(text().textContent).toBe('Started this');
    type('Started this, and more');
    handle.destroy();
    expect(notes()).toHaveLength(2);
    expect(notes().find((d) => d.id === 'quoting')!.media).toHaveLength(1);
  });

  it('keeps an untouched quote through a visit to Polls', async () => {
    const handle = await mount({ tab: 'notes', initialQuote: quote });
    handle.setTab('polls');
    handle.setTab('notes');
    expect(text().textContent).toBe('');
    type('Still quoting');
    handle.destroy();
    expect(notes().find((d) => d.text === 'Still quoting')!.media.map((m) => m.quote)).toEqual([ref]);
  });

  it('shares text in a new note', async () => {
    const handle = await mount({ tab: 'notes', initialText: 'Live now' });
    expect(text().textContent).toBe('Live now');
    handle.destroy();
    expect(notes().map((d) => d.text).sort()).toEqual(['Live now', 'Soup is good food.']);
  });

  it('still opens Post on the draft in progress', async () => {
    await mount({ tab: 'notes' });
    expect(text().textContent).toBe('Soup is good food.');
  });
});

describe('suggested hashtags', () => {
  const row = () => container.querySelector<HTMLElement>('.mono-tags')!;
  const pill = (tag: string) =>
    [...container.querySelectorAll<HTMLButtonElement>('.mono-tag')].find((b) => b.textContent === `#${tag}`)!;
  const on = (tag: string) => pill(tag).getAttribute('aria-pressed') === 'true';
  const editor = () => container.querySelector<HTMLElement>('.compose-editor')!;
  const type = (value: string) => {
    editor().textContent = value;
    editor().dispatchEvent(new Event('input', { bubbles: true }));
  };
  const note = () => Object.values(loadNotes(h.pubkey))[0]?.text;
  beforeEach(() => {
    localStorage.clear();
    userPublickey.set('');
    userPublickey.set(h.pubkey);
    container = document.createElement('div');
    document.body.replaceChildren(container);
  });

  it('adds a tag to the note and takes it out again', async () => {
    const handle = await mount({ tab: 'notes', initialText: 'Soup is good food.' });
    expect(row().hidden).toBe(false);
    expect(container.querySelector('.mono-tag')!.textContent).toBe('#foodstr');
    pill('foodstr').click();
    pill('coffee').click();
    expect([on('foodstr'), on('coffee'), on('lunch')]).toEqual([true, true, false]);
    expect(row().textContent).toContain('2/20 tags');
    pill('coffee').click();
    expect(on('coffee')).toBe(false);
    handle.destroy();
    expect(note()).toBe('Soup is good food.\n\n#foodstr');
  });

  it('counts a tag that was typed or came with the draft', async () => {
    const handle = await mount({ tab: 'notes', initialText: 'Morning #Coffee' });
    expect(on('coffee')).toBe(true);
    type('Morning #dinner');
    expect([on('coffee'), on('dinner')]).toEqual([false, true]);
    handle.destroy();
    // Typing sets the core's link check 700ms ahead; it must not outlive the page.
    await new Promise<void>((r) => setTimeout(r, 750));
  });

  it('stops at the limit, where only a picked tag can be tapped', async () => {
    const tags = Array.from({ length: 19 }, (_, i) => `#t${i}`).join(' ');
    await mount({ tab: 'notes', initialText: `${tags} #food` });
    expect(pill('foodstr').disabled).toBe(true);
    expect(pill('food').disabled).toBe(false);
    expect(row().textContent).toContain('At the 20-tag limit');
    pill('food').click();
    expect(pill('foodstr').disabled).toBe(false);
  });

  it('is for notes: not polls, recipes, reads or replies', async () => {
    const handle = await mount({ tab: 'notes' });
    for (const tab of ['polls', 'recipes', 'reads'] as const) {
      handle.setTab(tab);
      expect(row().hidden, tab).toBe(true);
    }
    handle.setTab('notes');
    expect(row().hidden).toBe(false);
    handle.destroy();
    const parentEvent = { id: 'c'.repeat(64), pubkey: h.pubkey, kind: 1, content: 'Hi', tags: [] } as never;
    await mount({ tab: 'notes', replyContext: { parentEvent } });
    expect(row().hidden).toBe(true);
  });
});

describe('the bar at the bottom of a tall note', () => {
  const foot = () => container.querySelector<HTMLElement>('.mono-foot')!;
  const sheet = () => container.querySelector<HTMLElement>('.compose-sheet')!;
  const tab = (name: string) => container.querySelector<HTMLButtonElement>(`[data-mono="subtab-${name}"]`)!;
  afterEach(() => vi.restoreAllMocks());

  it('is the same in Preview, where a thumbnail leads back to its attachment in Write', async () => {
    localStorage.clear();
    userPublickey.set('');
    userPublickey.set(h.pubkey);
    container = document.createElement('div');
    document.body.replaceChildren(container);
    // The sheet runs on below the footer: its own place is out of view.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, 0, 600, this === sheet() ? 2000 : this === foot() ? 700 : 0);
    });
    const shown: Element[] = [];
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      shown.push(this);
    };
    window.matchMedia ??= (() => ({ matches: false })) as never;
    const media = [{ url: 'https://cdn.example/fajitas.jpg' }];
    storeNotes({ f: { id: 'f', kind: 'note', text: 'Fajitas', media, poll: null, updatedAt: 5 } } as never, {}, h.pubkey);
    const handle = await mount({ tab: 'notes' });
    expect(foot().classList.contains('is-docked')).toBe(true);
    tab('preview').click();
    expect(sheet().classList.contains('mono-previewing')).toBe(true);
    expect(foot().classList.contains('is-docked')).toBe(true);
    container.querySelector<HTMLElement>('.mono-dock-tile')!.click();
    expect(sheet().classList.contains('mono-previewing')).toBe(false);
    expect(shown.at(-1)).toBe(container.querySelector('[data-mono="thumbs"]'));
    handle.setTab('recipes');
    expect(foot().classList.contains('is-docked')).toBe(false);
  });

  it('keeps Publish and Back on screen while a long recipe is reviewed', async () => {
    localStorage.clear();
    userPublickey.set('');
    userPublickey.set(h.pubkey);
    container = document.createElement('div');
    document.body.replaceChildren(container);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, 0, 600, this === sheet() ? 2000 : this === foot() ? 700 : 0);
    });
    const id = saveRecipe({ ...createEmptyRecipeState(), ...full, title: 'Bread' }, undefined, false).draftId;
    const handle = await mount({ tab: 'recipes', live: true, initialRecipeDraftId: id });
    const press = (name: string) => container.querySelector<HTMLButtonElement>(`[data-mono="${name}"]`)!.click();
    // The page's floating buttons step aside for it.
    const docked = () => [foot().classList.contains('is-docked'), get(bottomDockOccupied)];
    expect(docked()).toEqual([false, false]);
    press('post');
    expect(docked()).toEqual([true, true]);
    press('review-back');
    expect(docked()).toEqual([false, false]);
    press('post');
    handle.destroy();
    expect(get(bottomDockOccupied)).toBe(false);
  });

  it('is not there while the composer zooms open, unless there is more below once it has', async () => {
    localStorage.clear();
    userPublickey.set('');
    userPublickey.set(h.pubkey);
    const dialog = document.createElement('dialog');
    container = document.createElement('div');
    dialog.append(container);
    document.body.replaceChildren(dialog);
    let zoom = 0.5;
    let below = 0;
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this === foot() ? 100 : 0;
    });
    // The footer hangs 32px below the sheet, both drawn at the zoom.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this === sheet()) return new DOMRect(0, 0, 600 * zoom, (500 + below) * zoom);
      return this === foot() ? new DOMRect(0, 432 * zoom, 600 * zoom, 100 * zoom) : new DOMRect();
    });
    await mount({ tab: 'notes', inModal: true });
    foot().style.marginBottom = '-32px';
    window.dispatchEvent(new Event('resize'));
    expect(foot().classList.contains('is-docked')).toBe(false);

    zoom = 1;
    below = 200;
    dialog.dispatchEvent(new Event('animationend'));
    expect(foot().classList.contains('is-docked')).toBe(true);
  });

  it('shows whole thumbnails only, with the number left over on the last', async () => {
    localStorage.clear();
    userPublickey.set('');
    userPublickey.set(h.pubkey);
    container = document.createElement('div');
    document.body.replaceChildren(container);
    let room = 51; // a 390px phone
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
      return this.classList.contains('mono-dock-strip') ? room : 0;
    });
    const resized = new Map<Element, () => void>();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private run: () => void) {}
        observe(target: Element) {
          resized.set(target, this.run);
        }
        disconnect() {}
      }
    );
    const media = ['a', 'b', 'c', 'd'].map((n) => ({ url: `https://cdn.example/${n}.jpg` }));
    storeNotes({ f: { id: 'f', kind: 'note', text: 'Fajitas', media, poll: null, updatedAt: 5 } } as never, {}, h.pubkey);
    const handle = await mount({ tab: 'notes' });
    const strip = container.querySelector<HTMLElement>('.mono-dock-strip')!;
    const tiles = () =>
      ([...strip.children] as HTMLElement[]).filter((t) => !t.hidden).map((t) => t.dataset.more ?? '');
    expect(tiles()).toEqual(['+3']);
    const at = (width: number) => {
      room = width;
      resized.get(strip)!();
      return tiles();
    };
    expect(at(176)).toEqual(['', '', '+1']);
    expect(at(194)).toEqual(['', '', '', '']);
    expect(at(33)).toEqual(['+3']);
    handle.destroy();
    vi.unstubAllGlobals();
  });
});

describe('one draft in the place of another', () => {
  beforeEach(() => {
    localStorage.clear();
    h.uploads.length = 0;
    h.toasts.length = 0;
    userPublickey.set('');
    userPublickey.set(h.pubkey);
    container = document.createElement('div');
    document.body.replaceChildren(container);
  });
  afterEach(() => {
    h.syncs = false;
    h.remote = [];
    h.readable = true;
    h.onSync = async () => {};
    currentDraftId.set(null);
  });

  const editor = () => container.querySelector<HTMLElement>('.compose-editor')!;
  const type = (value: string) => {
    editor().textContent = value;
    editor().dispatchEvent(new Event('input', { bubbles: true }));
  };
  const field = (value: string) =>
    [...container.querySelectorAll<HTMLInputElement>('input, textarea')].find((i) => i.value === value);
  const retype = (from: string, to: string) => {
    const input = field(from)!;
    input.value = to;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const button = (name: string) =>
    [...container.querySelectorAll('button')].find((b) => b.textContent!.trim() === name)!;
  const saved = (id: string, text: string, kind: 'note' | 'poll' = 'note', updatedAt = 1): ComposerDraft => ({
    id, kind, text, media: [], createdAt: 1, updatedAt,
    poll: kind === 'poll' ? { options: ['yes', 'no'], multiple: false } : null
  });
  const store = (...all: ComposerDraft[]) =>
    storeNotes(Object.fromEntries(all.map((d) => [d.id, d])), {}, h.pubkey);
  const texts = () => Object.values(loadNotes(h.pubkey)).map((d) => d.text).sort();
  const onRelay = (draftType: 'recipe' | 'article', draft: { id: string; updatedAt: number; [part: string]: unknown }) => ({
    id: draft.id, draftType, draft, createdAt: draft.updatedAt, expiresAt: null
  });
  const recipeTitles = () => get(recipes).map((d) => d.title).sort();

  describe('pictures a sync puts back into a phone draft', () => {
    const d = '6F9619FF-8B86-4D01-B42D-00CF4FC964FF';
    const url = 'https://cdn.example/soup.jpg';
    const at = 1_790_000_000;
    const picturesHere = () => loadNotes(h.pubkey)[d].media.map((m) => m.url);
    let published: string[];
    let open: () => void;

    /** The real sync, with a signer that answers when the test says so. */
    beforeEach(() => {
      sessionStorage.clear();
      published = [];
      const old = saved(d, 'Dinner');
      store({ ...old, relay: { d, k: 1, at, sum: contentSum(old) } });
      localStorage.setItem(`${COMPOSER_SEEN_KEY}:${h.pubkey}`, JSON.stringify({ [d]: { at } }));
      const opened = new Promise<void>((done) => (open = done));
      const inner = { kind: 1, content: 'Dinner', tags: [['imeta', `url ${url}`, 'm image/jpeg']], created_at: 1 };
      const held: any[] = [{
        id: 'phone', pubkey: h.pubkey, kind: 31234, created_at: at, content: JSON.stringify(inner), tags: [['d', d], ['k', '1']]
      }];
      const engine = createDraftSync({
        get core() { return (window as any).SidecarCore; }, NT: { nip19 }, selfPubkey: () => h.pubkey, now: () => Date.now(),
        encrypt: async (text) => text,
        decrypt: async (text) => (await opened, text),
        writeRelays: async () => ['wss://one.example'], readRelays: async () => ['wss://one.example'],
        query: async (_urls, filter: any) => (filter.kinds[0] === 31234 ? held.slice() : []),
        publish: async (_urls, event) => {
          held.push({ ...event, id: `sent${published.length}`, pubkey: h.pubkey });
          published.push(JSON.parse(event.content).content);
        }
      });
      h.onSync = () => (useDraftScope(h.pubkey), engine.sync());
    });

    it('stay when someone is typing in it meanwhile', async () => {
      const handle = await mount({ tab: 'notes', initialComposerDraftId: d });
      type('Dinner for two');
      open();
      await vi.waitFor(() => expect(container.innerHTML).toContain(url));
      expect(editor().textContent).toBe('Dinner for two');
      handle.destroy();
      expect(Object.keys(loadNotes(h.pubkey))).toEqual([d]);
      expect(loadNotes(h.pubkey)[d].text).toBe('Dinner for two');
      expect(picturesHere()).toEqual([url]);
    });

    it('stay, in one draft, when what was typed is saved first and typing goes on', async () => {
      const handle = await mount({ tab: 'notes', initialComposerDraftId: d });
      type('Dinner for two');
      await vi.waitFor(() => expect(loadNotes(h.pubkey)[d].text).toBe('Dinner for two'), 2000);
      type('Dinner for three');
      open();
      await vi.waitFor(() => expect(published).toContain(`Dinner for two\n\n${url}`));
      await vi.waitFor(() => expect(container.innerHTML).toContain(url));
      handle.destroy();
      expect(Object.values(loadNotes(h.pubkey)).map((n) => n.text)).toEqual(['Dinner for three']);
      expect(picturesHere()).toEqual([url]);
    });

    it('stop a countdown, and go out with the next press', async () => {
      const before = get(timerSettings);
      const post = () => container.querySelector<HTMLButtonElement>('[data-mono="post"]')!;
      const err = () => container.querySelector('[data-mono="err"]')!.textContent;
      const handle = await mount({ tab: 'notes', initialComposerDraftId: d, live: true });
      timerSettings.set({ ...before, postCountdownEnabled: true, postCountdownSecs: 60 });
      h.posted.length = 0;
      post().click();
      await vi.waitFor(() => expect(post().textContent).toContain('Post now'));
      open();
      await vi.waitFor(() => expect(err()).toContain('Not sent, because pictures'));
      expect(container.innerHTML).toContain(url);
      timerSettings.set({ ...before, postCountdownEnabled: false });
      post().click();
      await vi.waitFor(() => expect(h.posted).toHaveLength(1));
      expect(h.posted[0].content).toContain(url);
      timerSettings.set(before);
      handle.destroy();
    });

    it('hold the first press of Post when another tab put them back', async () => {
      const before = get(timerSettings);
      const handle = await mount({ tab: 'notes', initialComposerDraftId: d, live: true });
      timerSettings.set({ ...before, postCountdownEnabled: false });
      h.posted.length = 0;
      const now = loadNotes(h.pubkey)[d];
      store({ ...now, media: [{ url }], relay: { ...now.relay!, restored: [url] } });
      const post = container.querySelector<HTMLButtonElement>('[data-mono="post"]')!;
      post.click();
      await vi.waitFor(() => expect(container.querySelector('[data-mono="err"]')!.textContent).toContain('press Post again'));
      expect(h.posted).toEqual([]);
      post.click();
      await vi.waitFor(() => expect(h.posted).toHaveLength(1));
      expect(h.posted[0].content).toContain(url);
      timerSettings.set(before);
      handle.destroy();
    });

    it('stay when the words are cleared before they are read', async () => {
      const handle = await mount({ tab: 'notes', initialComposerDraftId: d });
      type('');
      await vi.waitFor(() => expect(loadNotes(h.pubkey)[d]).toBeUndefined(), 2000);
      type('Something new');
      open();
      handle.destroy();
      await vi.waitFor(() => expect(loadNotes(h.pubkey)[d]?.media.map((m) => m.url)).toEqual([url]));
      expect(texts()).toEqual(['Dinner', 'Something new']);
    });

    it('can be removed again', async () => {
      const handle = await mount({ tab: 'notes', initialComposerDraftId: d });
      type('Dinner for two');
      open();
      await vi.waitFor(() => expect(container.innerHTML).toContain(url));
      const stored = loadNotes(h.pubkey)[d];
      expect(restoredSince(stored, wordsSum(stored))).toEqual([]);
      handle.destroy();
      const again = await mount({ tab: 'notes', initialComposerDraftId: d });
      container.querySelector<HTMLButtonElement>('.compose-media-x, .thumb-x, [aria-label^="Remove"]')!.click();
      again.destroy();
      expect(picturesHere()).toEqual([]);
    });
  });

  it('shows the recipe another device changed, instead of saving the old one over it', async () => {
    h.syncs = true;
    initializeDraftStore();
    const id = saveRecipe(recipe('Soup'), undefined, false).draftId!;
    const handle = await mount({ tab: 'recipes', initialRecipeDraftId: id });
    await syncRecipes(); // the one opening it starts
    expect(field('Soup')).toBeTruthy();
    h.remote = [onRelay('recipe', { ...recipe('Better soup'), id, updatedAt: Date.now() + 60_000 })];
    await syncRecipes();
    expect(field('Soup')).toBeUndefined();
    retype('Better soup', 'Best soup');
    handle.destroy();
    expect(recipeTitles()).toEqual(['Best soup']);
  });

  it('keeps an edit under way as a recipe of its own, at its own address', async () => {
    h.syncs = true;
    initializeDraftStore();
    const id = saveRecipe(recipe('Soup'), undefined, false).draftId!;
    const handle = await mount({ tab: 'recipes', initialRecipeDraftId: id });
    await syncRecipes(); // the one opening it starts
    retype('Soup', 'My soup');
    h.remote = [onRelay('recipe', { ...recipe('Better soup'), id, updatedAt: Date.now() + 60_000 })];
    await syncRecipes();
    handle.destroy();
    expect(recipeTitles()).toEqual(['Better soup', 'My soup']);
    expect(new Set(get(recipes).map((d) => d.address)).size).toBe(2);
  });

  it('does not take its own copy coming back for a change', async () => {
    h.syncs = true;
    initializeDraftStore();
    const id = saveRecipe(recipe('Soup'), undefined, false).draftId!;
    const handle = await mount({ tab: 'recipes', initialRecipeDraftId: id });
    await syncRecipes();
    retype('Soup', 'My soup');
    h.remote = [onRelay('recipe', { ...recipe('Soup'), id, updatedAt: Date.now() + 60_000 })];
    await syncRecipes();
    handle.destroy();
    expect(recipeTitles()).toEqual(['My soup']);
  });

  it('does the same for a Read', async () => {
    h.syncs = true;
    twoArticles();
    const handle = await mount({ tab: 'reads' });
    const remote = (content: string) =>
      (h.remote = [onRelay('article', { ...article('draft_a'), content, updatedAt: Date.now() + 60_000 })]);
    remote('Newer text of A');
    await syncArticles();
    expect(body().value).toBe('Newer text of A');
    body().value = 'My text of A';
    body().dispatchEvent(new Event('input', { bubbles: true }));
    h.remote = [onRelay('article', { ...article('draft_a'), content: 'Newest', updatedAt: Date.now() + 120_000 })];
    await syncArticles();
    handle.destroy();
    expect(get(articles).map((d) => d.content).sort()).toEqual(['My text of A', 'Newest', 'Text of B']);
  });

  it('keeps an edit that was saved, or left for another tab, when a sync brings another', async () => {
    h.syncs = true;
    initializeDraftStore();
    const id = saveRecipe(recipe('Soup'), undefined, false).draftId!;
    const handle = await mount({ tab: 'recipes', initialRecipeDraftId: id });
    await syncRecipes();
    retype('Soup', 'My soup');
    handle.setTab('notes');
    h.remote = [onRelay('recipe', { ...recipe('Better soup'), id, updatedAt: Date.now() + 60_000 })];
    await syncRecipes();
    await settle();
    // Kept in the browser at once, not only on screen.
    expect(recipeTitles()).toEqual(['Better soup', 'My soup']);
  });

  it('puts a picture in the article its text was moved to', async () => {
    h.syncs = true;
    twoArticles();
    await mount({ tab: 'reads' });
    choose(articlePicker(), picture());
    h.remote = [onRelay('article', { ...article('draft_a'), content: 'Theirs', updatedAt: Date.now() + 60_000 })];
    await syncArticles();
    h.uploads[0].done('https://cdn.example/a.jpg');
    await settle();
    expect(body().value).toContain('![](https://cdn.example/a.jpg)');
    expect(article('draft_a').content).toBe('Theirs');
  });

  it('does not take its own rewrite of an old article for a change', async () => {
    h.syncs = true;
    const old = { ...createEmptyDraft(), id: 'draft_old', title: 'Old', content: '<p>Some <strong>old</strong> text</p>' };
    saveArticle({ ...old, format: undefined } as never, false);
    currentDraftId.set('draft_old');
    const handle = await mount({ tab: 'reads' });
    body().value += ' and more';
    body().dispatchEvent(new Event('input', { bubbles: true }));
    await syncArticles();
    handle.destroy();
    expect(get(articles)).toHaveLength(1);
  });

  it('is one recipe in two composers that take the same photo', async () => {
    const id = saveRecipe(recipe('Soup'), undefined, false).draftId!;
    await mount({ tab: 'recipes', initialRecipeDraftId: id });
    choose(recipePicker(), picture());
    await mount({ tab: 'notes' });
    h.uploads[0].done('https://cdn.example/a.jpg');
    await settle();
    mounted.splice(0).forEach((m) => m.destroy());
    expect(get(recipes).map((d) => d.images)).toEqual([['https://cdn.example/a.jpg']]);
  });

  it('leaves a new note blank when a sync ends', async () => {
    store(saved('n1', 'An older note'));
    let end = () => {};
    h.onSync = () => new Promise<void>((done) => (end = done));
    await mount({ tab: 'notes' });
    expect(editor().textContent).toBe('An older note');
    container.querySelector<HTMLButtonElement>('.mono-drafts')!.click();
    button('New note').click();
    end();
    await settle();
    expect(editor().textContent).toBe('');
  });

  it('still opens on the draft a first sync brings', async () => {
    h.onSync = async () => void store(saved('n1', 'From another device'));
    await mount({ tab: 'notes' });
    await settle();
    expect(editor().textContent).toBe('From another device');
  });

  it('keeps one note when its own copy comes back while it is written', async () => {
    const note = saved('n1', 'Soup');
    store(note);
    h.onSync = () => new Promise(() => {}); // still sending it
    const handle = await mount({ tab: 'notes' });
    store({ ...note, relay: { d: 'n1', k: 1, at: 50, sum: contentSum(note) } });
    type('Soup weather');
    handle.destroy();
    expect(texts()).toEqual(['Soup weather']);
  });

  const reschedule = async (tab: 'notes' | 'polls' = 'notes') => {
    localStorage.setItem(draftKey(NOTE_DRAFT, h.pubkey), JSON.stringify({ content: 'The scheduled post', media: [] }));
    const publishAt = Math.floor(Date.now() / 1000) + 86_400;
    return mount({
      tab,
      onClose: () => {},
      initialRestore: {
        poll: null, relayMode: 'all', sensitive: false, publishAt, openPicker: false,
        rescheduling: { id: 'e'.repeat(64), publishAt }
      } as never
    });
  };

  it('puts no other draft in the place of a scheduled post', async () => {
    store(saved('p1', 'A poll', 'poll'), saved('n1', 'A note'));
    const handle = await reschedule();
    expect(editor().textContent).toBe('The scheduled post');
    expect(container.querySelector<HTMLElement>('.mono-drafts')!.hidden).toBe(true);
    expect(container.querySelector<HTMLElement>('.compose-mode[data-tab="polls"]')!.hidden).toBe(true);
    handle.setTab('polls');
    handle.setTab('recipes');
    handle.setTab('notes');
    expect(editor().textContent).toBe('The scheduled post');
    handle.destroy();
    expect(texts()).toEqual(['A note', 'A poll']);
  });

  it('lets go of the scheduled post when another draft is opened by its link', async () => {
    store(saved('n1', 'A note'));
    const handle = await reschedule();
    const label = () => container.querySelector('.mono-post')!.textContent;
    expect(label()).toContain('Reschedule');
    handle.openComposerDraft('n1');
    expect(editor().textContent).toBe('A note');
    expect(label()).not.toContain('chedule');
    handle.destroy();
    expect(texts()).toEqual(['A note']);
  });

  const parentEvent = { id: 'c'.repeat(64), pubkey: 'b'.repeat(64), kind: 1, content: 'Hi', tags: [] } as never;
  const reply = () => getReplyDraft('c'.repeat(64), h.pubkey);
  const thumbs = () => container.querySelectorAll('.compose-thumb').length;

  it('offers no polls in a reply, and keeps its pictures when it is closed', async () => {
    deleteReplyDraft('c'.repeat(64));
    const first = await mount({ tab: 'polls', replyContext: { parentEvent } });
    expect(container.querySelectorAll('.compose-mode')).toHaveLength(0);
    first.setTab('polls');
    expect(container.querySelector('.poll-option-input')).toBeNull();
    expect(editor().dataset.placeholder ?? editor().getAttribute('data-placeholder')).toBe('Write a reply...');
    type('Yum');
    choose(container.querySelector<HTMLInputElement>('input[type=file]')!, new File(['x'], 'c.mp4', { type: 'video/mp4' }));
    await vi.waitFor(() => expect(h.uploads).toHaveLength(1));
    h.uploads[0].done('https://cdn.example/c.mp4');
    await vi.waitFor(() => expect(reply()?.media[0]?.url).toBe('https://cdn.example/c.mp4'), 8000);
    first.destroy();

    await mount({ tab: 'notes', replyContext: { parentEvent } });
    expect(editor().textContent).toBe('Yum');
    expect(thumbs()).toBe(1);
    mounted.splice(0).forEach((m) => m.destroy());
    deleteReplyDraft('c'.repeat(64));
  }, 10000);

  it('opens a saved reply that had a poll with its question and options as text', async () => {
    saveReplyDraft('c'.repeat(64), h.pubkey, {
      text: 'Which one?',
      media: [],
      poll: { options: [{ id: '0', label: 'Soup' }, { id: '1', label: 'Stew' }], pollType: 'singlechoice' } as never,
      pollDraft: { options: ['Soup', '', 'Stew'], multiple: false },
      tab: 'polls'
    });
    const handle = await mount({ tab: 'notes', replyContext: { parentEvent } });
    expect(container.querySelector('.poll-option-input')).toBeNull();
    for (const words of ['Which one?', 'Soup', 'Stew']) expect(editor().textContent).toContain(words);
    // Only looked at, it is as it was; changed, it is a plain reply.
    handle.destroy();
    expect(reply()!.poll).not.toBeNull();
    const again = await mount({ tab: 'notes', replyContext: { parentEvent } });
    type('Soup or stew?');
    again.destroy();
    expect(reply()!.text).toBe('Soup or stew?');
    expect(reply()!.poll).toBeNull();
    deleteReplyDraft('c'.repeat(64));
  });

  it("keeps the pictures of a saved reply's poll options, as the reply's own", async () => {
    const [soup, stew] = ['https://cdn.example/soup.jpg', 'https://cdn.example/stew.jpg'];
    saveReplyDraft('c'.repeat(64), h.pubkey, {
      text: '',
      media: [{ url: soup }],
      poll: { options: [{ id: '0', label: '', image: soup }, { id: '1', label: '', image: stew }], pollType: 'singlechoice' } as never,
      pollDraft: { options: ['', ''], optionImages: [soup, stew], multiple: false } as never,
      tab: 'polls'
    });
    const handle = await mount({ tab: 'notes', replyContext: { parentEvent } });
    type('These two');
    handle.destroy();
    expect(reply()!.media.map((m) => m.url)).toEqual([soup, stew]);
    deleteReplyDraft('c'.repeat(64));
  });

  it('does not bring back a reply deleted while its video went up', async () => {
    const handle = await mount({ tab: 'notes', replyContext: { parentEvent } });
    type('Yum');
    choose(container.querySelector<HTMLInputElement>('input[type=file]')!, new File(['x'], 'c.mp4', { type: 'video/mp4' }));
    await vi.waitFor(() => expect(h.uploads).toHaveLength(1));
    handle.destroy();
    expect(reply()).not.toBeNull();
    deleteReplyDraft('c'.repeat(64));
    h.uploads[0].done('https://cdn.example/c.mp4');
    await new Promise((r) => setTimeout(r, 300));
    expect(reply()).toBeNull();
  });

  it('does not bring back a new article deleted while its cover went up', async () => {
    const handle = await mount({ tab: 'reads' });
    choose(container.querySelector<HTMLInputElement>('.mono-lf-cover-wrap input[type=file]')!, picture());
    body().value = 'First words';
    body().dispatchEvent(new Event('input', { bubbles: true }));
    handle.destroy();
    const [made] = get(articles);
    await deleteArticle(made.id);
    h.uploads[0].done('https://cdn.example/cover.jpg');
    await settle();
    expect(get(articles)).toEqual([]);
  });

  it('says a Read was saved when the account changes', async () => {
    twoArticles();
    const handle = await mount({ tab: 'reads' });
    body().value = 'Text of A, and more';
    body().dispatchEvent(new Event('input', { bubbles: true }));
    userPublickey.set('b'.repeat(64));
    handle.destroy();
    expect(h.toasts).toEqual([['success', 'Draft saved']]);
    userPublickey.set(h.pubkey);
    expect(article('draft_a').content).toBe('Text of A, and more');
  });

  it('changes no note saved as a recipe when relays cannot be read', async () => {
    const old = { ...recipe(''), ingredients: [], directions: [], createdAt: 1, updatedAt: 1 };
    localStorage.setItem(
      draftKey(RECIPE_DRAFTS, h.pubkey),
      JSON.stringify([{ ...old, id: 'sidecar-One', summary: 'One' }])
    );
    userPublickey.set('');
    userPublickey.set(h.pubkey);
    h.syncs = true;
    h.readable = false;
    initializeDraftStore();
    await mount({ tab: 'notes' });
    container.querySelector<HTMLButtonElement>('.mono-drafts')!.click();
    button('Review').click();
    container.querySelector<HTMLInputElement>('.mono-converted-row input')!.click();
    button('Turn into notes (1)').click();
    await settle();
    expect(texts()).toEqual([]);
    expect(h.toasts).toEqual([['error', 'Could not read your relays, so nothing was changed. Try again.']]);
  });

  it('sends an article left for another tab when it closes', async () => {
    h.syncs = true;
    twoArticles();
    const handle = await mount({ tab: 'reads' });
    h.sentArticles.length = 0;
    body().value = 'Text of A, and more';
    body().dispatchEvent(new Event('input', { bubbles: true }));
    handle.setTab('notes');
    expect(h.sentArticles).toEqual([]);
    handle.destroy();
    expect(h.sentArticles).toEqual(['draft_a']);
  });

  it('saves the note written after a recipe went out', async () => {
    h.signer = Promise.resolve();
    h.sent = { success: true };
    const id = saveRecipe({ ...recipe('Bread'), ...full }, undefined, false).draftId!;
    const handle = await mount({ tab: 'recipes', live: true, initialRecipeDraftId: id });
    await publishRecipe();
    await vi.waitFor(() => expect(container.textContent).toContain('Recipe published'));
    handle.setTab('notes');
    type('And now a note');
    handle.destroy();
    expect(texts()).toEqual(['And now a note']);
  });

  it('puts a video in the copy its note was moved to, after the composer closed', async () => {
    store(saved('n1', 'Mine'));
    let end = (_: unknown) => {};
    h.onSync = () => new Promise((done) => (end = done));
    const handle = await mount({ tab: 'notes' });
    h.onSync = async () => {};
    choose(container.querySelector<HTMLInputElement>('input[type=file]')!, new File(['x'], 'c.mp4', { type: 'video/mp4' }));
    await vi.waitFor(() => expect(h.uploads).toHaveLength(1));
    handle.destroy();
    store(saved('n1', 'Theirs'), saved('n2', 'Mine'));
    end({ failed: 0, forked: { n1: 'n2' } });
    await settle();
    h.uploads[0].done('https://cdn.example/c.mp4');
    await vi.waitFor(() => expect(loadNotes(h.pubkey).n2.media).toHaveLength(1), 8000);
    expect(loadNotes(h.pubkey).n1.media).toEqual([]);
  }, 10000);

  it('leaves the keyboard on a hashtag picked with it', async () => {
    await mount({ tab: 'notes', initialText: 'Soup' });
    editor().tabIndex = 0; // jsdom doesn't focus contenteditable
    const pill = container.querySelector<HTMLButtonElement>('.mono-tag')!;
    pill.focus();
    pill.click();
    expect(document.activeElement).toBe(pill);
    editor().focus();
    pill.click();
    expect(document.activeElement).toBe(editor());
  });

  it('shows the × beside Post only while a post counts down, and it cancels the send', async () => {
    const before = get(timerSettings);
    try {
      const handle = await mount({ tab: 'notes', initialText: 'Soup' });
      // Opening the composer loads the saved setting.
      timerSettings.set({ ...before, postCountdownEnabled: true, postCountdownSecs: 10 });
      const cancel = container.querySelector<HTMLButtonElement>('[data-mono="cancel"]')!;
      const post = container.querySelector<HTMLButtonElement>('[data-mono="post"]')!;
      expect(cancel.hidden).toBe(true);
      post.click();
      await vi.waitFor(() => expect(cancel.hidden).toBe(false));
      expect(post.classList.contains('mono-post--counting')).toBe(true);
      cancel.click();
      expect(cancel.hidden).toBe(true);
      expect(post.classList.contains('mono-post--counting')).toBe(false);
      expect(editor().textContent).toBe('Soup');
      handle.destroy();
    } finally {
      timerSettings.set(before);
    }
  });

  it('keeps ⋯ with the tools and the chosen options at the end of the same row', async () => {
    const handle = await mount({ tab: 'notes', initialText: 'Soup' });
    const row = container.querySelector('[data-mono="actions"]')!;
    const more = row.querySelector('.mono-more-btn')!;
    const chips = row.querySelector('.mono-opt-chips')!;
    expect(more.compareDocumentPosition(chips) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    handle.destroy();
  });

  it('counts down a reply only when replies are included, and offers that in the reply', async () => {
    const before = get(timerSettings);
    try {
      const handle = await mount({ tab: 'notes', replyContext: { parentEvent }, initialText: 'Yum' });
      timerSettings.set({ ...before, postCountdownEnabled: true, postCountdownIncludesReplies: false });
      type('Yum');
      const cancel = container.querySelector<HTMLButtonElement>('[data-mono="cancel"]')!;
      const post = container.querySelector<HTMLButtonElement>('[data-mono="post"]')!;
      container.querySelector<HTMLButtonElement>('[data-mono="wait"]')!.click();
      container.querySelector<HTMLButtonElement>('[data-mono="more-countdown"]')!.click();
      expect(get(timerSettings)).toMatchObject({ postCountdownEnabled: true, postCountdownIncludesReplies: true });
      post.click();
      await vi.waitFor(() => expect(cancel.hidden).toBe(false));
      cancel.click();
      container.querySelector<HTMLButtonElement>('[data-mono="more-countdown"]')!.click();
      expect(get(timerSettings)).toMatchObject({ postCountdownEnabled: true, postCountdownIncludesReplies: false });
      post.click();
      await new Promise((done) => setTimeout(done, 100));
      expect(cancel.hidden).toBe(true);
      handle.destroy();
    } finally {
      timerSettings.set(before);
    }
  });

  it('has the send countdown beside Post, on its own, and not in ⋯', async () => {
    const before = get(timerSettings);
    const wait = () => container.querySelector<HTMLButtonElement>('[data-mono="wait"]')!;
    const on = { ...before, postCountdownEnabled: true, postCountdownSecs: 15, postCountdownIncludesReplies: false };
    try {
      const handle = await mount({ tab: 'notes', initialText: 'Soup' });
      timerSettings.set(on);
      expect([wait().hidden, wait().textContent]).toEqual([false, '15s']);
      const cancel = container.querySelector<HTMLButtonElement>('[data-mono="cancel"]')!;
      container.querySelector<HTMLButtonElement>('[data-mono="post"]')!.click();
      await vi.waitFor(() => expect(cancel.hidden).toBe(false));
      expect(wait().hidden).toBe(true);
      cancel.click();
      expect(wait().hidden).toBe(false);

      const layer = container.querySelector<HTMLElement>('[data-mono="more-layer"]')!;
      const more = container.querySelector<HTMLButtonElement>('.mono-more-btn')!;
      const rows = () => [...layer.querySelectorAll('.mono-more-row-main')].map((b) => b.getAttribute('data-mono'));
      const open = () => [layer.hidden, more.getAttribute('aria-expanded'), wait().getAttribute('aria-expanded')];
      wait().click();
      expect(rows()).toEqual(['more-countdown']);
      expect(open()).toEqual([false, 'false', 'true']);
      more.click();
      expect(rows()).toContain('more-nsfw');
      expect(rows()).not.toContain('more-countdown');
      expect(open()).toEqual([false, 'true', 'false']);

      // Off, the clock stays: it is the only way to turn it on again.
      wait().click();
      const toggle = () => container.querySelector<HTMLButtonElement>('[data-mono="more-countdown"]')!.click();
      toggle();
      expect([wait().hidden, wait().textContent, wait().title]).toEqual([false, '', 'Send countdown: off']);
      toggle();
      expect(wait().textContent).toBe('15s');
      wait().click();
      expect(layer.hidden).toBe(true);

      const tab = (name: string) => container.querySelector<HTMLButtonElement>(`.compose-mode[data-tab="${name}"]`)!.click();
      tab('reads');
      expect(wait().hidden).toBe(true);
      tab('polls');
      expect(wait().hidden).toBe(false);
      handle.destroy();

      const reply = await mount({ tab: 'notes', replyContext: { parentEvent } });
      timerSettings.set(on);
      expect([wait().hidden, wait().textContent]).toEqual([false, '']);
      timerSettings.set({ ...on, postCountdownIncludesReplies: true });
      expect(wait().textContent).toBe('15s');
      reply.destroy();
    } finally {
      timerSettings.set(before);
    }
  });

  it('refuses a recipe tag as an article topic and says why', async () => {
    const handle = await mount({ tab: 'reads' });
    const input = () => container.querySelector<HTMLInputElement>('.mono-topic-input')!;
    const note = () => container.querySelector('.mono-topic-note')!.textContent;
    const enter = (text: string) => {
      input().value = text;
      input().dispatchEvent(new Event('input'));
      input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    };
    const chips = () => [...container.querySelectorAll('.mono-topic-chip')].map((c) => c.firstChild!.textContent);
    enter('#ZapCooking');
    expect(chips()).toEqual([]);
    expect(note()).toBe('“zapcooking” marks a post as a recipe, so we left it off your article.');
    enter('bread');
    expect(chips()).toEqual(['#bread']);
    expect(note()).toBe('');
    handle.destroy();
  });
});

describe('what Post sends', () => {
  const editor = () => container.querySelector<HTMLElement>('.compose-editor')!;
  const el = (name: string) => container.querySelector<HTMLButtonElement>(`[data-mono="${name}"]`)!;
  const tool = (q: string) => container.querySelector<HTMLButtonElement>(q)!.click();
  const chips = () => container.querySelector('[data-mono="opt-chips"]')!.textContent;
  const type = (text: string) => {
    editor().textContent = text;
    editor().dispatchEvent(new Event('input', { bubbles: true }));
  };
  const stored = () => Object.values(loadNotes(h.pubkey));
  const store = (...notes: Array<Partial<ComposerDraft> & { id: string }>) =>
    storeNotes(
      Object.fromEntries(
        notes.map((n) => [n.id, { kind: 'note', text: '', media: [], poll: null, createdAt: 1, updatedAt: 1, ...n }])
      ) as never,
      {},
      h.pubkey
    );
  const before = get(timerSettings);
  const countdown = (on: boolean) => timerSettings.set({ ...before, postCountdownEnabled: on, postCountdownSecs: 30 });
  /** Post, and wait until it counts. */
  async function count() {
    el('post').click();
    await vi.waitFor(() => expect(el('cancel').hidden).toBe(false));
  }
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    h.posted.length = 0;
    h.scheduled.length = 0;
    userPublickey.set('');
    userPublickey.set(h.pubkey);
    container = document.createElement('div');
    document.body.replaceChildren(container);
    countdown(false);
  });
  afterEach(() => {
    h.onSync = async () => {};
    timerSettings.set(before);
  });

  it('options that no longer fit beside the tools become icons, and keep their names for a screen reader', async () => {
    await mount({ tab: 'notes', live: true });
    const row = el('opt-chips');
    let fits = ''; // the first fold that fits the row; anything wider lands on the next one
    vi.spyOn(row, 'getBoundingClientRect').mockImplementation(
      () => ({ top: (row.dataset.fold ?? '0') >= fits ? 0 : 40 }) as DOMRect
    );
    const choose = () => {
      tool('.mono-more-btn');
      el('more-nsfw').click();
    };
    choose();
    expect(row.dataset.fold).toBeUndefined();
    for (fits of ['1', '2', '3']) {
      choose();
      choose();
      expect(row.dataset.fold).toBe(fits === '1' ? '1' : '2');
      expect(row.querySelector('.mono-opt-chip-open')!.getAttribute('aria-label')).toBe('Sensitive (NSFW)');
    }
    fits = '0';
    choose();
    choose();
    expect(row.dataset.fold).toBeUndefined();
  });

  it('names the pictures of the custom emoji in it, and shows them in the picker and the preview', async () => {
    const soup = { shortcode: 'soup', url: 'https://i.example/soup.png' };
    localStorage.setItem(`zapcooking_custom_emoji:${h.pubkey}`, JSON.stringify({
      list: { pubkey: h.pubkey, tags: [['a', `30030:${h.pubkey}:food`]] },
      sets: [{ pubkey: h.pubkey, tags: [['d', 'food'], ['title', 'Food'], ['emoji', soup.shortcode, soup.url]] }]
    }));
    userPublickey.set('');
    userPublickey.set(h.pubkey);
    await mount({ tab: 'notes', live: true });
    countdown(false);
    type('Dinner ');
    tool('[title="Emoji"]');
    tool('.emoji-tab[title="Food"]');
    tool('.emoji-cell[title=":soup:"]');
    expect(editor().textContent).toContain(':soup:');
    [...container.querySelectorAll('button')].find((b) => b.textContent === 'Preview')!.click();
    expect(container.querySelector<HTMLImageElement>('.preview-body img.custom-emoji')!.src).toBe(soup.url);
    [...container.querySelectorAll('button')].find((b) => b.textContent === 'Write')!.click();
    el('post').click();
    await vi.waitFor(() => expect(h.posted).toHaveLength(1), 5000);
    expect(h.posted[0].tags).toContainEqual(['emoji', 'soup', soup.url, `30030:${h.pubkey}:food`]);
  }, 10000);

  it('is Pantry only and sensitive still, after closing and opening the draft again', async () => {
    const first = await mount({ tab: 'notes', live: true });
    type('For members');
    tool('[title="Where this posts"]');
    el('relay-mode-pantry').click();
    tool('.mono-more-btn');
    el('more-nsfw').click();
    first.destroy();
    const [draft] = stored();
    expect(draft.send).toMatchObject({ pantryOnly: true, sensitive: true });

    await mount({ tab: 'notes', live: true, initialComposerDraftId: draft.id });
    expect(chips()).toContain('Pantry only');
    expect(chips()).toContain('Sensitive');
    countdown(false); // signing in loaded the account's own setting
    el('post').click();
    await vi.waitFor(() => expect(h.posted).toHaveLength(1));
    expect(h.posted[0]).toMatchObject({ content: 'For members', mode: 'pantry' });
    expect(h.posted[0].tags).toContainEqual(['content-warning', '']);
  });

  describe('its preview in the feed', () => {
    /** Something the test lets happen, or fail, when it's ready. */
    const later = <T>() => {
      let done!: (value: T) => void;
      let fail!: (e: Error) => void;
      const promise = new Promise<T>((yes, no) => ((done = yes), (fail = no)));
      return { promise, done, fail };
    };
    const previews = () => get(sendingPosts).map((p) => [p.content, p.state, p.pantryOnly]);
    beforeEach(() => forgetSent(() => true));
    afterEach(() => {
      h.sent = { success: true };
      h.queueWaits.length = 0;
      h.mined = Promise.resolve();
      h.relay = async () => 'ok';
      forgetSent(() => true);
    });
    async function post(text: string, pantry: boolean, pow: number | null) {
      await mount({ tab: 'notes', live: true, initialPow: pow });
      countdown(false);
      type(text);
      if (pantry) {
        tool('[title="Where this posts"]');
        el('relay-mode-pantry').click();
      }
      el('post').click();
    }

    for (const pantry of [false, true])
      it(`says sent only once a relay took it${pantry ? ', and that it is Pantry only' : ''}`, async () => {
        const relay = later<void>();
        h.queueWaits.push(relay.promise);
        await post('Soup', pantry, null);
        await vi.waitFor(() => expect(previews()).toEqual([['Soup', 'sending', pantry]]));
        await settle();
        expect(previews()).toEqual([['Soup', 'sending', pantry]]);
        relay.done();
        await vi.waitFor(() => expect(previews()).toEqual([['Soup', 'sent', pantry]]));
      });

    for (const pantry of [false, true])
      it(`the same after proof of work${pantry ? ', Pantry only' : ''}`, async () => {
        const mine = later<void>();
        const relay = later<string>();
        h.mined = mine.promise;
        h.relay = () => relay.promise;
        await post('Slow soup', pantry, 16);
        await vi.waitFor(() => expect(previews()).toEqual([['Slow soup', 'mining', pantry]]));
        mine.done();
        await vi.waitFor(() => expect(previews()).toEqual([['Slow soup', 'sending', pantry]]));
        await settle();
        expect(previews()).toEqual([['Slow soup', 'sending', pantry]]);
        relay.done('ok');
        await vi.waitFor(() => expect(previews()).toEqual([['Slow soup', 'sent', pantry]]));
      });

    it('goes away when the post is refused, or kept for later', async () => {
      for (const sent of [{ success: false, error: 'No' }, { success: false, queued: true }]) {
        const relay = later<void>();
        h.queueWaits.push(relay.promise);
        h.sent = sent;
        await post(`Soup ${JSON.stringify(sent)}`, false, null);
        await vi.waitFor(() => expect(previews()).toHaveLength(1));
        relay.done();
        await vi.waitFor(() => expect(previews()).toEqual([]));
        mounted.splice(0).forEach((handle) => handle.destroy());
        localStorage.clear();
      }
    });

    it('goes away when the mining is stopped, or no relay takes it', async () => {
      const mine = later<void>();
      h.mined = mine.promise;
      await post('Stopped', false, 16);
      await vi.waitFor(() => expect(previews()).toHaveLength(1));
      mine.fail(new Error('pow-canceled'));
      await vi.waitFor(() => expect(previews()).toEqual([]));
      mounted.splice(0).forEach((handle) => handle.destroy());
      localStorage.clear();

      const relay = later<string>();
      h.mined = Promise.resolve();
      h.relay = () => relay.promise;
      await post('Refused', false, 16);
      await vi.waitFor(() => expect(previews()).toEqual([['Refused', 'sending', false]]));
      relay.fail(new Error('blocked'));
      await vi.waitFor(() => expect(previews()).toEqual([]));
    });
  });

  it('keeps the time and the relays picked, and gives a new note the usual ones', async () => {
    const at = Math.floor(Date.now() / 1000) + 86_400;
    store({ id: 'n1', text: 'Later', updatedAt: 9, send: { publishAt: at, relays: ['wss://two.example'] } });
    await mount({ tab: 'notes' });
    expect(el('post').textContent).toContain('Schedule');
    tool('[title="Where this posts"]');
    const boxes = () => [...container.querySelectorAll<HTMLInputElement>('.mono-relay-item input')].map((b) => b.checked);
    expect(boxes()).toEqual([false, true]);
    el('drafts').click();
    container.querySelector<HTMLButtonElement>('.mono-drafts-new')!.click();
    expect(el('post').textContent).not.toContain('Schedule');
    tool('[title="Where this posts"]');
    expect(boxes()).toEqual([true, true]);
    expect(stored()[0].send).toEqual({ publishAt: at, relays: ['wss://two.example'] });
  });

  it('does not schedule a post for only some relays, and says why', async () => {
    const publishAt = Math.floor(Date.now() / 1000) + 86_400;
    await mount({ tab: 'notes', live: true, initialSchedulePreset: { publishAt, pickerAt: null } });
    countdown(false);
    type('For a few');
    tool('[title="Where this posts"]');
    const boxes = () => [...container.querySelectorAll<HTMLInputElement>('.mono-relay-item input')];
    boxes()[0].click();
    expect(container.querySelector('.mono-relay-hint')!.textContent).toContain("can't go to only some relays");
    el('post').click();
    await settle();
    expect(el('err').textContent).toContain("can't go to only some relays");
    expect(h.scheduled).toEqual([]);
    expect(editor().textContent).toBe('For a few');
    // All relays is every one of them again, and it can be scheduled.
    el('relay-mode-all').click();
    expect(boxes().map((b) => b.checked)).toEqual([true, true]);
    el('post').click();
    await vi.waitFor(() => expect(h.scheduled).toEqual([{ relayMode: 'all' }]));
  });

  it('nor one from a reopened draft that has both, unless Pantry only is chosen', async () => {
    const publishAt = Math.floor(Date.now() / 1000) + 86_400;
    store({ id: 'n1', text: 'Later', send: { publishAt, relays: ['wss://two.example'] } });
    await mount({ tab: 'notes', live: true });
    countdown(false);
    el('post').click();
    await settle();
    expect(el('err').textContent).toContain("can't go to only some relays");
    expect(container.querySelector('.mono-relay-hint')).not.toBeNull();
    expect(h.scheduled).toEqual([]);
    el('relay-mode-pantry').click();
    el('post').click();
    await vi.waitFor(() => expect(h.scheduled).toEqual([{ relayMode: 'pantry' }]));
  });

  it('says a post is for only some relays, and goes back to all of them from Pantry only', async () => {
    await mount({ tab: 'notes', live: true });
    countdown(false);
    type('For a few');
    tool('[title="Where this posts"]');
    const boxes = () => [...container.querySelectorAll<HTMLInputElement>('.mono-relay-item input')];
    const hint = () => container.querySelector('.mono-relay-hint')!.textContent;
    const all = () => el('relay-mode-all').classList.contains('on');
    expect(all()).toBe(true);
    boxes()[0].click();
    expect(all()).toBe(false);
    expect(hint()).toBe('Only the relays ticked below.');
    boxes()[0].click();
    expect(all()).toBe(true);
    expect(hint()).toContain('All connected relays');

    boxes()[0].click();
    el('relay-mode-pantry').click();
    container.querySelector<HTMLButtonElement>('[aria-label="Switch back to all relays"]')!.click();
    expect(boxes().map((b) => b.checked)).toEqual([true, true]);
    expect(all()).toBe(true);
    expect(stored()[0]?.send?.relays).toBeUndefined();
  });

  for (const kind of [1, 1068]) for (const again of ['posted again', 'rescheduled'])
    it(`${kind === 1 ? 'a note' : 'a poll'} ${again} is still marked as sensitive`, async () => {
      const now = Math.floor(Date.now() / 1000);
      const replace = again === 'rescheduled';
      const event = {
        id: 'e'.repeat(64), pubkey: h.pubkey, sig: '', kind, content: 'Hog day', created_at: now + 86_400,
        tags: [['content-warning', ''], ...(kind === 1 ? [] : [['option', 'a', 'Ham'], ['option', 'b', 'Lard']])]
      };
      const { draft, restore } = restoreForComposer(
        { id: event.id, event, status: replace ? 'pending' : 'failed', publishAt: event.created_at, relayMode: 'all', relays: [] } as never,
        now,
        { replace }
      );
      localStorage.setItem(draftKey(NOTE_DRAFT, h.pubkey), JSON.stringify(draft));
      await mount({
        tab: 'notes', live: true,
        initialRestore: { ...restore, openPicker: false, ...(replace ? {} : { publishAt: 0 }) }
      });
      countdown(false);
      expect(chips()).toContain('Sensitive');
      el('post').click();
      await vi.waitFor(() => expect(h.posted.length + h.scheduled.length).toBe(1));
      expect(replace ? h.scheduledTags : h.posted[0].tags).toContainEqual(['content-warning', '']);
    });

  it('opens a poll again that ends on a date picked by hand', async () => {
    const at = Math.floor(new Date(2030, 0, 2, 3, 4).getTime() / 1000);
    const poll = { options: ['Ham', 'Lard'], multiple: false, ends: { kind: 'at', at } };
    store({ id: 'p1', kind: 'poll', text: 'Which?', poll });
    const handle = await mount({ tab: 'polls' });
    const ends = () => container.querySelector<HTMLInputElement>('.poll-ends-custom')!.value;
    expect(ends()).toBe('2030-01-02T03:04');
    handle.setTab('notes');
    handle.setTab('polls');
    expect(ends()).toBe('2030-01-02T03:04');
    expect(container.querySelectorAll('.poll-option-input')).toHaveLength(2);
  });

  it('does not offer to post a scheduled post now when it is being moved', async () => {
    localStorage.setItem(draftKey(NOTE_DRAFT, h.pubkey), JSON.stringify({ content: 'Moved', media: [] }));
    const publishAt = Math.floor(Date.now() / 1000) + 86_400;
    await mount({
      tab: 'notes',
      live: true,
      initialRestore: {
        poll: null, relayMode: 'all', sensitive: false, publishAt, openPicker: false,
        rescheduling: { id: 'e'.repeat(64), publishAt, relayMode: 'all', relays: [] }
      }
    });
    countdown(false);
    tool('[title="Where this posts"]');
    container.querySelector<HTMLInputElement>('.mono-relay-item input')!.click();
    el('post').click();
    await settle();
    expect(el('err').textContent).toBe(
      "A scheduled post can't go to only some relays. Choose All relays or Pantry only."
    );
    expect(h.scheduled).toEqual([]);
  });

  it('waits for a choice when the relays picked are not in the list here', async () => {
    const gone = ['wss://elsewhere.example'];
    store({ id: 'n1', text: 'For a few', send: { relays: gone } });
    await mount({ tab: 'notes', live: true });
    countdown(false);
    type('For a few.');
    el('post').click();
    await settle();
    expect(el('err').textContent).toContain('Choose where it goes');
    expect(h.posted).toEqual([]);
    const boxes = [...container.querySelectorAll<HTMLInputElement>('.mono-relay-item input')];
    expect(boxes.map((b) => b.checked)).toEqual([false, false]);
    expect(el('relay-mode-all').classList.contains('on')).toBe(false);
    el('relay-mode-all').click();
    el('post').click();
    await vi.waitFor(() => expect(h.posted).toHaveLength(1));
  });

  it('keeps the relays picked elsewhere through an edit here', async () => {
    const relays = ['wss://elsewhere.example', 'wss://two.example/'];
    store({ id: 'n1', text: 'For a few', send: { relays } });
    const handle = await mount({ tab: 'notes' });
    tool('[title="Where this posts"]');
    expect([...container.querySelectorAll<HTMLInputElement>('.mono-relay-item input')].map((b) => b.checked)).toEqual([false, true]);
    type('For a few more');
    handle.destroy();
    expect(stored()[0]).toMatchObject({ text: 'For a few more', send: { relays } });
  });

  it('stays a pick when every relay in a shorter list is ticked', async () => {
    store({ id: 'n1', text: 'For a few', send: { relays: ['wss://one.example', 'wss://elsewhere.example'] } });
    await mount({ tab: 'notes', live: true });
    countdown(false);
    tool('[title="Where this posts"]');
    container.querySelectorAll<HTMLInputElement>('.mono-relay-item input')[1].click();
    await vi.waitFor(() => expect(stored()[0].send?.relays).toEqual(['wss://one.example', 'wss://two.example']));
  });

  it('takes on Pantry only from another device while someone types, words left alone', async () => {
    for (const theirs of ['Soup', 'Soup, theirs']) {
      store({ id: 'n1', text: 'Soup', relay: { d: 'n1', k: 1, at: 1, sum: 'x' } });
      let end = () => {};
      h.onSync = () => new Promise<void>((done) => (end = done));
      const handle = await mount({ tab: 'notes', live: true });
      type('Soup more');
      store({ id: 'n1', text: theirs, send: { pantryOnly: true, audienceAt: 5 }, relay: { d: 'n1', k: 1, at: 99, sum: 'y' } });
      end();
      await settle();
      expect(editor().textContent).toBe('Soup more');
      expect(chips()).toContain('Pantry only');
      handle.destroy();
      expect(stored().map((d) => d.text).sort()).toEqual(theirs === 'Soup' ? ['Soup more'] : ['Soup more', theirs]);
      for (const d of stored()) expect(d.send).toMatchObject({ pantryOnly: true });
      localStorage.clear();
      sessionStorage.clear();
    }
  });

  const pantryNow = () => ({ pantryOnly: true as const, audienceAt: Date.now() + 1000 });
  const nsfw = () => (tool('.mono-more-btn'), el('more-nsfw').click());

  it('keeps Pantry only from another tab when the sensitive flag is set here', async () => {
    store({ id: 'n1', text: 'Soup' });
    const handle = await mount({ tab: 'notes' });
    store({ id: 'n1', text: 'Soup', send: { pantryOnly: true, audienceAt: 5 } });
    nsfw();
    handle.destroy();
    expect(stored()[0].send).toMatchObject({ pantryOnly: true, audienceAt: 5, sensitive: true });
  });

  it('goes by the last thing pressed, whatever was saved while it counted', async () => {
    store({ id: 'n1', text: 'Soup', send: { pantryOnly: true, audienceAt: 5 } });
    await mount({ tab: 'notes', live: true });
    countdown(true);
    tool('[title="Where this posts"]');
    el('relay-mode-all').click();
    await count();
    await vi.waitFor(() => expect(stored()[0].send?.pantryOnly).toBeUndefined()); // saved meanwhile
    if (!container.querySelector('[data-mono="relay-mode-pantry"]')) tool('[title="Where this posts"]');
    el('relay-mode-pantry').click();
    expect(el('cancel').hidden).toBe(true);
    await vi.waitFor(() => expect(stored()[0].send?.pantryOnly).toBe(true));
    countdown(false);
    el('post').click();
    await vi.waitFor(() => expect(h.posted).toHaveLength(1));
    expect(h.posted[0].mode).toBe('pantry');
  });

  it('asks to look again when it was made Pantry only elsewhere, before Post or while it counts', async () => {
    for (const counting of [false, true]) {
      h.posted.length = 0;
      store({ id: 'n1', text: 'Soup' });
      const handle = await mount({ tab: 'notes', live: true });
      countdown(counting);
      if (counting) await count();
      store({ id: 'n1', text: 'Soup', send: pantryNow() });
      el('post').click();
      await settle();
      expect(h.posted).toEqual([]);
      expect(el('err').textContent).toContain('press Post again');
      expect(chips()).toContain('Pantry only');
      countdown(false);
      el('post').click();
      await vi.waitFor(() => expect(h.posted).toHaveLength(1));
      expect(h.posted[0].mode).toBe('pantry');
      handle.destroy();
      localStorage.clear();
      sessionStorage.clear();
    }
  });

  it('is Pantry only for a note that an upload finishing after closing is the first to save', async () => {
    h.uploads.length = 0;
    const handle = await mount({ tab: 'notes' });
    tool('[title="Where this posts"]');
    el('relay-mode-pantry').click();
    choose(
      container.querySelector<HTMLInputElement>('input[type=file]')!,
      new File(['x'], 'clip.mp4', { type: 'video/mp4' })
    );
    await vi.waitFor(() => expect(h.uploads).toHaveLength(1));
    handle.destroy();
    h.uploads[0].done('https://cdn.example/clip.mp4');
    await vi.waitFor(() => expect(stored()[0]?.media).toHaveLength(1));
    expect(stored()[0].send).toMatchObject({ pantryOnly: true });
  });

  const toTab = (name: RegExp) =>
    [...container.querySelectorAll<HTMLButtonElement>('[role=tab]')].find((t) => name.test(t.textContent!))!.click();

  it('goes to a tab with no draft yet, and is still there on the way back', async () => {
    await mount({ tab: 'notes' });
    tool('[title="Where this posts"]');
    el('relay-mode-pantry').click();
    toTab(/poll/i);
    expect(chips()).toContain('Pantry only');
    tool('[title="Where this posts"]');
    el('relay-mode-all').click();
    toTab(/note/i);
    expect(chips()).toContain('Pantry only');
  });

  it('stays with an emptied note, and with a tab left for a draft from the list', async () => {
    store({ id: 'p1', kind: 'poll', text: 'Which?', poll: { options: ['a', 'b'], multiple: false } });
    await mount({ tab: 'notes', live: true });
    type('Soup');
    tool('[title="Where this posts"]');
    el('relay-mode-pantry').click();
    await vi.waitFor(() => expect(stored()).toHaveLength(2), 3000);
    type('');
    await vi.waitFor(() => expect(stored()).toHaveLength(1), 3000);
    toTab(/poll/i);
    expect(chips()).not.toContain('Pantry only');
    toTab(/note/i);
    expect(chips()).toContain('Pantry only');
    el('drafts').click();
    await settle();
    [...container.querySelectorAll<HTMLElement>('.compose-drafts-pane *')].find((n) => n.textContent === 'Which?')!.click();
    expect(editor().textContent).toBe('Which?');
    expect(chips()).not.toContain('Pantry only');
    toTab(/note/i);
    expect(chips()).toContain('Pantry only');
  });

  it('keeps the time picked in the calendar when a sync brings a draft in', async () => {
    const publishAt = Math.floor(Date.now() / 1000) + 86_400;
    h.onSync = async () => void store({ id: 'n9', text: 'From the phone' });
    await mount({ tab: 'notes', live: true, initialSchedulePreset: { publishAt, pickerAt: null } });
    await vi.waitFor(() => expect(stored()).toHaveLength(1));
    await settle();
    expect(el('post').textContent).toContain('Schedule');
    expect(editor().textContent).toBe('');
  });

  it('is each stored draft\'s own, in either tab', async () => {
    const poll = { options: ['a', 'b'], multiple: false };
    store(
      { id: 'n1', text: 'Soup', updatedAt: 9, send: { audienceAt: 5000, sensitive: true, sensitiveAt: 5 } },
      { id: 'p1', kind: 'poll', text: 'Which?', poll }
    );
    await mount({ tab: 'notes' });
    toTab(/poll/i);
    expect(editor().textContent).toBe('Which?');
    expect(chips()).not.toContain('Sensitive');
    // Pantry only from another device, chosen before the note was put back to all relays.
    const at = (id: string) => stored().find((d) => d.id === id)!;
    store({ ...at('n1') }, { ...at('p1'), send: { pantryOnly: true, audienceAt: 3000 } });
    toTab(/note/i);
    expect(chips()).toContain('Sensitive');
    toTab(/poll/i);
    expect(chips()).toContain('Pantry only');
    expect(at('n1').send).toMatchObject({ audienceAt: 5000 });
  });

  it('stops a note whose draft came back changed and Pantry only while it counts', async () => {
    store({ id: 'n1', text: 'Soup' });
    await mount({ tab: 'notes', live: true });
    countdown(true);
    type('Soup more'); // saved 600 ms from now, while it counts
    await count();
    store({
      id: 'n1', text: 'Soup, from the phone', send: { pantryOnly: true, audienceAt: 5 },
      relay: { d: 'n1', k: 1, at: 99, sum: 'x' }
    });
    await vi.waitFor(() => expect(stored()).toHaveLength(2), 3000);
    expect(stored().every((d) => d.send?.pantryOnly)).toBe(true);
    el('post').click();
    await settle();
    expect(h.posted).toEqual([]);
    expect(chips()).toContain('Pantry only');
  });

  it('stays Pantry only when a video finishes for an unsent post that was closed', async () => {
    h.uploads.length = 0;
    localStorage.setItem(draftKey(NOTE_DRAFT, h.pubkey), JSON.stringify({ content: 'Unsent', media: [] }));
    const handle = await mount({
      tab: 'notes',
      initialRestore: {
        poll: null, relayMode: 'pantry', sensitive: false, publishAt: 0, openPicker: false, rescheduling: null
      }
    });
    choose(
      container.querySelector<HTMLInputElement>('input[type=file]')!,
      new File(['x'], 'clip.mp4', { type: 'video/mp4' })
    );
    await vi.waitFor(() => expect(h.uploads).toHaveLength(1));
    handle.destroy();
    h.uploads[0].done('https://cdn.example/clip.mp4');
    await vi.waitFor(() => expect(stored().some((d) => d.media.length)).toBe(true));
    expect(stored().every((d) => d.send?.pantryOnly)).toBe(true);
  });

  it('does not bring back a time to post that was cleared here', async () => {
    const at = Math.floor(Date.now() / 1000) + 86_400;
    store({ id: 'n1', text: 'Later', send: { publishAt: at } });
    const handle = await mount({ tab: 'notes' });
    container.querySelector<HTMLButtonElement>('.mono-opt-chip-x')!.click();
    expect(el('post').textContent).not.toContain('Schedule');
    store({ id: 'n1', text: 'Later', send: { ...pantryNow(), publishAt: at } });
    handle.destroy();
    expect(stored()[0].send).toMatchObject({ pantryOnly: true });
    expect(stored()[0].send!.publishAt).toBeUndefined();
  });

  it('takes on Pantry only that a save finds in the stored draft', async () => {
    store({ id: 'n1', text: 'Soup' });
    const handle = await mount({ tab: 'notes' });
    type('Soup more');
    store({ id: 'n1', text: 'Soup', send: { pantryOnly: true, audienceAt: 5 } });
    handle.destroy();
    expect(stored()).toHaveLength(1);
    expect(stored()[0]).toMatchObject({ text: 'Soup more', send: { pantryOnly: true, audienceAt: 5 } });
  });

  it('counts no characters once the draft being written is deleted from the list', async () => {
    store({ id: 'n1', text: 'Just setting up' });
    const handle = await mount({ tab: 'notes' });
    expect(el('count').textContent).toBe('15');
    handle.showDrafts();
    const trash = () => container.querySelector<HTMLButtonElement>('.mono-draft-del')!;
    trash().click();
    trash().click();
    expect(stored()).toEqual([]);
    expect(el('count').textContent).toBe('0');
  });

  it('is not sent now because its time has passed, until that time is cleared', async () => {
    store({ id: 'n1', text: 'Late', send: { publishAt: 1000 } });
    await mount({ tab: 'notes', live: true });
    countdown(false);
    el('post').click();
    await vi.waitFor(() => expect(el('err').textContent).toContain('has passed'));
    expect(h.posted).toEqual([]);
    container.querySelector<HTMLButtonElement>('.mono-sched-clear')!.click();
    el('post').click();
    await vi.waitFor(() => expect(h.posted).toHaveLength(1));
  });

  it('keeps a reply sensitive', async () => {
    const parentEvent = { id: 'd'.repeat(64), pubkey: h.pubkey, kind: 1, content: 'Hi', tags: [] } as never;
    const first = await mount({ tab: 'notes', replyContext: { parentEvent } });
    type('Yum');
    tool('.mono-more-btn');
    el('more-nsfw').click();
    first.destroy();
    await mount({ tab: 'notes', replyContext: { parentEvent } });
    expect(chips()).toContain('Sensitive');
    deleteReplyDraft('d'.repeat(64));
  });

  it('stops counting when the note is changed, emptied, or sent another way', async () => {
    countdown(true);
    await mount({ tab: 'notes', live: true });
    for (const change of [() => type('Soup and'), () => type(''), () => (tool('.mono-more-btn'), el('more-nsfw').click())]) {
      type('Soup');
      await count();
      change();
      expect(el('cancel').hidden).toBe(true);
      expect(el('err').textContent).toContain('Not sent');
    }
    expect(h.posted).toEqual([]);
  });

  it('stops counting when the drafts list opens over it', async () => {
    countdown(true);
    await mount({ tab: 'notes', live: true });
    type('Soup');
    await count();
    el('drafts').click();
    expect(el('cancel').hidden).toBe(true);
    expect(h.posted).toEqual([]);
  });

  it('sends the note Post was pressed on, whatever a sync brings while it counts', async () => {
    for (const theirs of ['Another version', null]) {
      countdown(true);
      h.posted.length = 0;
      store({ id: 'n1', text: 'Soup', relay: { d: 'n1', k: 1, at: 1, sum: 'x' } });
      let end = () => {};
      h.onSync = () => new Promise<void>((done) => (end = done));
      const handle = await mount({ tab: 'notes', live: true });
      await count();
      if (theirs) store({ id: 'n1', text: theirs, relay: { d: 'n1', k: 1, at: 99, sum: 'y' } });
      else storeNotes({}, {}, h.pubkey);
      end();
      await settle();
      expect(editor().textContent).toBe('Soup');
      el('post').click(); // Post now
      await vi.waitFor(() => expect(h.posted).toHaveLength(1));
      expect(h.posted[0].content).toBe('Soup');
      handle.destroy();
      localStorage.clear();
      sessionStorage.clear();
    }
  });

  it('never sends an empty note', async () => {
    await mount({ tab: 'notes', live: true });
    el('post').disabled = false;
    el('post').click();
    await settle();
    expect(el('err').textContent).toBe('Write something first.');
    expect(h.posted).toEqual([]);
  });
});

describe('the expand button', () => {
  it('is there when the host can resize, and says which way it goes', async () => {
    container = document.createElement('div');
    document.body.replaceChildren(container);
    const asked: boolean[] = [];
    const handle = await mount({ tab: 'notes', inModal: true, onExpandedChange: (on) => asked.push(on) });
    const root = container.querySelector('.mono-root')!;
    const button = container.querySelector<HTMLButtonElement>('[data-mono="expand"]')!;
    expect(button.previousElementSibling).toBe(container.querySelector('[data-mono="drafts"]'));
    expect(button.nextElementSibling).toBe(container.querySelector('[data-mono="close"]'));
    expect([button.title, root.classList.contains('mono-expanded')]).toEqual(['Expand composer', false]);
    button.click();
    expect([button.title, root.classList.contains('mono-expanded')]).toEqual(['Shrink composer', true]);
    button.click();
    expect(asked).toEqual([true, false]);
    handle.destroy();
    await mount({ tab: 'notes' });
    expect(container.querySelector('[data-mono="expand"]')).toBeNull();
  });
});

describe('a signing app that never answers', () => {
  const realTimeout = globalThis.setTimeout;
  const el = (name: string) => container.querySelector<HTMLButtonElement>(`[data-mono="${name}"]`)!;
  const parentEvent = {
    id: 'd'.repeat(64), kind: 1, pubkey: 'b'.repeat(64), content: 'Soup?', tags: [],
    author: { pubkey: 'b'.repeat(64) }
  } as unknown as NDKEvent;
  const before = get(timerSettings);
  let answer: (sig: string) => void;
  let asked = 0;
  let sent: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    h.toasts.length = 0;
    h.posted.length = 0;
    h.scheduled.length = 0;
    h.signer = Promise.resolve();
    asked = 0;
    h.sign = () => (asked++, new Promise((done) => (answer = done)));
    sent = vi.spyOn(NDKEvent.prototype, 'publish').mockResolvedValue(new Set());
    userPublickey.set('');
    userPublickey.set(h.pubkey);
    container = document.createElement('div');
    document.body.replaceChildren(container);
  });
  afterEach(() => {
    vi.useRealTimers();
    h.sign = async () => 'f'.repeat(128);
    sent.mockRestore();
    timerSettings.set(before);
  });

  const ways: Array<[string, () => Promise<{ opts: MountOptions; text: () => string | null; kept: string }>]> = [
    ['a Read', async () => {
      const id = 'draft_silent';
      saveArticle({ ...createEmptyDraft(), id, title: 'Long', content: 'word '.repeat(60) }, false);
      currentDraftId.set(id);
      return { opts: { tab: 'reads' }, text: () => body().value.slice(0, 9), kept: 'word word' };
    }],
    ['a recipe', async () => {
      const id = saveRecipe({ ...recipe('Bread'), ...full }, undefined, false).draftId!;
      return {
        opts: { tab: 'recipes', initialRecipeDraftId: id },
        text: () => container.querySelector<HTMLInputElement>('.mono-lf-title')!.value, kept: 'Bread'
      };
    }],
    ['a reply', async () => ({
      opts: { tab: 'notes', replyContext: { parentEvent }, initialText: 'Yum' },
      text: () => container.querySelector('.compose-editor')!.textContent, kept: 'Yum'
    })],
    ['a note for only some relays', async () => {
      const draft = { id: 'n1', kind: 'note', text: 'For a few', media: [], poll: null, createdAt: 1, updatedAt: 9,
        send: { relays: ['wss://two.example'] } };
      storeNotes({ n1: draft as unknown as ComposerDraft }, {}, h.pubkey);
      return {
        opts: { tab: 'notes', initialComposerDraftId: 'n1' },
        text: () => container.querySelector('.compose-editor')!.textContent, kept: 'For a few'
      };
    }]
  ];
  for (const [what, prepare] of ways) it(`lets go of ${what} after a while, and sends nothing if it answers later`, async () => {
    const { opts, text, kept } = await prepare();
    const posting: boolean[] = [];
    const handle = await mount({ ...opts, live: true, onPostingChange: (on) => posting.push(on) });
    timerSettings.set({ ...before, postCountdownEnabled: false });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    if (opts.tab === 'notes') el('post').click();
    else await reviewAndPublish();
    // The composer loads a module first, which takes real time.
    for (let i = 0; i < 200 && !asked; i++) {
      await vi.advanceTimersByTimeAsync(10);
      await new Promise((done) => realTimeout(done, 5));
    }
    expect(asked).toBe(1);
    expect(posting.at(-1)).toBe(true);
    await vi.advanceTimersByTimeAsync(6000);
    expect(el('post').textContent).toContain('Waiting for signer');
    await vi.advanceTimersByTimeAsync(SIGNER_WAIT_MS);
    expect(posting.at(-1)).toBe(false);
    expect(container.textContent).toContain("Your signing app didn't answer");
    expect(el('post').disabled).toBe(false);
    expect(el('post').textContent).not.toContain('Waiting');
    // Still on the review, with everything kept behind it.
    if (opts.tab !== 'notes') el('review-back').click();
    expect(text()).toBe(kept);
    answer('f'.repeat(128));
    await vi.advanceTimersByTimeAsync(5000);
    expect(asked).toBe(1);
    expect(sent).not.toHaveBeenCalled();
    expect(h.posted).toEqual([]);
    handle.destroy();
  });

  it('leaves a page that stays open ready for the next note once the first is saved', async () => {
    let first = () => {};
    let second = () => {};
    h.queueWaits.push(new Promise<void>((done) => (first = done)), new Promise<void>((done) => (second = done)));
    const editor = () => container.querySelector<HTMLElement>('.compose-editor')!;
    const page = () => container.querySelector<HTMLElement>('.compose-page')!;
    const type = (value: string) => {
      editor().textContent = value;
      editor().dispatchEvent(new Event('input', { bubbles: true }));
    };
    const handle = await mount({ tab: 'notes', live: true });
    timerSettings.set({ ...before, postCountdownEnabled: false });
    type('One');
    el('post').click();
    await vi.waitFor(() => expect(h.posted).toHaveLength(1));
    expect(page().inert).toBe(false);
    expect(editor().textContent).toBe('');
    type('Two');
    expect(el('post').disabled).toBe(false);
    let ready = () => {};
    h.signer = new Promise<void>((done) => (ready = done));
    el('post').click();
    await vi.waitFor(() => expect(page().inert).toBe(true));
    first();
    await vi.waitFor(() => expect(h.toasts).toHaveLength(1));
    await new Promise((done) => setTimeout(done, 20));
    // The first one finishing doesn't unlock the second.
    expect(page().inert).toBe(true);
    expect(editor().textContent).toBe('Two');
    ready();
    await vi.waitFor(() => expect(h.posted.map((p: { content: string }) => p.content)).toEqual(['One', 'Two']));
    second();
    await vi.waitFor(() => expect(h.toasts).toHaveLength(2));
    handle.destroy();
  });

  it('sends one that is answered in time, once', async () => {
    const { opts } = await ways[1][1]();
    await mount({ ...opts, live: true });
    await reviewAndPublish();
    await vi.waitFor(() => expect(asked).toBe(1));
    answer('f'.repeat(128));
    await vi.waitFor(() => expect(h.posted).toHaveLength(1));
    expect(asked).toBe(1);
  });
});

describe('a reply to a post its author marked sensitive', () => {
  const post = (id: string, over: object = {}) =>
    ({
      id: id.repeat(64),
      pubkey: h.pubkey,
      kind: 1,
      content: 'Secret words https://cdn.example/covered.jpg',
      tags: [['content-warning', '']],
      ...over
    }) as never;
  const card = () => container.querySelector<HTMLElement>('.mono-reply-target')!;

  beforeEach(() => {
    localStorage.clear();
    userPublickey.set('');
    userPublickey.set(h.pubkey);
    container = document.createElement('div');
    document.body.replaceChildren(container);
  });

  it('shows a label instead of its words and pictures', async () => {
    const handle = await mount({ tab: 'notes', replyContext: { parentEvent: post('1') } });
    expect(card().textContent).toContain('Sensitive content');
    expect(card().innerHTML).not.toMatch(/Secret|covered\.jpg/);
    handle.destroy();
  });

  it("shows a label instead of an article's title", async () => {
    const tags = [['content-warning', ''], ['title', 'Secret title']];
    const handle = await mount({ tab: 'notes', replyContext: { parentEvent: post('2', { kind: 30023, tags }) } });
    expect(card().textContent).toContain('Sensitive content');
    expect(card().innerHTML).not.toContain('Secret');
    handle.destroy();
  });

  it('shows the post once the reader has opened it', async () => {
    revealPost('3'.repeat(64));
    const handle = await mount({ tab: 'notes', replyContext: { parentEvent: post('3') } });
    expect(card().textContent).toContain('Secret words');
    handle.destroy();
  });
});
