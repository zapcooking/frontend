import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get, type Writable } from 'svelte/store';
import type NDK from '@nostr-dev-kit/ndk';
import type { NDKEvent } from '@nostr-dev-kit/ndk';

vi.mock('$app/environment', () => ({ browser: true }));
// spamFilter (in visibleNotifications' graph) reads the active pubkey from here.
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('a'.repeat(64)) };
});
vi.mock('$lib/muteListStore', async () => {
  const { writable } = await import('svelte/store');
  const state = writable({ muteList: null });
  return {
    mutedPubkeys: writable(new Set<string>()),
    muteListStore: { subscribe: state.subscribe, set: state.set, load: vi.fn().mockResolvedValue(undefined) }
  };
});
vi.mock('$lib/reads/moderationClient', async () => {
  const { writable } = await import('svelte/store');
  return { readsModerationVersion: writable(0), isBlockedReadsPointerClient: () => false };
});
vi.mock('$lib/relayListCache', () => ({ getInboxRelays: async () => [] }));
vi.mock('$lib/hellthreadFilterSettings', async () => {
  const { readable } = await import('svelte/store');
  return { hellthreadThreshold: readable(100) };
});
vi.mock('$lib/native/notifications', () => ({
  checkNotificationPermissions: vi.fn().mockResolvedValue('granted'),
  sendImmediateNotification: vi.fn().mockResolvedValue(true)
}));

import { muteListStore, mutedPubkeys as mutedPubkeysStore } from '$lib/muteListStore';
import { markPostDeleted, markPostReported } from '$lib/deletedPosts';
import { checkNotificationPermissions, sendImmediateNotification } from '$lib/native/notifications';
import {
  notifications,
  visibleNotifications,
  unreadCount,
  subscribeToNotifications,
  unsubscribeFromNotifications
} from './notificationStore';

// The real store is derived (read-only); the mock above is writable.
const mutedPubkeys = mutedPubkeysStore as unknown as Writable<Set<string>>;

const ME = 'a'.repeat(64);
const SENDER = 'b'.repeat(64);
const ZAPPER = 'c'.repeat(64);
let handlers: Map<string, (...args: NDKEvent[]) => void>;

function emitEvent(kind = 1, pubkey = SENDER, tags = [['p', ME]]) {
  handlers.get('event')!({
    id: `event-${kind}`,
    kind,
    pubkey,
    tags,
    content: 'hello',
    created_at: Math.floor(Date.now() / 1000)
  } as NDKEvent);
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('localStorage', {
    getItem: () => null,
    setItem: vi.fn(),
    removeItem: vi.fn()
  });
  vi.stubGlobal('document', { hidden: true });
  vi.mocked(muteListStore.load).mockReset().mockResolvedValue(undefined);
  vi.mocked(checkNotificationPermissions).mockReset().mockResolvedValue('granted');
  vi.mocked(sendImmediateNotification).mockClear();
  mutedPubkeys.set(new Set());
  (muteListStore as unknown as { set: (v: unknown) => void }).set({ muteList: null });
  notifications.clear();
  handlers = new Map();
  const subscription = {
    on: (name: string, handler: (...args: NDKEvent[]) => void) => handlers.set(name, handler),
    stop: vi.fn()
  };
  const ndk = {
    fetchEvents: async () => new Set(),
    subscribe: () => subscription
  } as unknown as NDK;
  await subscribeToNotifications(ndk, ME);
  handlers.get('eose')!();
});

afterEach(() => {
  unsubscribeFromNotifications();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('posts deleted or reported on this device', () => {
  const as = (id: string) =>
    ({ id, kind: 1, pubkey: SENDER, tags: [['p', ME]], content: 'hello', created_at: 1 }) as NDKEvent;

  it('leaves out one that is already listed, and its unread count', async () => {
    handlers.get('event')!(as('reported-later'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(get(unreadCount)).toBe(1);
    markPostReported('reported-later');
    expect(get(visibleNotifications)).toEqual([]);
    expect(get(unreadCount)).toBe(0);
  });

  it('leaves out one that arrives again, without an alert', async () => {
    markPostReported('reported');
    markPostDeleted('deleted');
    for (const id of ['reported', 'deleted', 'other']) handlers.get('event')!(as(id));
    await vi.advanceTimersByTimeAsync(1000);
    expect(get(visibleNotifications).map((n) => n.id)).toEqual(['other']);
    expect(sendImmediateNotification).toHaveBeenCalledOnce();
    expect(vi.mocked(sendImmediateNotification).mock.calls[0][2]).toMatchObject({
      notificationId: 'other'
    });
  });
});

describe('muted threads', () => {
  const ROOT = 'd'.repeat(64);
  const MID = 'e'.repeat(64);
  const emptyList = { pubkeys: [], words: [], tags: [], threads: [] };
  const muteThread = (id: string) =>
    (muteListStore as unknown as { set: (v: unknown) => void }).set({
      muteList: { ...emptyList, threads: [{ type: 'thread', value: id, private: true }] }
    });

  // Reply deep in a thread: root ROOT, replying to MID.
  const replyTags = [
    ['e', ROOT, '', 'root'],
    ['e', MID, '', 'reply'],
    ['p', ME]
  ];

  it('hides replies in a muted thread and suppresses their alerts', async () => {
    muteThread(ROOT);
    emitEvent(1, SENDER, replyTags);
    await vi.advanceTimersByTimeAsync(1000);

    expect(get(visibleNotifications)).toEqual([]);
    expect(get(unreadCount)).toBe(0);
    expect(sendImmediateNotification).not.toHaveBeenCalled();
  });

  it('hides NIP-22 comments in a muted thread', async () => {
    muteThread(ROOT);
    emitEvent(1111, SENDER, [['E', ROOT], ['e', MID], ['p', ME]]);
    await vi.advanceTimersByTimeAsync(1000);

    expect(get(visibleNotifications)).toEqual([]);
  });

  it('hides a reaction to a muted note', async () => {
    muteThread(MID);
    emitEvent(7, SENDER, [['e', MID], ['p', ME]]);
    await vi.advanceTimersByTimeAsync(1000);

    expect(get(visibleNotifications)).toEqual([]);
  });

  it('keeps notifications from other threads', async () => {
    muteThread('f'.repeat(64));
    emitEvent(1, SENDER, replyTags);
    await vi.advanceTimersByTimeAsync(1000);

    expect(get(visibleNotifications)).toHaveLength(1);
  });
});

describe('muted notification senders', () => {
  // A `for` loop, not it.each — the asymmetric/each helpers don't
  // typecheck under this repo's svelte-check (see src/lib/types/vitest.d.ts).
  for (const kind of [1, 7, 6, 16, 1111]) {
    it(`suppresses system alerts for kind ${kind}`, async () => {
      mutedPubkeys.set(new Set([SENDER]));
      emitEvent(kind);
      await vi.advanceTimersByTimeAsync(1000);

      expect(sendImmediateNotification).not.toHaveBeenCalled();
      expect(get(visibleNotifications)).toEqual([]);
      expect(get(unreadCount)).toBe(0);
      expect(get(notifications)).toHaveLength(1);
    });
  }

  it('filters zaps by the embedded sender, not the receipt service', async () => {
    mutedPubkeys.set(new Set([SENDER]));
    emitEvent(9735, ZAPPER, [
      ['p', ME],
      ['description', JSON.stringify({ pubkey: SENDER, content: 'zap' })]
    ]);
    await vi.advanceTimersByTimeAsync(0);

    expect(sendImmediateNotification).not.toHaveBeenCalled();
  });

  it('waits for mutes to load before sending an alert', async () => {
    let finishLoading!: () => void;
    vi.mocked(muteListStore.load).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishLoading = resolve;
        })
    );
    emitEvent();
    await vi.advanceTimersByTimeAsync(0);
    expect(sendImmediateNotification).not.toHaveBeenCalled();

    mutedPubkeys.set(new Set([SENDER]));
    finishLoading();
    await vi.advanceTimersByTimeAsync(0);
    expect(sendImmediateNotification).not.toHaveBeenCalled();
  });

  it('rechecks mutes after waiting for permissions', async () => {
    let grantPermission!: (permission: 'granted') => void;
    vi.mocked(checkNotificationPermissions).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          grantPermission = resolve;
        })
    );
    emitEvent();
    await vi.advanceTimersByTimeAsync(0);
    mutedPubkeys.set(new Set([SENDER]));
    grantPermission('granted');
    await vi.advanceTimersByTimeAsync(0);

    expect(sendImmediateNotification).not.toHaveBeenCalled();
  });

  it('still alerts for unmuted users', async () => {
    mutedPubkeys.set(new Set([ZAPPER]));
    emitEvent();
    await vi.advanceTimersByTimeAsync(0);

    expect(sendImmediateNotification).toHaveBeenCalledOnce();
    const [title, body, options] = vi.mocked(sendImmediateNotification).mock.calls[0];
    expect(title).toBe('Zap Cooking');
    expect(body).toContain('Someone mentioned you');
    expect(options?.notificationId).toBe('event-1');
  });

  it('keeps an unmuted zap sender visible even when the service is muted', async () => {
    mutedPubkeys.set(new Set([ZAPPER]));
    emitEvent(9735, ZAPPER, [
      ['p', ME],
      ['description', JSON.stringify({ pubkey: SENDER, content: 'zap' })]
    ]);
    await vi.advanceTimersByTimeAsync(1000);

    expect(sendImmediateNotification).toHaveBeenCalledOnce();
    expect(get(visibleNotifications)[0].fromPubkey).toBe(SENDER);
  });

  it('updates existing notification visibility and unread count on mute changes', async () => {
    emitEvent();
    await vi.advanceTimersByTimeAsync(1000);
    expect(get(unreadCount)).toBe(1);

    mutedPubkeys.set(new Set([SENDER]));
    expect(get(visibleNotifications)).toEqual([]);
    expect(get(unreadCount)).toBe(0);

    mutedPubkeys.set(new Set());
    expect(get(visibleNotifications)).toHaveLength(1);
    expect(get(unreadCount)).toBe(1);
  });
});
