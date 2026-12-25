import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Who can read a group is the relay's setting. The list shows what the relay's
 * record says after a change, never only what the admin tapped.
 * Made-up groups and a made-up relay; nothing here opens a connection.
 */
type Tags = string[][];

interface FakeRelay {
  sent: { kind: number; tags: Tags; at: number }[];
  asked: { filter: unknown; options: Record<string, unknown> }[];
  /** The records the relay answers with, or null for no answer. */
  records: { created_at: number; tags: Tags }[] | null;
  /** Why the relay takes no change, or null when it does. */
  fails: () => string | null;
  /** The admin cancels the signing prompt. */
  cancels: boolean;
  /** What the relay does with a change it takes. */
  applies: (tags: Tags) => void;
}

const relay: FakeRelay = vi.hoisted(() => ({
  sent: [],
  asked: [],
  records: [],
  fails: () => null,
  cancels: false,
  applies: () => {}
}));

const saved: object[] = vi.hoisted(() => []);

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/groupCacheStorage', () => ({
  groupCache: { saveMetadata: async (meta: object) => saved.push(meta), clearAll: async () => {} }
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
    async sign() {
      if (relay.cancels) throw new Error('User rejected');
    }
    async publish() {
      relay.sent.push({ kind: this.kind, tags: this.tags, at: Date.now() });
      const reason = relay.fails();
      if (reason) {
        // As the real one: each relay's own reason is in `errors`.
        const errors = new Map([[{}, new Error(reason)]]);
        throw Object.assign(new Error('Not enough relays received the event'), { errors });
      }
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
import { editGroupMetadata as edit } from '$lib/nip29';
import {
  changeGroupVisibility as change,
  clearGroups,
  setGroupMetadata,
  sortedGroups,
  startGroup as start,
  namingGroup as named,
  VISIBILITY_PROBLEMS
} from './groups';

/** Let the waits pass on a made-up clock. */
async function pass<T>(work: Promise<T>): Promise<T> {
  await vi.advanceTimersByTimeAsync(20_000);
  return work;
}
const changeGroupVisibility = (...args: Parameters<typeof change>) => pass(change(...args));
const startGroup = (...args: Parameters<typeof start>) => pass(start(...args));
const editGroupMetadata = (...args: Parameters<typeof edit>) => pass(edit(...args));

const REFUSED = 'restricted: group admin access required';
const NO_ANSWER = 'Timeout: 2500ms';

const record = (isPrivate: boolean, created_at = 100, id = 'soup') => ({
  created_at,
  tags: [['d', id], ['name', 'Soup'], ...(isPrivate ? [['private']] : []), ['closed']]
});
const shown = (id = 'soup') => get(sortedGroups).find((g) => g.id === id);
const shownOf = (isPrivate: boolean) => ({
  id: 'soup',
  name: 'Soup',
  picture: '',
  about: '',
  isPrivate,
  isClosed: true,
  isRestricted: false
});
const list = (isPrivate: boolean) => setGroupMetadata(shownOf(isPrivate));
const visibilityTags = () =>
  relay.sent
    .filter((e) => e.kind === 9002)
    .flatMap((e) => e.tags.map((t) => t[0]))
    .filter((t) => ['public', 'private', 'restricted', 'unrestricted', 'open'].includes(t));

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  clearGroups();
  relay.sent.length = relay.asked.length = saved.length = 0;
  relay.records = [record(false)];
  relay.fails = () => null;
  relay.cancels = false;
  let now = 200;
  relay.applies = (tags) => {
    // Like the Pantry: only an edit that names the setting changes it.
    for (const [name] of tags) {
      if (name === 'private' || name === 'public')
        relay.records = [record(name === 'private', ++now)];
    }
  };
});

afterEach(() => {
  vi.useRealTimers();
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

  it('says the old setting is still there only when the relay refused', async () => {
    relay.fails = () => REFUSED;
    list(false);
    expect(await changeGroupVisibility('soup', 'private')).toBe(named(VISIBILITY_PROBLEMS.stillPublic, 'Soup'));
    expect(shown()?.isPrivate).toBe(false);
    expect(relay.asked).toHaveLength(1);
    relay.records = [record(true, 150)];
    expect(await changeGroupVisibility('soup', 'public')).toBe(named(VISIBILITY_PROBLEMS.stillPrivate, 'Soup'));
    expect(shown()?.isPrivate).toBe(true);
    expect(relay.asked).toHaveLength(2);
  });

  it('leaves the lock as it was when signing is cancelled, and sends nothing', async () => {
    relay.cancels = true;
    for (const [records, says] of [
      [[record(true)], named(VISIBILITY_PROBLEMS.stillPrivate, 'Soup')],
      [null, named(VISIBILITY_PROBLEMS.unknown, 'Soup')]
    ] as const) {
      relay.records = records && [...records];
      list(true);
      relay.asked.length = 0;
      expect(await changeGroupVisibility('soup', 'public')).toBe(says);
      expect(relay.asked).toHaveLength(1);
      expect(shown()?.isPrivate).toBe(true);
    }
    clearGroups();
    list(false);
    relay.records = [record(false)];
    expect(await changeGroupVisibility('soup', 'private')).toBe(named(VISIBILITY_PROBLEMS.stillPublic, 'Soup'));
    expect(shown()?.isPrivate).toBe(false);
    expect(relay.sent).toEqual([]);
    // The next one isn't held up by it.
    relay.cancels = false;
    expect(await changeGroupVisibility('soup', 'private')).toBeNull();
  });

  it('has nothing to say when the relay refused but already has that setting', async () => {
    relay.fails = () => REFUSED;
    list(false);
    relay.records = [record(true)];
    expect(await changeGroupVisibility('soup', 'private')).toBeNull();
    expect(shown()?.isPrivate).toBe(true);
  });

  it('reads again, then says nobody knows and shows "public", in any other mismatch', async () => {
    relay.applies = () => {};
    let time = 100;
    for (const answer of [null, NO_ANSWER, 'error: something broke']) {
      relay.fails = () => answer;
      for (const asked of ['private', 'public'] as const) {
        relay.records = [record(asked === 'public', ++time)];
        relay.asked.length = 0;
        list(asked === 'public');
        expect(await changeGroupVisibility('soup', asked)).toBe(named(VISIBILITY_PROBLEMS.unknown, 'Soup'));
        expect(relay.asked).toHaveLength(2);
        expect(shown()?.isPrivate).toBe(false);
      }
    }
  });

  it('believes the second reading', async () => {
    for (const asked of ['private', 'public'] as const) {
      const before = asked === 'public';
      list(before);
      relay.records = [record(before, before ? 300 : 100)];
      relay.applies = () => {
        setTimeout(() => (relay.records = [record(!before, before ? 400 : 200)]), 1000);
      };
      expect(await changeGroupVisibility('soup', asked)).toBeNull();
      expect(shown()?.isPrivate).toBe(!before);
    }
  });

  it('an old record cannot bring the lock back after "public"', async () => {
    const old = { ...shownOf(true), recordedAt: 100 };
    setGroupMetadata(old);
    relay.records = [record(true)];
    relay.applies = () => {};
    expect(await changeGroupVisibility('soup', 'public')).toBe(named(VISIBILITY_PROBLEMS.unknown, 'Soup'));
    // The list syncs with the relay again, now and at the next visit.
    setGroupMetadata(old);
    setGroupMetadata({ ...old, recordedAt: 99 });
    expect(shown()?.isPrivate).toBe(false);
    expect(saved.at(-1)).toMatchObject({ isPrivate: false, recordedAt: 100 });
    // Nor does it count as the answer to a later "private".
    expect(await changeGroupVisibility('soup', 'private')).toBe(named(VISIBILITY_PROBLEMS.unknown, 'Soup'));
    expect(shown()?.isPrivate).toBe(false);
    // A newer one that says private does.
    setGroupMetadata({ ...old, recordedAt: 101 });
    expect(shown()?.isPrivate).toBe(true);
  });

  it('nor when nothing could be read after "public"', async () => {
    list(true);
    relay.records = null;
    relay.applies = () => {};
    expect(await changeGroupVisibility('soup', 'public')).toBe(named(VISIBILITY_PROBLEMS.unknown, 'Soup'));
    setGroupMetadata({ ...shownOf(true), recordedAt: 100 });
    expect(shown()?.isPrivate).toBe(false);
  });

  it('leaves more than a second between any two edits to one group', async () => {
    list(false);
    const edits = [
      edit('soup', { name: 'Stew' }),
      edit('soup', { picture: 'https://example.com/a.png' }),
      change('soup', 'private')
    ];
    // Another group doesn't wait for this one.
    edits.push(edit('bread', { name: 'Bread' }));
    await pass(Promise.all(edits));
    const at = (id: string) => relay.sent.filter((e) => e.tags[0][1] === id).map((e) => e.at);
    const [name, picture, privacy] = at('soup');
    expect(picture - name).toBeGreaterThan(1000);
    expect(privacy - picture).toBeGreaterThan(1000);
    expect(at('bread')[0]).toBe(name);
  });

  it('an edit that failed neither blocks the next one nor shortens the wait', async () => {
    relay.fails = () => NO_ANSWER;
    const failed = expect(edit('soup', { name: 'Stew' })).rejects.toThrow();
    const next = change('soup', 'private');
    await pass(failed);
    await next;
    expect(relay.sent[1].at - relay.sent[0].at).toBeGreaterThan(1000);
  });

  it('never shows "private" when nothing can be read back', async () => {
    relay.applies = () => {};
    relay.records = null;
    for (const answer of [null, NO_ANSWER, REFUSED]) {
      relay.fails = () => answer;
      for (const asked of ['private', 'public'] as const) {
        list(asked === 'public');
        expect(await changeGroupVisibility('soup', asked)).toBe(named(VISIBILITY_PROBLEMS.unknown, 'Soup'));
        expect(shown()?.isPrivate).toBe(false);
      }
    }
  });

  it('treats an answer without this group as no answer', async () => {
    list(false);
    relay.applies = () => {};
    for (const records of [[], [record(true, 100, 'another')]]) {
      relay.records = records;
      expect(await changeGroupVisibility('soup', 'private')).toBe(named(VISIBILITY_PROBLEMS.unknown, 'Soup'));
      expect(shown()?.isPrivate).toBe(false);
    }
  });

  it('reads the group back after a failed publish too', async () => {
    list(false);
    // The change was made and only the answer got lost.
    relay.fails = () => NO_ANSWER;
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
      clearGroups();
      list(false);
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
    expect(notice).toBe('"Bread" starts out private. You can make it public from its menu.');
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
    expect(open.problem).toBe(named(VISIBILITY_PROBLEMS.unknown, 'Bread'));
    expect(shown(open.groupId)?.isPrivate).toBe(false);

    relay.fails = () => (visibilityTags().length ? REFUSED : null);
    relay.sent.length = 0;
    const refused = await startGroup('Cake', '', 'private');
    expect(refused.problem).toBe(named(VISIBILITY_PROBLEMS.stillPublic, 'Cake'));
    expect(shown(refused.groupId)?.isPrivate).toBe(false);

    relay.fails = () => null;
    relay.applies = () => {};
    relay.records = [];
    const unread = await startGroup('Rice', '', 'private');
    expect(unread.problem).toBe(named(VISIBILITY_PROBLEMS.unknown, 'Rice'));
    expect(shown(unread.groupId)?.isPrivate).toBe(false);
  });

  it('leaves more than a second between creating, naming and making it private', async () => {
    relayMakes(true);
    await startGroup('Bread', '', 'private');
    expect(relay.sent.map((e) => e.kind)).toEqual([9007, 9002, 9002]);
    const [created, named, hidden] = relay.sent.map((e) => e.at);
    expect(named - created).toBeGreaterThan(1000);
    expect(hidden - named).toBeGreaterThan(1000);
  });
});

describe('the group in a message', () => {
  it('is called by its name', () => {
    expect(named(VISIBILITY_PROBLEMS.stillPublic, 'Soup')).toBe(
      '"Soup" is still public. The change didn\'t go through. Please try again.'
    );
    expect(named(VISIBILITY_PROBLEMS.stillPrivate, 'Soup')).toMatch(/^"Soup" is still private\. /);
    expect(named(VISIBILITY_PROBLEMS.unknown, ' $& \n soup ')).toBe(
      'We couldn\'t confirm this change. Treat "$& soup" as public until you see the lock.'
    );
  });
  it('stays "this group" without one, and a long name is cut', () => {
    for (const none of [undefined, '', '  ']) {
      expect(named(VISIBILITY_PROBLEMS.unknown, none)).toBe(VISIBILITY_PROBLEMS.unknown);
    }
    expect(named(VISIBILITY_PROBLEMS.stillPublic, '🍲'.repeat(41))).toMatch(
      new RegExp(`^"${'🍲'.repeat(40)}…" is still public`, 'u')
    );
  });
});
