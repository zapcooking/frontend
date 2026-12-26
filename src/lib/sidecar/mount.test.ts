// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get, writable } from 'svelte/store';

const mockState = vi.hoisted(() => ({ activePubkey: '' }));

vi.mock('$lib/nostr', () => {
  const userPublickey = writable('');
  const ndkStore = writable({
    fetchEvent: vi.fn().mockResolvedValue(null),
    fetchEvents: vi.fn().mockResolvedValue(new Set()),
    pool: { relays: new Map() }
  });
  return {
    ndk: ndkStore,
    ndkReady: Promise.resolve(),
    userPublickey,
    getCurrentRelays: () => ['wss://relay.example.com'],
    PANTRY_RELAY_URL: 'wss://pantry.example.com'
  };
});

vi.mock('$lib/nip37DraftService', () => ({
  fetchRemoteDraftSet: vi.fn().mockResolvedValue({ drafts: [], foreignIds: [], complete: true }),
  findDraftCopies: vi.fn().mockResolvedValue(new Map()),
  publishDraftDebounced: vi.fn(),
  publishDraft: vi.fn().mockResolvedValue(true),
  publishArticleDraftDebounced: vi.fn(),
  publishArticleDraft: vi.fn().mockResolvedValue(true),
  deleteDraftRemote: vi.fn().mockResolvedValue(true),
  isDraftSyncAvailable: vi.fn(() => Boolean(mockState.activePubkey)),
  cancelPendingPublish: vi.fn()
}));

vi.mock('$lib/publishQueue', () => ({
  publishQueue: {
    onRecipeGaveUp: vi.fn(() => () => {}),
    enqueueRecipe: vi.fn()
  },
  unsentItems: writable([])
}));

vi.mock('$lib/relayListCache', () => ({
  getOutboxRelays: vi.fn().mockResolvedValue([]),
  getOutboxRelaysMany: vi.fn().mockResolvedValue(new Map()),
  relayListCache: { get: vi.fn().mockResolvedValue(null) }
}));

vi.mock('$lib/nip65Routing', () => ({
  resolveAuthorRelayHint: vi.fn().mockResolvedValue(null)
}));

vi.mock('$lib/relayHints', () => ({
  observedEventRelays: new Map()
}));

vi.mock('$lib/mediaUpload', () => ({
  uploadImage: vi.fn().mockResolvedValue({ url: 'https://cdn.example.com/pic.jpg' })
}));

vi.mock('./host', () => ({
  applyAvatar: vi.fn(),
  dryRunRequested: () => false,
  routeGifSearchThroughApp: () => () => {},
  composerPool: () => ({
    querySync: vi.fn().mockResolvedValue([]),
    publish: vi.fn(() => []),
    close: vi.fn()
  }),
  buildSidecarDeps: () => ({
    activePubkey: () => mockState.activePubkey,
    NT: {
      finalizeEvent: vi.fn(),
      verifyEvent: vi.fn(() => true),
      nip19: {
        npubEncode: (pk: string) => `npub1${pk.slice(0, 8)}`,
        decode: vi.fn()
      }
    },
    getAccount: () => (mockState.activePubkey ? { pubkey: mockState.activePubkey } : null),
    getProfile: () => null,
    fetchPreviewProfile: vi.fn().mockResolvedValue(null),
    getRelays: () => ['wss://relay.example.com'],
    getWriteRelays: () => ['wss://relay.example.com'],
    getDraftRelays: () => ['wss://relay.example.com'],
    signEvent: vi.fn().mockRejectedValue(new Error('not signed in')),
    nip44Encrypt: vi.fn().mockRejectedValue(new Error('not signed in')),
    nip44Decrypt: vi.fn().mockRejectedValue(new Error('not signed in'))
  })
}));

import { mountMonoComposer } from './mount';
import { userPublickey } from '$lib/nostr';
import { draftsStore as recipeDraftsStore, saveDraft as saveRecipeDraft } from '$lib/draftStore';
import { drafts as articleDraftsStore } from '../../components/reads/articleDraftStore';
import { ARTICLE_DRAFTS, RECIPE_DRAFTS, draftKey } from '$lib/draftStorage';

function setSignedInPubkey(pk: string) {
  mockState.activePubkey = pk;
  userPublickey.set(pk);
}

describe('mountMonoComposer lifecycle and draft safety', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    const win = window as unknown as Record<string, unknown>;
    win.SidecarI18n = {
      t: (key: string) => key,
      tn: (key: string) => key,
      fill: (s: string) => [s]
    };
    localStorage.clear();
    document.body.innerHTML = '';
    container = document.createElement('div');
    document.body.appendChild(container);
    setSignedInPubkey('');
  });

  afterEach(() => {
    container.remove();
    setSignedInPubkey('');
    localStorage.clear();
  });

  it('mounts cleanly while signed in without recursing through recipeDraftsStore', async () => {
    const pk = 'a'.repeat(64);
    setSignedInPubkey(pk);

    const handle = await mountMonoComposer(container, { tab: 'notes', live: false });

    expect(container.querySelector('.mono-root')).not.toBeNull();

    // Updating recipeDraftsStore while mounted must update the drafts count
    // without re-entering initializeRecipeDraftStore() or looping.
    saveRecipeDraft(
      {
        title: 'Sourdough Boule',
        images: [],
        imageAlts: {},
        tags: [],
        summary: '',
        chefsnotes: '',
        preptime: '',
        cooktime: '',
        servings: '',
        ingredients: ['500g flour'],
        directions: ['Bake'],
        additionalMarkdown: ''
      },
      undefined,
      false
    );

    expect(get(recipeDraftsStore).some((d) => d.title === 'Sourdough Boule')).toBe(true);
    const badge = container.querySelector('.mono-drafts-count');
    expect(badge?.textContent).toBe('1');

    handle.destroy();
  });

  it('saves an article draft locally when mounted while signed out', async () => {
    setSignedInPubkey('');

    const handle = await mountMonoComposer(container, { tab: 'reads', live: false });

    const titleInput = container.querySelector<HTMLInputElement>('.mono-lf-title');
    const bodyInput = container.querySelector<HTMLTextAreaElement>('textarea[placeholder*="Write your article"]');
    expect(titleInput).not.toBeNull();
    expect(bodyInput).not.toBeNull();

    titleInput!.value = 'Signed-out Read';
    titleInput!.dispatchEvent(new Event('input', { bubbles: true }));
    bodyInput!.value = 'Draft body written before signing in.';
    bodyInput!.dispatchEvent(new Event('input', { bubbles: true }));

    handle.destroy();

    const saved = get(articleDraftsStore);
    expect(saved.some((d) => d.title === 'Signed-out Read')).toBe(true);
    const raw = localStorage.getItem(draftKey(ARTICLE_DRAFTS, ''));
    expect(raw).toContain('Signed-out Read');
    expect(raw).toContain('Draft body written before signing in.');
  });

  it('saves a recipe draft locally when mounted while signed out', async () => {
    setSignedInPubkey('');

    const handle = await mountMonoComposer(container, { tab: 'recipes', live: false });

    const titleInput = container.querySelector<HTMLInputElement>('.mono-lf-title[aria-label="Recipe name"]');
    expect(titleInput).not.toBeNull();

    titleInput!.value = 'Signed-out Pasta';
    titleInput!.dispatchEvent(new Event('input', { bubbles: true }));

    handle.destroy();

    const saved = get(recipeDraftsStore);
    expect(saved.some((d) => d.title === 'Signed-out Pasta')).toBe(true);
    const raw = localStorage.getItem(draftKey(RECIPE_DRAFTS, ''));
    expect(raw).toContain('Signed-out Pasta');
  });
});
