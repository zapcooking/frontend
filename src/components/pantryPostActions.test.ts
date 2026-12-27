// @vitest-environment jsdom

/** Repost and Rebroadcast, on a Pantry post and on others, in the real menus. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import NDK, { NDKEvent, NDKPrivateKeySigner } from '@nostr-dev-kit/ndk';

const PANTRY = 'wss://pantry.zap.cooking';
const PUBLIC = 'wss://nos.lol';

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable<any>(null),
    userPublickey: writable('a'.repeat(64)),
    getCurrentRelays: () => ['wss://nos.lol']
  };
});
vi.mock('$lib/toast', () => ({ showToast: vi.fn() }));
vi.mock('$lib/outboxPublish', () => ({ outboxRelaySet: async () => undefined }));
vi.mock('$lib/nip65Routing', () => ({
  getOwnWriteRelays: async () => [],
  resolveAuthorRelayHint: async () => 'wss://nos.lol'
}));
vi.mock('$lib/relayListCache', () => ({
  normalizeRelayUrl: (u: string) => u.trim().replace(/\/+$/, '').toLowerCase()
}));
vi.mock('$lib/engagementCache', async () => {
  const { writable } = await import('svelte/store');
  const stores = new Map<string, unknown>();
  return {
    getEngagementStore: (id: string) => {
      if (!stores.has(id))
        stores.set(
          id,
          writable({
            loading: false,
            reposts: { count: 0, userReposted: false },
            zaps: { totalAmount: 0, count: 0 },
            reactions: { count: 0 },
            comments: { count: 0 }
          })
        );
      return stores.get(id);
    },
    fetchEngagement: vi.fn(),
    markEventAsProcessed: vi.fn(),
    trackOptimisticRepost: vi.fn(),
    clearOptimisticRepost: vi.fn()
  };
});
vi.mock('$lib/monoComposerStore', () => ({ openMonoWithQuote: vi.fn() }));
vi.mock('$lib/muteListStore', async () => {
  const { writable } = await import('svelte/store');
  return { muteListStore: writable({ muteList: null }) };
});
vi.mock('$lib/muteToggle', () => ({ setEventMuted: vi.fn(), setPubkeyMuted: vi.fn() }));
vi.mock('./CheffyNoteReview.svelte', async () => ({
  default: (await import('./icons/CheffyIcon.svelte')).default
}));
vi.mock('./DeletePostModal.svelte', async () => ({
  default: (await import('./icons/CheffyIcon.svelte')).default
}));
vi.mock('./FreshReportModal.svelte', async () => ({
  default: (await import('./icons/CheffyIcon.svelte')).default
}));

import { ndk } from '$lib/nostr';
import { showToast } from '$lib/toast';
import { rebroadcastEvent } from '$lib/rebroadcast';
import { isPantryOnly, PANTRY_POST_STAYS } from '$lib/pantryPosts';
import NoteRepost from './NoteRepost.svelte';
import PostActionsMenu from './PostActionsMenu.svelte';

/** Every event that would have gone out. */
const sent: NDKEvent[] = [];
let client: NDK;
let shown: { $destroy(): void } | null = null;
let nextText = 0;

/** A signed post, as each of these relays sent it. */
async function post(...relays: string[]): Promise<NDKEvent> {
  const event = new NDKEvent(client);
  event.kind = 1;
  event.content = `members only ${nextText++}`;
  await event.sign(NDKPrivateKeySigner.generate());
  for (const url of relays) client.subManager.seenEvent(event.id, { url } as never);
  return event;
}
const button = (text: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
async function openMenu(Menu: any, event: unknown, title: string) {
  shown?.$destroy();
  document.body.innerHTML = '';
  shown = new Menu({ target: document.body, props: { event } });
  document.querySelector<HTMLButtonElement>(`button[title="${title}"]`)!.click();
  await Promise.resolve();
}
const openRepost = (event: unknown) => openMenu(NoteRepost, event, 'Repost');
/** The menu of the post already on screen. */
async function openMenuAgain(title: string) {
  document.querySelector<HTMLButtonElement>(`button[title="${title}"]`)!.click();
  await Promise.resolve();
}
const openRepostAgain = () => openMenuAgain('You reposted this');
const openMore = (event: unknown) => openMenu(PostActionsMenu, event, 'More options');

beforeEach(() => {
  sent.length = 0;
  vi.mocked(showToast).mockClear();
  client = new NDK({ signer: NDKPrivateKeySigner.generate() });
  // Relays that open no connection.
  vi.spyOn(client.pool, 'getRelay').mockImplementation(
    (url: string) => ({ url, connect: async () => {} }) as never
  );
  vi.spyOn(NDKEvent.prototype, 'publish').mockImplementation(async function (
    this: NDKEvent,
    set?: { relays: Set<unknown> }
  ) {
    sent.push(this);
    return (set?.relays ?? new Set()) as never;
  });
  (ndk as any).set(client);
});
afterEach(() => {
  shown?.$destroy();
  shown = null;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('a post that is only in the Pantry', () => {
  it('has no Repost, and keeps Quote', async () => {
    await openRepost(await post(PANTRY));
    expect(button('Repost')).toBeUndefined();
    expect(button('Quote')).toBeDefined();
  });

  it('has no Rebroadcast, and keeps the rest of the menu', async () => {
    await openMore(await post(PANTRY));
    expect(button('Rebroadcast')).toBeUndefined();
    expect(button('Mute user')).toBeDefined();
  });

  it('is not reposted by a menu that was already open', async () => {
    const event = await post();
    await openRepost(event);
    client.subManager.seenEvent(event.id, { url: PANTRY } as never);
    button('Repost')!.click();
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith('info', PANTRY_POST_STAYS));
    expect(sent).toEqual([]);
  });

  it('is not rebroadcast by the sending function', async () => {
    await expect(rebroadcastEvent(await post(PANTRY))).rejects.toThrow(PANTRY_POST_STAYS);
    expect(sent).toEqual([]);
  });

  it('is not rebroadcast when the relay is only on the copy itself', async () => {
    const event = await post();
    event.relay = { url: `${PANTRY}/` } as never;
    await expect(rebroadcastEvent(event)).rejects.toThrow(PANTRY_POST_STAYS);
    expect(sent).toEqual([]);
  });

  it('is refused before looking for a signed copy, when its relay is known', async () => {
    const socket = vi.fn();
    vi.stubGlobal('WebSocket', socket);
    const raw = (await post()).rawEvent();
    try {
      await expect(
        rebroadcastEvent({ ...raw, sig: undefined, relay: { url: PANTRY } })
      ).rejects.toThrow(PANTRY_POST_STAYS);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(socket).not.toHaveBeenCalled();
  });

  it('is recognised from a plain saved copy', async () => {
    const event = await post(PANTRY);
    const { id, pubkey, created_at, kind, tags, content, sig } = event;
    const saved = { id, pubkey, created_at, kind, tags, content, sig };
    expect(isPantryOnly(saved as never)).toBe(true);
    await expect(rebroadcastEvent(saved)).rejects.toThrow(PANTRY_POST_STAYS);
    expect(sent).toEqual([]);
  });

  it('is not rebroadcast when looking for the signed copy finds it in the Pantry', async () => {
    const event = await post();
    const raw = event.rawEvent();
    vi.stubGlobal(
      'WebSocket',
      class {
        onopen?: () => void;
        onmessage?: (m: { data: string }) => void;
        constructor() {
          setTimeout(() => this.onopen?.(), 0);
        }
        send() {
          this.onmessage?.({ data: JSON.stringify(['EVENT', 'x', raw]) });
        }
        close() {}
      }
    );
    vi.spyOn(client.pool, 'relays', 'get').mockReturnValue(new Map([[PANTRY, {}]]) as never);
    try {
      await expect(rebroadcastEvent({ ...raw, sig: undefined })).rejects.toThrow(PANTRY_POST_STAYS);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(sent).toEqual([]);
  });
});

for (const [name, relays] of [
  ['a public post', [PUBLIC]],
  ['a post in the Pantry and on a public relay', [PANTRY, PUBLIC]],
  ['a post whose relays are not known', []]
] as [string, string[]][]) {
  describe(name, () => {
    it('can be reposted', async () => {
      const event = await post(...relays);
      await openRepost(event);
      button('Repost')!.click();
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0].kind).toBe(6);
      expect(JSON.parse(sent[0].content).id).toBe(event.id);
    });

    it('can be rebroadcast', async () => {
      const event = await post(...relays);
      await openMore(event);
      button('Rebroadcast')!.click();
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0].id).toBe(event.id);
    });
  });
}

describe('the toast after a repost', () => {
  it('waits for a relay to accept it', async () => {
    let accept = () => {};
    vi.mocked(NDKEvent.prototype.publish).mockImplementation(
      () => new Promise((done) => (accept = () => done(new Set() as never)))
    );
    const event = await post(PUBLIC);
    await openRepost(event);
    button('Repost')!.click();
    await vi.waitFor(() => expect(NDKEvent.prototype.publish).toHaveBeenCalled());
    // Again while it is on its way: nothing to say yet.
    await openRepostAgain();
    button('Repost')!.click();
    expect(showToast).not.toHaveBeenCalled();
    accept();
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith('success', 'Reposted'));
    expect(showToast).toHaveBeenCalledTimes(1);

    await openRepostAgain();
    button('Repost')!.click();
    expect(showToast).toHaveBeenLastCalledWith('info', 'You already reposted this.');
    expect(NDKEvent.prototype.publish).toHaveBeenCalledTimes(1);
  });

  it('says so when no relay accepted it, and lets it be tried again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(NDKEvent.prototype.publish).mockRejectedValueOnce(new Error('Not enough relays'));
    await openRepost(await post(PUBLIC));
    button('Repost')!.click();
    await vi.waitFor(() =>
      expect(showToast).toHaveBeenCalledWith('error', "Couldn't repost. Please try again.")
    );
    await openMenuAgain('Repost');
    button('Repost')!.click();
    await vi.waitFor(() => expect(showToast).toHaveBeenLastCalledWith('success', 'Reposted'));
  });
});
