import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Who can read a group is the relay's setting. The list shows what the relay's
 * record says after a change, never only what the admin tapped.
 * Made-up groups and a made-up relay; nothing here opens a connection.
 */
type Tags = string[][];

interface FakeRelay {
  sent: { kind: number; tags: Tags }[];
  asked: { filter: unknown; options: Record<string, unknown> }[];
  /** The records the relay answers with, or null for no answer. */
  records: { created_at: number; tags: Tags }[] | null;
  refuses: () => boolean;
  /** What the relay does with a change it takes. */
  applies: (tags: Tags) => void;
}

const relay: FakeRelay = vi.hoisted(() => ({
  sent: [],
  asked: [],
  records: [],
  refuses: () => false,
  applies: () => {}
}));

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/groupCacheStorage', () => ({
  groupCache: { saveMetadata: async () => {}, clearAll: async () => {} }
}));
vi.mock('$lib/pantryConnectionManager', () => ({ pantryManager: { destroy() {} } }));
vi.mock('$lib/stores/groupZapReceipts', () => ({ clearZapReceipts() {} }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  const subscribe = (filter: unknown, options: Record<string, unknown>) => {
    relay.asked.push({ filter, options });
    const on: Record<string, (event?: unknown) => void> = {};
    if (relay.records) {
      const records = [...relay.records];
      setTimeout(() => {
        for (const record of records) on.event?.({ kind: 39000, ...record });
        on.eose?.();
      });
    }
    return { on: (name: string, act: () => void) => (on[name] = act), stop() {} };
  };
  return {
    ndk: writable({ subscribe }),
    userPublickey: writable('admin'),
    getCurrentRelays: () => []
  };
});
vi.mock('@nostr-dev-kit/ndk', () => ({
  NDKEvent: class {
    kind = 0;
    content = '';
    tags: Tags = [];
    async sign() {}
    async publish() {
      relay.sent.push({ kind: this.kind, tags: this.tags });
      if (relay.refuses()) throw new Error('Not enough relays received the event');
      if (this.kind === 9002) relay.applies(this.tags);
    }
  },
  NDKRelaySet: {
    fromRelayUrls: () => ({
      relays: new Set([{ connectivity: { status: 1 }, connect() {}, on() {}, removeListener() {} }])
    })
  },
  NDKPrivateKeySigner: class {},
  NDKSubscriptionCacheUsage: { ONLY_RELAY: 'ONLY_RELAY' }
}));

import { get } from 'svelte/store';
import { editGroupMetadata } from '$lib/nip29';
import {
  changeGroupVisibility,
  clearGroups,
  setGroupMetadata,
  sortedGroups,
  startGroup,
  STARTS_PRIVATE,
  VISIBILITY_PROBLEMS
} from './groups';

const record = (isPrivate: boolean, created_at = 100, id = 'soup') => ({
  created_at,
  tags: [['d', id], ['name', 'Soup'], ...(isPrivate ? [['private']] : []), ['closed']]
});
const shown = (id = 'soup') => get(sortedGroups).find((g) => g.id === id);
const list = (isPrivate: boolean) =>
  setGroupMetadata({
    id: 'soup',
    name: 'Soup',
    picture: '',
    about: '',
    isPrivate,
    isClosed: true,
    isRestricted: false
  });
const visibilityTags = () =>
  relay.sent
    .filter((e) => e.kind === 9002)
    .flatMap((e) => e.tags.map((t) => t[0]))
    .filter((t) => ['public', 'private', 'restricted', 'unrestricted', 'open'].includes(t));

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  clearGroups();
  relay.sent.length = relay.asked.length = 0;
  relay.records = [record(false)];
  relay.refuses = () => false;
  relay.applies = (tags) => {
    // Like the Pantry: only an edit that names the setting changes it.
    for (const [name] of tags) {
      if (name === 'private' || name === 'public')
        relay.records = [record(name === 'private', 200)];
    }
  };
});

describe('changing who can read a group', () => {
  it('sends the choice by name, and nothing about visibility with other edits', async () => {
    await editGroupMetadata('soup', { visibility: 'private' });
    expect(relay.sent.at(-1)?.tags).toEqual([['h', 'soup'], ['private']]);
    await editGroupMetadata('soup', { visibility: 'public' });
    expect(relay.sent.at(-1)?.tags).toEqual([['h', 'soup'], ['public']]);
    await editGroupMetadata('soup', { name: 'Stew' });
    expect(relay.sent.at(-1)?.tags).toEqual([
      ['h', 'soup'],
      ['name', 'Stew']
    ]);
  });

  it('shows the change once the relay has it', async () => {
    list(false);
    expect(await changeGroupVisibility('soup', 'private')).toBeNull();
    expect(shown()?.isPrivate).toBe(true);
    expect(await changeGroupVisibility('soup', 'public')).toBeNull();
    expect(shown()?.isPrivate).toBe(false);
  });

  it('asks the relay for this group, never a cache', async () => {
    list(false);
    await changeGroupVisibility('soup', 'private');
    expect(relay.asked).toHaveLength(1);
    expect(relay.asked[0].filter).toEqual({ kinds: [39000], '#d': ['soup'] });
    expect(relay.asked[0].options).toMatchObject({ cacheUsage: 'ONLY_RELAY', groupable: false });
  });

  it('keeps "public" and says so when the record still says public', async () => {
    list(false);
    relay.applies = () => {};
    expect(await changeGroupVisibility('soup', 'private')).toBe(VISIBILITY_PROBLEMS.stillPublic);
    expect(shown()?.isPrivate).toBe(false);
  });

  it('keeps "private" and says so when the record still says private', async () => {
    list(true);
    relay.records = [record(true)];
    relay.applies = () => {};
    expect(await changeGroupVisibility('soup', 'public')).toBe(VISIBILITY_PROBLEMS.stillPrivate);
    expect(shown()?.isPrivate).toBe(true);
  });

  it('never shows "private" when nothing can be read back', async () => {
    vi.useFakeTimers();
    try {
      for (const [before, asked] of [
        [false, 'private'],
        [true, 'public']
      ] as const) {
        list(before);
        relay.applies = () => {};
        relay.records = null;
        const answer = changeGroupVisibility('soup', asked);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await answer).toBe(VISIBILITY_PROBLEMS.unknown);
        expect(shown()?.isPrivate).toBe(false);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats an answer without this group as no answer', async () => {
    list(false);
    relay.applies = () => {};
    for (const records of [[], [record(true, 100, 'another')]]) {
      relay.records = records;
      expect(await changeGroupVisibility('soup', 'private')).toBe(VISIBILITY_PROBLEMS.unknown);
      expect(shown()?.isPrivate).toBe(false);
    }
  });

  it('reads the group back after a failed publish too', async () => {
    list(false);
    relay.refuses = () => true;
    expect(await changeGroupVisibility('soup', 'private')).toBe(VISIBILITY_PROBLEMS.stillPublic);
    // The change was made and only the answer got lost.
    relay.records = [record(true, 200)];
    expect(await changeGroupVisibility('soup', 'private')).toBeNull();
    expect(shown()?.isPrivate).toBe(true);
  });

  it('believes the newest record, and "public" when two are from the same second', async () => {
    list(false);
    relay.applies = () => {};
    for (const [records, isPrivate] of [
      [[record(true, 200), record(false, 100)], true],
      [[record(true, 100), record(false, 200)], false],
      [[record(true, 200), record(false, 200)], false],
      [[record(false, 200), record(true, 200)], false]
    ] as const) {
      relay.records = [...records];
      await changeGroupVisibility('soup', 'private');
      expect(shown()?.isPrivate).toBe(isPrivate);
    }
  });
});

describe('creating a group', () => {
  // The relay makes every group private and names it by its id at first.
  const relayMakes = (isPrivate: boolean) => {
    relay.applies = () => {
      relay.records = [record(isPrivate, 200, relay.sent[0].tags[0][1])];
    };
  };

  it('"private" sends it and shows what the relay has', async () => {
    relayMakes(true);
    const { groupId, problem, notice } = await startGroup('Bread', '', 'private');
    expect(notice).toBeNull();
    expect(visibilityTags()).toEqual(['private']);
    expect(problem).toBeNull();
    expect(shown(groupId)).toMatchObject({ name: 'Bread', isPrivate: true });
  });

  it('"public" sends nothing about it and shows what the relay has', async () => {
    relayMakes(true);
    const { groupId, problem, notice } = await startGroup('Bread', 'Loaves', 'public');
    expect(notice).toBe(STARTS_PRIVATE);
    expect(visibilityTags()).toEqual([]);
    expect(problem).toBeNull();
    expect(shown(groupId)).toMatchObject({ name: 'Bread', about: 'Loaves', isPrivate: true });
  });

  it('"public" says it starts private only when the relay has said so', async () => {
    relayMakes(false);
    expect(await startGroup('Bread', '', 'public')).toMatchObject({ problem: null, notice: null });
    relay.applies = () => {};
    relay.records = [];
    expect(await startGroup('Rice', '', 'public')).toMatchObject({ problem: null, notice: null });
  });

  it('says so when a private group is not confirmed', async () => {
    relayMakes(false);
    const open = await startGroup('Bread', '', 'private');
    expect(open.problem).toBe(VISIBILITY_PROBLEMS.stillPublic);
    expect(shown(open.groupId)?.isPrivate).toBe(false);

    relay.applies = () => {};
    relay.records = [];
    const unread = await startGroup('Rice', '', 'private');
    expect(unread.problem).toBe(VISIBILITY_PROBLEMS.unknown);
    expect(shown(unread.groupId)?.isPrivate).toBe(false);
  });
});
