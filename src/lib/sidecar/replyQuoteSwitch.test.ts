// @vitest-environment jsdom
/** "Quote instead" and "Reply instead", in the real composer inside its real modal. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get, readable, writable } from 'svelte/store';

type Post = { id: string; pubkey: string; kind: number; tags: string[][]; content: string; created_at: number };
const h = vi.hoisted(() => ({
  pubkey: 'a'.repeat(64),
  /** What the relays have. */
  relays: new Map<string, unknown>(),
  toasts: [] as Array<[string, string]>,
  notes: [] as Array<{ kind: number; content: string; tags: string[][] }>,
  covered: false,
  uploads: [] as Array<(url: string) => void>
}));
vi.hoisted(() => {
  globalThis.WebSocket = class extends EventTarget {
    readyState = 0;
    close() {}
    send() {}
  } as never;
});

vi.mock('$app/stores', () => ({ page: readable({ url: new URL('https://zap.cooking/') }) }));
vi.mock('$lib/auth/requireAuth', () => ({ requireAuth: vi.fn() }));
vi.mock('$lib/nostr', () => ({
  ndk: writable({
    fetchEvent: async () => null,
    fetchEvents: async () => new Set(),
    signer: { user: async () => ({ pubkey: h.pubkey }), sign: async () => 'f'.repeat(128) },
    assertSigner: () => {},
    getUser: (who: { pubkey: string }) => ({ ...who, fetchProfile: async () => null }),
    debug: { extend: () => () => {} },
    pool: { relays: new Map() },
    subManager: { seenEvents: new Map() }
  }),
  ndkReady: Promise.resolve(),
  userPublickey: writable(''),
  getCurrentRelays: () => ['wss://one.example', 'wss://two.example'],
  PANTRY_RELAY_URL: 'wss://pantry.example'
}));
vi.mock('$lib/nip37DraftService', () => ({
  fetchRemoteDraftSet: async () => ({ drafts: [], foreignIds: [], complete: true }),
  findDraftCopies: async () => new Map(),
  resumeDraftUploads: vi.fn(),
  publishDraftDebounced: vi.fn(),
  publishDraft: async () => true,
  publishArticleDraftDebounced: vi.fn(),
  publishArticleDraft: async () => true,
  findRemoteDrafts: async () => [],
  deleteDraftRemote: async () => 1,
  isDraftSyncAvailable: () => false,
  cancelPendingPublish: vi.fn()
}));
vi.mock('$lib/publishQueue', () => ({
  publishQueue: {
    onRecipeGaveUp: () => () => {},
    publishWithRetry: async (event: { kind: number; content: string; tags: string[][] }) => {
      h.notes.push({ kind: event.kind, content: event.content, tags: event.tags });
      return { success: true };
    }
  },
  unsentItems: writable([])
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
vi.mock('$lib/composerDraftsIO', () => ({
  composerDraftSync: () => ({ sync: async () => ({ failed: 0 }), save: async () => ({ failed: 0, saved: true }) })
}));
vi.mock('$lib/toast', () => ({ showToast: (kind: string, words: string) => h.toasts.push([kind, words]) }));
vi.mock('$lib/authManager', () => ({ getAuthManager: () => ({ ensureNip46SignerReady: async () => {} }) }));
vi.mock('./cleanComposerMedia', () => ({
  cleanComposerMediaFile: async (file: File) => file,
  wrapComposerWithMediaCleaner: (composer: Record<string, unknown>) => {
    composer.uploadMedia = () => new Promise((done) => h.uploads.push(done));
    return composer;
  }
}));
vi.mock('./host', async () => {
  const { nip19 } = await import('nostr-tools');
  return {
    applyAvatar: vi.fn(),
    dryRunRequested: () => false,
    routeGifSearchThroughApp: () => () => {},
    composerPool: () => ({ querySync: async () => [], publish: () => [], close: vi.fn() }),
    buildSidecarDeps: () => ({
      activePubkey: () => h.pubkey,
      NT: { nip19 },
      getProfile: () => null,
      cachedProfile: () => null,
      applyAvatar: vi.fn(),
      shortNpub: (npub: string) => npub.slice(0, 12),
      fetchPreviewProfile: async () => null,
      relayUrls: () => ['wss://one.example'],
      eventForCard: (ev: Post) => (h.covered ? { ...ev, id: 'e'.repeat(64), content: 'Sensitive', tags: [] } : ev),
      poolGet: async (_relays: string[], filter: { ids?: string[] }) => h.relays.get(filter.ids?.[0] ?? '') ?? null,
      poolQuerySync: async (_relays: string[], filter: { ids?: string[] }) =>
        [h.relays.get(filter.ids?.[0] ?? '')].filter(Boolean),
      call: async () => ({})
    })
  };
});

import { NDKEvent } from '@nostr-dev-kit/ndk';
import { nip19 } from 'nostr-tools';
import MonoComposerModal from '../../components/MonoComposerModal.svelte';
import { mountMonoComposer } from './mount';
import { ndk, userPublickey } from '$lib/nostr';
import {
  closeMonoComposer,
  monoComposerTab,
  monoSwitch,
  openMonoComposer,
  openMonoNoteDraft,
  openMonoReply,
  openMonoRestored,
  openMonoWithQuote,
  type MonoReplyContext
} from '$lib/monoComposerStore';
import { loadBlanks, loadDrafts, storeDrafts, useDraftScope, type ComposerDraft } from '$lib/composerDrafts';
import {
  beginReplyPublish,
  clearReplyDrafts,
  endReplyPublish,
  getReplyDraft,
  replyDraftsStore,
  saveReplyDraft
} from '$lib/replyDraftStore';
import { eventRef } from '$lib/utils/eventUrl';
import { timerSettings } from '$lib/timerSettings';

(window as unknown as Record<string, unknown>).SidecarI18n = {
  t: (k: string, v?: Record<string, unknown>) => k.replace(/\{\{(\w+)\}\}/g, (_m, name) => String(v?.[name])),
  tn: (k: string) => k,
  fill: (s: string) => [s],
  fmtDate: () => 'a while ago'
};
window.matchMedia ??= (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as never;
Element.prototype.animate ??= vi.fn(() => ({ cancel() {}, finished: Promise.resolve() })) as never;

const hex = (c: string) => c.repeat(64).slice(0, 64);
const OTHER = hex('b');
let n = 0;
const post = (more: Partial<Post> = {}): Post => ({
  id: (++n).toString(16).padStart(64, '0'),
  pubkey: OTHER,
  kind: 1,
  tags: [],
  content: 'Soup tonight',
  created_at: 1_700_000_000,
  ...more
});
const ndkEvent = (p: Post) => new NDKEvent(get(ndk), p);
/** A comment under a recipe. */
const recipeComment = () => {
  const recipe = `30023:${OTHER}:stew`;
  return post({ kind: 1111, tags: [['A', recipe], ['K', '30023'], ['P', OTHER], ['a', recipe], ['k', '30023'], ['p', OTHER]] });
};

let modal: MonoComposerModal;
const $ = <T extends HTMLElement = HTMLElement>(css: string) => document.querySelector<T>(css);
const editor = () => $('.compose-editor') ?? $('[contenteditable]')!;
const type = (words: string) => {
  editor().textContent = words;
  editor().dispatchEvent(new Event('input', { bubbles: true }));
};
const root = () => $('.mono-no-switch');
/** The link on screen, or null where there is none to press. */
const link = () => {
  const btn = $<HTMLButtonElement>('.mode-switch-btn');
  return btn && !root() ? btn : null;
};
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));
async function shows(words: 'Quote instead' | 'Reply instead') {
  await vi.waitFor(() => expect(link()?.textContent).toBe(words));
}
async function press(then: 'Quote instead' | 'Reply instead') {
  link()!.click();
  await shows(then);
}
const drafts = () => Object.values(loadDrafts(h.pubkey));
const replies = () => get(replyDraftsStore);
const thumbs = () => document.querySelectorAll('.compose-thumb').length;
const sensitive = () => drafts()[0]?.send?.sensitive ?? replies()[0]?.send?.sensitive;
async function publish() {
  await vi.waitFor(() => expect($<HTMLButtonElement>('[data-mono="post"]')!.disabled).toBe(false));
  timerSettings.set({ ...get(timerSettings), postCountdownEnabled: false });
  $<HTMLButtonElement>('[data-mono="post"]')!.click();
  await vi.waitFor(() => expect(get(monoComposerTab), $('[data-mono="err"]')?.textContent ?? '').toBeNull(), 3000);
}
const saved = (id: string, text: string, more: Partial<ComposerDraft> = {}): ComposerDraft => ({
  id, kind: 'note', text, media: [], poll: null, createdAt: 1000, updatedAt: 1000, ...more
});
const store = (...list: ComposerDraft[]) => storeDrafts(Object.fromEntries(list.map((d) => [d.id, d])), {}, h.pubkey);

/** Replies as they are published. */
let sent: NDKEvent[] = [];

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  clearReplyDrafts();
  h.relays.clear();
  h.toasts.length = h.notes.length = h.uploads.length = 0;
  h.covered = false;
  sent = [];
  userPublickey.set('');
  userPublickey.set(h.pubkey);
  useDraftScope(h.pubkey);
  vi.spyOn(NDKEvent.prototype, 'sign').mockImplementation(async function (this: NDKEvent) {
    this.pubkey = h.pubkey;
    this.id = hex('d');
    return (this.sig = 'f'.repeat(128));
  });
  vi.spyOn(NDKEvent.prototype, 'publish').mockImplementation(async function (this: NDKEvent) {
    sent.push(this);
    return new Set() as never;
  });
  modal = new MonoComposerModal({ target: document.body });
});
afterEach(async () => {
  closeMonoComposer();
  await settle(0);
  modal.$destroy();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe('a reply made a quote, and back', () => {
  for (const kind of [1, 1111]) {
    it(`keeps the words, the pictures and the warning both ways, for a kind ${kind}`, async () => {
      const target = kind === 1 ? post() : recipeComment();
      const media = [
        { url: 'https://cdn.example/a.jpg', alt: 'A bowl', dim: '10x20' },
        { url: '', localId: 'not-uploaded', alt: 'A spoon', name: 's.jpg', mime: 'image/jpeg', sourceUrl: 'https://cdn.example/s.jpg' }
      ];
      saveReplyDraft(target.id, h.pubkey, { text: 'Mine too', media: media as never, poll: null, send: { sensitive: true } });
      openMonoReply({ parentEvent: ndkEvent(target) });
      await shows('Quote instead');
      expect(thumbs()).toBe(2);

      await press('Reply instead');
      expect(editor().textContent).toBe('Mine too');
      expect(thumbs()).toBe(2);
      expect($('.quote-block')!.textContent).toContain('Soup tonight');
      expect(replies()).toHaveLength(0);
      expect(drafts()).toHaveLength(1);
      expect(drafts()[0].media).toEqual([
        media[0],
        media[1],
        { quote: `nostr:${eventRef(ndkEvent(target))}` }
      ]);
      expect(sensitive()).toBe(true);
      const { data } = nip19.decode(drafts()[0].media[2].quote!.slice(6)) as { data: { author: string } };
      expect(data.author).toBe(OTHER);

      await press('Quote instead');
      expect(editor().textContent).toBe('Mine too');
      expect(drafts()).toHaveLength(0);
      expect(loadBlanks(h.pubkey)).toEqual({});
      expect(replies()).toHaveLength(1);
      expect(replies()[0]).toMatchObject({ targetId: target.id, text: 'Mine too', send: { sensitive: true } });
      expect(replies()[0].media).toEqual(media);

      closeMonoComposer();
      await settle();
      expect([drafts().length, replies().length]).toEqual([0, 1]);
      expect(h.toasts).toEqual([]);
    });
  }

  it('moves what was just typed, before it was ever saved', async () => {
    const target = post();
    openMonoReply({ parentEvent: ndkEvent(target) });
    await shows('Quote instead');
    type('Just typed');
    await press('Reply instead');
    expect(editor().textContent).toBe('Just typed');
    type('Changed since');
    await press('Quote instead');
    expect(editor().textContent).toBe('Changed since');
    closeMonoComposer();
    await settle(700);
    expect([drafts().length, replies().map((r) => r.text)]).toEqual([0, ['Changed since']]);
  });

  it('leaves no draft behind when nothing was written', async () => {
    openMonoReply({ parentEvent: ndkEvent(post()) });
    await shows('Quote instead');
    await press('Reply instead');
    await press('Quote instead');
    await press('Reply instead');
    closeMonoComposer();
    await settle();
    expect([drafts(), replies(), loadBlanks(h.pubkey)]).toEqual([[], [], {}]);
    expect(h.toasts).toEqual([]);
  });

  it('keeps a warning chosen before anything was written', async () => {
    const target = post();
    openMonoReply({ parentEvent: ndkEvent(target) });
    await shows('Quote instead');
    $('.mono-more-btn')!.click();
    $('[data-mono="more-nsfw"]')!.click();
    await press('Reply instead');
    type('Careful');
    await publish();
    expect(h.notes[0].tags.some((t: string[]) => t[0] === 'content-warning')).toBe(true);
  });

  it('blanks the relay copy of a note that became a reply', async () => {
    const target = post();
    const quote = `nostr:${eventRef(ndkEvent(target))}`;
    h.relays.set(target.id, target);
    store(saved('n1', 'Synced', { media: [{ quote }], relay: { d: 'n1', k: 1, at: 5, sum: 'x' } }));
    openMonoNoteDraft('n1');
    await shows('Reply instead');
    await press('Quote instead');
    expect(drafts()).toEqual([]);
    expect(Object.keys(loadBlanks(h.pubkey))).toEqual(['n1']);
    expect(replies()[0].text).toBe('Synced');
  });

  it('puts a reply already saved for the post in Saved drafts, as a quote', async () => {
    const target = post();
    saveReplyDraft(target.id, h.pubkey, { text: 'The older reply', media: [{ url: 'https://cdn.example/o.jpg' }], poll: null });
    openMonoWithQuote(eventRef(ndkEvent(target)), ndkEvent(target));
    await shows('Reply instead');
    type('The newer words');
    await press('Quote instead');
    expect(editor().textContent).toBe('The newer words');
    expect(h.toasts).toEqual([['info', 'Your draft is in Saved drafts.']]);
    expect(drafts()).toHaveLength(1);
    expect(drafts()[0].text).toBe('The older reply');
    expect(drafts()[0].media).toEqual([
      { url: 'https://cdn.example/o.jpg' },
      { quote: `nostr:${eventRef(ndkEvent(target))}` }
    ]);
  });

  it('puts one there too when another tab saved it since', async () => {
    const target = post();
    openMonoWithQuote(eventRef(ndkEvent(target)), ndkEvent(target));
    await shows('Reply instead');
    type('From this tab');
    const theirs = { targetId: target.id, pubkey: h.pubkey, text: 'From the other tab', media: [], poll: null, preview: '', savedAt: Date.now() };
    localStorage.setItem('zapcooking_reply_drafts', JSON.stringify({ [target.id]: theirs }));
    await press('Quote instead');
    expect(replies().map((r) => r.text)).toEqual(['From this tab']);
    expect(drafts().map((d) => d.text)).toEqual(['From the other tab']);
    expect(h.toasts).toEqual([['info', 'Your draft is in Saved drafts.']]);
  });

  it('opens the reply already saved for the post when the quote has no words of its own', async () => {
    const target = post();
    saveReplyDraft(target.id, h.pubkey, { text: 'The older reply', media: [], poll: null });
    openMonoWithQuote(eventRef(ndkEvent(target)), ndkEvent(target));
    await shows('Reply instead');
    await press('Quote instead');
    expect(editor().textContent).toBe('The older reply');
    expect([drafts().length, replies().length, h.toasts.length]).toEqual([0, 1, 0]);
  });

  it('leaves another draft in progress alone', async () => {
    store(saved('n1', 'Another note'));
    openMonoReply({ parentEvent: ndkEvent(post()) });
    await shows('Quote instead');
    type('Mine');
    await press('Reply instead');
    expect(editor().textContent).toBe('Mine');
    expect(drafts().map((d) => d.text).sort()).toEqual(['Another note', 'Mine']);
  });

  it('changes nothing when the draft cannot be saved', async () => {
    const target = post();
    openMonoWithQuote(eventRef(ndkEvent(target)), ndkEvent(target));
    await shows('Reply instead');
    type('Precious');
    await vi.waitFor(() => expect(drafts()).toHaveLength(1));
    const write = Storage.prototype.setItem;
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
      if (/reply/i.test(k)) throw new Error('full');
      write.call(this, k, v);
    });
    link()!.click();
    await vi.waitFor(() => expect(h.toasts).toHaveLength(1));
    full.mockRestore();
    expect(h.toasts[0][0]).toBe('error');
    expect(editor().textContent).toBe('Precious');
    expect(link()!.textContent).toBe('Reply instead');
    expect(drafts().map((d) => d.text)).toEqual(['Precious']);
    expect(getReplyDraft(target.id, h.pubkey)).toBeNull();
  });

  it('waits for a reply to the same post that is still going out', async () => {
    const target = post();
    beginReplyPublish(target.id);
    try {
      openMonoWithQuote(eventRef(ndkEvent(target)), ndkEvent(target));
      await shows('Reply instead');
      type('Second thoughts');
      link()!.click();
      await settle();
      expect(h.toasts[0]?.[1]).toContain('still being sent');
      expect(editor().textContent).toBe('Second thoughts');
    } finally {
      endReplyPublish(target.id);
    }
  });
});

describe('what else is going on with the draft', () => {
  const quoting = async (target: Post) => {
    openMonoWithQuote(eventRef(ndkEvent(target)), ndkEvent(target));
    await shows('Reply instead');
  };
  const quoteOf = (target: Post) => ({ quote: `nostr:${eventRef(ndkEvent(target))}` });
  const attachVideo = async () => {
    const input = $<HTMLInputElement>('input[type=file]')!;
    Object.defineProperty(input, 'files', { configurable: true, value: [new File(['x'], 'c.mp4', { type: 'video/mp4' })] });
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(h.uploads).toHaveLength(1));
  };

  it('leaves words a stopped reply gave back since', async () => {
    const target = post();
    openMonoReply({ parentEvent: ndkEvent(target) });
    await shows('Quote instead');
    saveReplyDraft(target.id, h.pubkey, { text: 'Given back', media: [], poll: null });
    await press('Reply instead');
    expect(replies().map((r) => r.text)).toEqual(['Given back']);
    await press('Quote instead');
    expect(editor().textContent).toBe('Given back');
  });

  it('shows what another tab changed before it moves anything', async () => {
    const target = post();
    h.relays.set(target.id, target);
    store(saved('n1', 'Old words', { media: [quoteOf(target)] }));
    openMonoNoteDraft('n1');
    await shows('Reply instead');
    store(saved('n1', 'Newer words', { media: [quoteOf(target)], updatedAt: 2000 }));
    link()!.click();
    await vi.waitFor(() => expect(editor().textContent).toBe('Newer words'));
    expect(h.toasts[0][1]).toContain('changed on another device or tab');
    expect([drafts().length, replies().length]).toEqual([1, 0]);
    await shows('Reply instead');
    await press('Quote instead');
    expect(replies().map((r) => r.text)).toEqual(['Newer words']);
  });

  it('shows them too after something was typed and saved here', async () => {
    const target = post();
    h.relays.set(target.id, target);
    store(saved('n1', 'Old words', { media: [quoteOf(target)] }));
    openMonoNoteDraft('n1');
    await shows('Reply instead');
    type('Typed here');
    await vi.waitFor(() => expect(drafts()[0].text).toBe('Typed here'), 3000);
    store({ ...drafts()[0], text: 'Typed here, and more there' });
    link()!.click();
    await vi.waitFor(() => expect(editor().textContent).toBe('Typed here, and more there'));
    expect([drafts().length, replies().length]).toEqual([1, 0]);
  });

  it('keeps both versions when what is on screen is not saved yet', async () => {
    const target = post();
    h.relays.set(target.id, target);
    store(saved('n1', 'Old words', { media: [quoteOf(target)] }));
    openMonoNoteDraft('n1');
    await shows('Reply instead');
    type('Typed here');
    store(saved('n1', 'Typed there', { media: [quoteOf(target)], updatedAt: 2000 }));
    await press('Quote instead');
    expect(editor().textContent).toBe('Typed here');
    expect(drafts().map((d) => d.text)).toEqual(['Typed there']);
    expect(replies().map((r) => r.text)).toEqual(['Typed here']);
  });

  it('stays a note when another tab gave it a time to post', async () => {
    const target = post();
    h.relays.set(target.id, target);
    store(saved('n1', 'Same words', { media: [quoteOf(target)] }));
    openMonoNoteDraft('n1');
    await shows('Reply instead');
    const publishAt = Math.floor(Date.now() / 1000) + 9000;
    store(saved('n1', 'Same words', { media: [quoteOf(target)], send: { publishAt } }));
    link()!.click();
    await vi.waitFor(() => expect(link()).toBeNull());
    expect([drafts()[0].send?.publishAt, replies().length]).toEqual([publishAt, 0]);
  });

  it('keeps words that could not be saved', async () => {
    const target = post();
    h.relays.set(target.id, target);
    store(saved('n1', 'Old words', { media: [quoteOf(target)] }));
    openMonoNoteDraft('n1');
    await shows('Reply instead');
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('full');
    });
    type('Never saved');
    await vi.waitFor(() => expect(document.body.textContent).toContain('Could not save'), 3000);
    link()!.click();
    await vi.waitFor(() => expect(h.toasts.at(-1)?.[1]).toContain('nothing was changed'));
    full.mockRestore();
    expect(editor().textContent).toBe('Never saved');
    expect([drafts().map((d) => d.text), replies()]).toEqual([['Old words'], []]);
    await press('Quote instead');
    expect(replies().map((r) => r.text)).toEqual(['Never saved']);
  });

  it('stays Pantry only when the editor shows the words a little differently', async () => {
    const target = post();
    h.relays.set(target.id, target);
    const text = 'Two\u00a0words';
    store(saved('n1', text, { media: [quoteOf(target)] }));
    openMonoNoteDraft('n1');
    await shows('Reply instead');
    store(saved('n1', text, { media: [quoteOf(target)], send: { pantryOnly: true, audienceAt: 9 } }));
    link()!.click();
    await vi.waitFor(() => expect(link()).toBeNull());
    expect(replies()).toEqual([]);
    expect(drafts().map((d) => d.send?.pantryOnly)).toEqual([true]);
  });

  it('stays a note when another tab made it Pantry only', async () => {
    const target = post();
    h.relays.set(target.id, target);
    store(saved('n1', 'Same words', { media: [quoteOf(target)] }));
    openMonoNoteDraft('n1');
    await shows('Reply instead');
    store(saved('n1', 'Same words', { media: [quoteOf(target)], send: { pantryOnly: true, audienceAt: 9 } }));
    link()!.click();
    await vi.waitFor(() => expect(link()).toBeNull());
    expect(replies()).toEqual([]);
    expect(drafts()[0].send).toMatchObject({ pantryOnly: true });
  });

  it('waits for an upload started before the composer was closed', async () => {
    const target = post();
    openMonoReply({ parentEvent: ndkEvent(target) });
    await shows('Quote instead');
    type('With a video');
    await attachVideo();
    closeMonoComposer();
    await settle();
    openMonoReply({ parentEvent: ndkEvent(target) });
    await vi.waitFor(() => expect(editor()?.textContent).toBe('With a video'));
    await settle();
    expect(link()).toBeNull();
    h.uploads[0]('https://cdn.example/c.mp4');
    await vi.waitFor(() => expect(link()).not.toBeNull(), 9000);
    await press('Reply instead');
    expect(drafts()[0].media[0].url).toBe('https://cdn.example/c.mp4');
  }, 15000);

  it('does not set aside a saved reply whose upload is on its way', async () => {
    const target = post();
    openMonoReply({ parentEvent: ndkEvent(target) });
    await shows('Quote instead');
    type('With a video');
    await attachVideo();
    closeMonoComposer();
    await settle();
    h.toasts.length = 0;
    await quoting(target);
    type('A quote');
    link()!.click();
    await vi.waitFor(() => expect(h.toasts[0]?.[1]).toContain('still uploading'));
    expect(replies().map((r) => r.text)).toEqual(['With a video']);
    h.uploads[0]('https://cdn.example/c.mp4');
    await vi.waitFor(() => expect(replies()[0].media[0]?.url).toBe('https://cdn.example/c.mp4'), 9000);
  }, 15000);

  it('loses its link at once when a relay is taken out, and has it again', async () => {
    await quoting(post());
    type('Hi');
    $('[title="Where this posts"]')!.click();
    const last = () => $('.mono-relay-item:last-child input')!;
    last().click();
    expect(link()).toBeNull();
    last().click();
    expect(link()).not.toBeNull();
  });

  it("puts another account's saved reply to the post in that account's Saved drafts", async () => {
    const target = post();
    const them = hex('7');
    saveReplyDraft(target.id, them, { text: 'Theirs', media: [], poll: null });
    await quoting(target);
    type('Mine');
    await press('Quote instead');
    expect(replies().map((r) => [r.pubkey, r.text])).toEqual([[h.pubkey, 'Mine']]);
    expect(Object.values(loadDrafts(them)).map((d) => d.text)).toEqual(['Theirs']);
    expect([drafts().length, h.toasts.length]).toEqual([0, 0]);
  });

  it('keeps the proof of work chosen for this post', async () => {
    openMonoReply({ parentEvent: ndkEvent(post()) });
    await shows('Quote instead');
    type('Hi');
    const chip = () => $('.mono-opt-chips')!.textContent;
    expect(chip()).not.toContain('PoW');
    $('.mono-more-btn')!.click();
    $('[data-mono="more-pow"]')!.click();
    expect(chip()).toContain('PoW 16b');
    await press('Reply instead');
    expect(chip()).toContain('PoW 16b');
    await press('Quote instead');
    expect(chip()).toContain('PoW 16b');
  });
});

describe('what goes out', () => {
  const e = (tags: string[][]) => tags.filter((t) => t[0] === 'e').map((t) => [t[1], t[3]]);

  it('quotes with a q tag and no reply tags', async () => {
    const target = post();
    openMonoReply({ parentEvent: ndkEvent(target) });
    await shows('Quote instead');
    type('Look at this');
    await press('Reply instead');
    await publish();
    expect(sent).toHaveLength(0);
    const [note] = h.notes;
    expect(note.kind).toBe(1);
    expect(note.content).toContain('Look at this');
    expect(note.content).toContain('nostr:nevent1');
    expect(note.tags.filter((t: string[]) => t[0] === 'q').map((t: string[]) => t[1])).toEqual([target.id]);
    expect(note.tags.filter((t: string[]) => /^[eEaA]$/.test(t[0]))).toEqual([]);
    expect([drafts().length, replies().length]).toEqual([0, 0]);
  });

  it('goes back to the reply it was, with its thread and what waits for it', async () => {
    const [start, middle] = [post(), post()];
    const onPosted = vi.fn();
    const context: MonoReplyContext = { parentEvent: ndkEvent(start), replyTo: ndkEvent(middle), onPosted };
    openMonoReply(context);
    await shows('Quote instead');
    type('Deep in it');
    await press('Reply instead');
    await press('Quote instead');
    await publish();
    expect(e(sent[0].tags)).toEqual([[start.id, 'root'], [middle.id, 'reply']]);
    expect(sent[0].tags.some((t: string[]) => t[0] === 'q')).toBe(false);
    expect(sent[0].content).toBe('Deep in it');
    expect(onPosted).toHaveBeenCalledTimes(1);
    expect(h.notes).toHaveLength(0);
  });

  const quoted = async (target: Post) => {
    openMonoWithQuote(eventRef(ndkEvent(target)), ndkEvent(target));
    await shows('Reply instead');
    type('An answer');
    await press('Quote instead');
    await publish();
    return sent[0];
  };

  it('answers a post that starts a thread', async () => {
    const target = post();
    const reply = await quoted(target);
    expect(reply.kind).toBe(1);
    expect(e(reply.tags)).toEqual([[target.id, 'root']]);
  });

  it('answers a post mid-thread, under the root it marks', async () => {
    const target = post({ tags: [['e', hex('1'), '', 'root', OTHER], ['e', hex('2'), '', 'reply']] });
    expect(e((await quoted(target)).tags)).toEqual([[hex('1'), 'root'], [target.id, 'reply']]);
  });

  it('answers an old post that marks no root, under the one it means', async () => {
    const start = post({ pubkey: hex('9') });
    h.relays.set(start.id, start);
    const target = post({ tags: [['e', start.id], ['e', hex('2')]] });
    const reply = await quoted(target);
    expect(e(reply.tags)).toEqual([[start.id, 'root'], [target.id, 'reply']]);
    expect(reply.tags.filter((t: string[]) => t[0] === 'p').map((t: string[]) => t[1])).toEqual([hex('9'), OTHER]);
  });

  it('stays a quote when the start of the thread cannot be loaded', async () => {
    const target = post({ tags: [['e', hex('7')], ['e', hex('2')]] });
    openMonoWithQuote(eventRef(ndkEvent(target)), ndkEvent(target));
    await shows('Reply instead');
    type('An answer');
    link()!.click();
    await vi.waitFor(() => expect(h.toasts).toHaveLength(1));
    expect(h.toasts[0][1]).toContain('Could not load the start of this thread');
    expect([link()!.textContent, editor().textContent, replies().length]).toEqual(['Reply instead', 'An answer', 0]);
  });

  it('answers a comment under a recipe as a comment there', async () => {
    const target = recipeComment();
    const reply = await quoted(target);
    expect(reply.kind).toBe(1111);
    expect(reply.tags.find((t: string[]) => t[0] === 'A')?.[1]).toBe(`30023:${OTHER}:stew`);
    expect(reply.tags.find((t: string[]) => t[0] === 'e')?.[1]).toBe(target.id);
  });

  it('shows a sensitive post handed in as its label, and answers the post', async () => {
    h.covered = true;
    const target = post();
    openMonoWithQuote(eventRef(ndkEvent(target)), ndkEvent(target));
    await shows('Reply instead');
    expect($('.quote-block')!.textContent).toContain('Sensitive');
    expect($('.quote-block')!.textContent).not.toContain('Soup');
    type('An answer');
    await press('Quote instead');
    await publish();
    expect(e(sent[0].tags)).toEqual([[target.id, 'root']]);
  });

  it('answers the post itself when it is shown as sensitive', async () => {
    h.covered = true;
    const target = post();
    h.relays.set(target.id, target);
    store(saved('n1', 'Careful', { media: [{ quote: `nostr:${eventRef(ndkEvent(target))}` }] }));
    openMonoNoteDraft('n1');
    await shows('Reply instead');
    await vi.waitFor(() => expect($('.quote-block')!.textContent).toContain('Sensitive'));
    await press('Quote instead');
    await publish();
    expect(e(sent[0].tags)).toEqual([[target.id, 'root']]);
  });
});

describe('where there is no link', () => {
  const quoteOf = (p: Post) => ({ quote: `nostr:${eventRef(ndkEvent(p))}` });
  const none = async () => {
    await vi.waitFor(() => expect($('[data-mono="post"]')).not.toBeNull());
    await settle();
    expect(link()).toBeNull();
  };

  it('a reply that also quotes another post, until that quote is gone', async () => {
    const other = post({ content: 'Another post' });
    h.relays.set(other.id, other);
    openMonoReply({ parentEvent: ndkEvent(post()) });
    await shows('Quote instead');
    const paste = new Event('paste', { bubbles: true, cancelable: true }) as unknown as { clipboardData: unknown };
    paste.clipboardData = { getData: (as: string) => (as === 'text/plain' ? quoteOf(other).quote : ''), files: [], items: [], types: ['text/plain'] };
    editor().dispatchEvent(paste as unknown as Event);
    await vi.waitFor(() => expect($('.quote-block')?.textContent).toContain('Another post'));
    expect(link()).toBeNull();
    expect($('.quote-block .mode-switch-btn')).toBeNull();
    const remove = $<HTMLButtonElement>('.quote-block [title="Remove the quote"]')!;
    remove.click();
    remove.click();
    await shows('Quote instead');
  });

  it('a recipe, a Read, and a post no relay has', async () => {
    const recipe = post({ kind: 30023, tags: [['d', 'stew'], ['title', 'Stew']] });
    openMonoWithQuote(eventRef(ndkEvent(recipe)), ndkEvent(recipe));
    await none();
    closeMonoComposer();
    await settle();
    openMonoReply({ parentEvent: ndkEvent(recipe) });
    await none();
    closeMonoComposer();
    await settle();
    store(saved('n1', 'Lost', { media: [quoteOf(post())] }));
    openMonoNoteDraft('n1');
    await vi.waitFor(() => expect($('.quote-block')?.textContent).toContain('load this note'));
    expect(link()).toBeNull();
  });

  it('"Plate It", which is only ever a reply', async () => {
    const parentEvent = ndkEvent(post());
    for (const more of [{ title: 'Plate this recipe' }, { prompt: 'How was it?' }, { requireImage: true }, { extraTags: [['plated', 'true']] }]) {
      openMonoReply({ parentEvent, ...more });
      await none();
      closeMonoComposer();
      await settle();
    }
  });

  it('a note for Pantry only, for some relays, or for later', async () => {
    const target = post();
    h.relays.set(target.id, target);
    const ids = ['pantry', 'some', 'later'];
    const sends = [{ pantryOnly: true as const }, { relays: ['wss://one.example'] }, { publishAt: Math.floor(Date.now() / 1000) + 9000 }];
    store(...ids.map((id, i) => saved(id, id, { media: [quoteOf(target)], send: sends[i] })));
    for (const id of ids) {
      openMonoNoteDraft(id);
      await vi.waitFor(() => expect($('.quote-block')?.textContent).toContain('Soup tonight'));
      await none();
      closeMonoComposer();
      await settle();
    }
  });

  it('a scheduled post being moved', async () => {
    const target = post();
    h.relays.set(target.id, target);
    openMonoRestored({
      content: `Later ${quoteOf(target).quote}`, tags: [], publishAt: Math.floor(Date.now() / 1000) + 9000,
      relayMode: 'all', rescheduling: { id: 'x', publishAt: Math.floor(Date.now() / 1000) + 9000 }
    } as never);
    await none();
  });

  it('while a picture goes up, and in the countdown', async () => {
    openMonoReply({ parentEvent: ndkEvent(post()) });
    await shows('Quote instead');
    type('Yum');
    const input = $<HTMLInputElement>('input[type=file]')!;
    Object.defineProperty(input, 'files', { configurable: true, value: [new File(['x'], 'c.mp4', { type: 'video/mp4' })] });
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(h.uploads).toHaveLength(1));
    expect(link()).toBeNull();
    h.uploads[0]('https://cdn.example/c.mp4');
    await vi.waitFor(() => expect(link()).not.toBeNull(), 9000);

    timerSettings.set({ ...get(timerSettings), postCountdownEnabled: true, postCountdownIncludesReplies: true, postCountdownSecs: 30 });
    $('[data-mono="post"]')!.click();
    await vi.waitFor(() => expect($('[data-mono="cancel"]')!.hidden).toBe(false));
    expect(link()).toBeNull();
    $('[data-mono="cancel"]')!.click();
    await shows('Quote instead');
  }, 15000);

  it('a composer that is part of a page, like /create', async () => {
    const box = document.body.appendChild(document.createElement('div'));
    const target = post();
    const handle = await mountMonoComposer(box, { tab: 'notes', initialQuote: { nevent: eventRef(ndkEvent(target)), event: ndkEvent(target) } });
    await vi.waitFor(() => expect(box.querySelector('.quote-block')).not.toBeNull());
    expect(box.querySelector('.mode-switch-btn')).toBeNull();
    handle.destroy();
  });

  it('a new note, once the switched one is closed', async () => {
    openMonoReply({ parentEvent: ndkEvent(post()) });
    await shows('Quote instead');
    await press('Reply instead');
    closeMonoComposer();
    await settle();
    expect(get(monoSwitch)).toBeNull();
    openMonoComposer('notes');
    await none();
    expect($('.quote-block')).toBeNull();
  });
});
