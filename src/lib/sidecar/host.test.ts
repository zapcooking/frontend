import { describe, it, expect, beforeEach, vi } from 'vitest';

const {
  ndkStore,
  userPublickeyStore,
  fromRelayUrlsMock,
  fetchEventsMock,
  signMock,
  signerUserMock
} = vi.hoisted(() => {
  function makeStore<T>(initial: T) {
    let val = initial;
    const subs = new Set<(v: T) => void>();
    return {
      subscribe(fn: (v: T) => void) {
        subs.add(fn);
        fn(val);
        return () => subs.delete(fn);
      },
      set(next: T) {
        val = next;
        for (const fn of subs) fn(val);
      }
    };
  }
  const fetchEventsMock = vi.fn();
  const signMock = vi.fn();
  const signerUserMock = vi.fn();
  const fromRelayUrlsMock = vi.fn((urls: string[]) => ({ __relaySet: urls }));
  const ndkStore = makeStore({
    fetchEvents: fetchEventsMock,
    signer: {
      user: signerUserMock,
      sign: signMock
    }
  });
  const userPublickeyStore = makeStore('aa'.repeat(32));
  return {
    ndkStore,
    userPublickeyStore,
    fromRelayUrlsMock,
    fetchEventsMock,
    signMock,
    signerUserMock
  };
});

vi.mock('$lib/nostr', () => ({
  ndk: ndkStore,
  userPublickey: userPublickeyStore,
  getCurrentRelays: () => ['wss://relay.example.com']
}));

vi.mock('@nostr-dev-kit/ndk', async (importOriginal: () => Promise<typeof import('@nostr-dev-kit/ndk')>) => {
  const actual = await importOriginal();
  return {
    ...actual,
    NDKEvent: class {},
    NDKRelaySet: {
      fromRelayUrls: fromRelayUrlsMock
    }
  };
});

vi.mock('$lib/followListCache', () => ({
  getProfileCache: () => new Map(),
  getFollowedPubkeys: () => [],
  isCacheLoaded: () => false,
  loadFollowListProfiles: async () => {}
}));

vi.mock('$lib/profileSearchService', () => ({
  searchProfiles: async () => [],
  getCachedProfile: () => null
}));

vi.mock('$lib/profileResolver', () => ({
  resolveProfileByPubkey: async () => null
}));

vi.mock('$lib/toast', () => ({
  showToast: vi.fn()
}));

const envState = vi.hoisted(() => ({ dev: false }));
vi.mock('$app/environment', () => ({
  get dev() {
    return envState.dev;
  },
  browser: false
}));

vi.mock('./sidecar-globals.js', () => ({}));

import { buildSidecarDeps, composerPool, dryRunRequested, hostCall } from './host';
import {
  monoDraftCount,
  monoRecipeDraftKey,
  monoArticleDraftKey,
  MONO_RECIPE_DRAFT_BASE,
  MONO_ARTICLE_DRAFT_BASE
} from '$lib/monoComposerStore';

const PK_A = 'aa'.repeat(32);
const PK_B = 'bb'.repeat(32);

describe('sidecar host pool.get / poolGet (#20)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('window', { NostrTools: {} });
    userPublickeyStore.set(PK_A);
    signerUserMock.mockResolvedValue({ pubkey: PK_A });
    signMock.mockResolvedValue('sig-hex');
  });

  it('forwards explicit relay URLs to NDKRelaySet and returns plain rawEvent objects', async () => {
    const raw = {
      id: '11'.repeat(32),
      pubkey: PK_A,
      created_at: 1700000000,
      kind: 10063,
      tags: [['server', 'https://blossom.example.com']],
      content: '',
      sig: '22'.repeat(64)
    };
    const fakeNdkEvent = {
      rawEvent: vi.fn(() => raw)
    };
    fetchEventsMock.mockResolvedValue(new Set([fakeNdkEvent]));

    const relays = ['wss://purplepag.es', 'wss://nos.lol'];
    const filter = { kinds: [10063], authors: [PK_A] };

    const poolResult = await composerPool(true).get(relays, filter);
    expect(fromRelayUrlsMock).toHaveBeenCalledTimes(1);
    expect(fromRelayUrlsMock.mock.calls[0]?.[0]).toEqual(relays);
    expect(fetchEventsMock).toHaveBeenCalledWith(
      filter,
      { closeOnEose: true },
      { __relaySet: relays }
    );
    expect(fakeNdkEvent.rawEvent).toHaveBeenCalledTimes(1);
    expect(poolResult).toEqual([raw]);

    // buildSidecarDeps.poolGet returns the single plain event (not an NDKEvent)
    const deps = buildSidecarDeps(true);
    const single = await (deps.poolGet as (r: string[], f: Record<string, unknown>) => Promise<unknown>)(
      relays,
      filter
    );
    expect(single).toEqual(raw);
  });

  it('passes undefined relaySet when relays array is empty and returns null when none found', async () => {
    fetchEventsMock.mockResolvedValue(new Set());
    const deps = buildSidecarDeps(true);
    const single = await (deps.poolGet as (r: string[], f: Record<string, unknown>) => Promise<unknown>)(
      [],
      { ids: ['00'.repeat(32)] }
    );
    expect(fromRelayUrlsMock).not.toHaveBeenCalled();
    expect(fetchEventsMock).toHaveBeenCalledWith({ ids: ['00'.repeat(32)] }, { closeOnEose: true }, undefined);
    expect(single).toBeNull();
  });
});

describe('sidecar host ownerSign account mismatch fail-closed (#9)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    userPublickeyStore.set(PK_A);
    signerUserMock.mockResolvedValue({ pubkey: PK_A });
    signMock.mockResolvedValue('sig-hex');
  });

  it('rejects before invoking signer.sign when active userPublickey changed', async () => {
    userPublickeyStore.set(PK_B);
    await expect(
      hostCall({
        type: 'SIDECAR_OWNER_SIGN',
        event: { kind: 1, content: 'hello', tags: [] },
        expectedPubkey: PK_A
      })
    ).rejects.toThrow(/Account changed before signing/);
    expect(signMock).not.toHaveBeenCalled();
  });

  it('rejects before invoking signer.sign when signer.user() pubkey mismatches expectedPubkey', async () => {
    userPublickeyStore.set(PK_A);
    signerUserMock.mockResolvedValue({ pubkey: PK_B });
    await expect(
      hostCall({
        type: 'SIDECAR_OWNER_SIGN',
        event: { kind: 1, content: 'hello', tags: [] },
        expectedPubkey: PK_A
      })
    ).rejects.toThrow(/wrong account/i);
    expect(signMock).not.toHaveBeenCalled();
  });
});

describe('monoDraftCount per-account isolation (#8)', () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => void store.clear()
    });
  });

  it('counts only drafts scoped to the given pubkey and ignores other accounts or unscoped keys', () => {
    expect(monoRecipeDraftKey(PK_A)).not.toBe(monoRecipeDraftKey(PK_B));
    expect(monoArticleDraftKey(PK_A)).not.toBe(monoArticleDraftKey(PK_B));
    store.set(MONO_RECIPE_DRAFT_BASE, JSON.stringify({ name: 'Unscoped' }));
    store.set(MONO_ARTICLE_DRAFT_BASE, JSON.stringify({ title: 'Unscoped' }));
    store.set(monoRecipeDraftKey(PK_A), JSON.stringify({ name: 'A Recipe' }));
    store.set(monoArticleDraftKey(PK_B), JSON.stringify({ title: 'B Article' }));

    expect(monoDraftCount(PK_A)).toBe(0);
    expect(monoDraftCount(PK_B)).toBe(0);
    expect(monoDraftCount('')).toBe(0);
  });
});

describe('dryRunRequested dev-only gate', () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    envState.dev = false;
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      clear: () => void store.clear()
    });
    vi.stubGlobal('location', { href: 'https://zap.cooking/?dry=1' });
  });

  it('returns false outside dev even when ?dry=1 and zapcooking_compose_dry=1 are set', () => {
    store.set('zapcooking_compose_dry', '1');
    envState.dev = false;
    expect(dryRunRequested()).toBe(false);
  });

  it('honors ?dry=1 and zapcooking_compose_dry=1 in dev builds', () => {
    envState.dev = true;
    expect(dryRunRequested()).toBe(true);
    vi.stubGlobal('location', { href: 'https://zap.cooking/' });
    expect(dryRunRequested()).toBe(false);
    store.set('zapcooking_compose_dry', '1');
    expect(dryRunRequested()).toBe(true);
  });
});

describe('sidecar host link cards', () => {
  const ask = () => hostCall({ type: 'SIDECAR_FETCH_OG', url: 'https://example.com/a?b=c' } as never);

  it('asks the app for the page and answers in the shape the card takes', async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({ title: 'T', description: 'D', image: 'https://i.example/x.jpg', siteName: 'S' })
    );
    vi.stubGlobal('fetch', fetchMock);
    expect(await ask()).toEqual({ title: 'T', description: 'D', image: 'https://i.example/x.jpg', site: 'S' });
    expect(fetchMock).toHaveBeenCalledWith('/api/link-preview?url=https%3A%2F%2Fexample.com%2Fa%3Fb%3Dc');
  });

  it('has nothing for a page that could not be read', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ error: true }));
    expect(await ask()).toBeNull();
    vi.stubGlobal('fetch', async () => new Response('', { status: 400 }));
    expect(await ask()).toBeNull();
  });
});
