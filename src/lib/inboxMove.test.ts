import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Event, Filter } from 'nostr-tools';
import { get } from 'svelte/store';
import type { Answer } from './inboxClient';

const own = vi.hoisted(() => ({
  value: { status: 'known', write: ['wss://a', 'wss://b'] } as any
}));
vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable({}), userPublickey: writable('me') };
});
vi.mock('$lib/savedList', () => ({
  discoverOwnWriteRelays: async () => own.value,
  queryRelayNewest: vi.fn(),
  publishUntilAcked: vi.fn(),
  signWithin: vi.fn()
}));
vi.mock('$lib/nip65Routing', () => ({
  listRelayUrlsFrom: async (w: string[]) => [...w, 'wss://c']
}));

import { queryRelayNewest } from '$lib/savedList';
import { NO_LOGIN } from './inboxClient';
import {
  OUR_INBOX_RELAY as OURS,
  checkInbox,
  copyMessages,
  inboxMove,
  inboxStatus,
  movedTags,
  readInboxList,
  resetInboxMove,
  testInbox
} from './inboxMove';

const CLOSING = 'wss://auth.nostr1.com';
const relayTag = (url: string) => ['relay', url];

describe('who is offered the move', () => {
  const cases: [string, string[][], object][] = [
    ['only the closing inbox', [relayTag(CLOSING)], { kind: 'move', others: false }],
    [
      'written differently',
      [relayTag('WSS://Auth.Nostr1.com:443/')],
      { kind: 'move', others: false }
    ],
    [
      'closing and another',
      [relayTag(CLOSING), relayTag('wss://x')],
      { kind: 'move', others: true }
    ],
    ['already moved', [relayTag(OURS)], { kind: 'moved' }],
    ['another inbox', [relayTag('wss://x')], { kind: 'none' }],
    ['no inbox', [], { kind: 'none' }]
  ];
  for (const [name, tags, expected] of cases) {
    it(name, () => expect(inboxStatus(tags)).toEqual(expected));
  }
});

describe('the new list', () => {
  it('puts ours where the closing one was and keeps everything else', () => {
    const tags = [
      ['alt', 'x'],
      relayTag('wss://x'),
      relayTag(CLOSING),
      ['odd'],
      relayTag('wss://y')
    ];
    expect(movedTags(tags)).toEqual([
      ['alt', 'x'],
      relayTag('wss://x'),
      relayTag(OURS),
      ['odd'],
      relayTag('wss://y')
    ]);
    expect(tags[2]).toEqual(relayTag(CLOSING));
  });
  it('never lists ours twice', () => {
    expect(movedTags([relayTag(CLOSING), relayTag(`${CLOSING}/`)])).toEqual([relayTag(OURS)]);
    expect(movedTags([relayTag(OURS), relayTag(CLOSING)])).toEqual([relayTag(OURS)]);
  });
});

describe('reading the current list', () => {
  const list = (created_at: number, extra = {}) => ({
    created_at,
    tags: [],
    pubkey: 'me',
    kind: 10050,
    ...extra
  });
  const from = (answers: Record<string, any>) => async (url: string) => {
    const a = answers[url.replace(/\/$/, '')];
    return a === undefined ? { url, ok: false, list: null } : { url, ok: true, list: a };
  };
  beforeEach(() => {
    own.value = { status: 'known', write: ['wss://a', 'wss://b'] };
    resetInboxMove();
  });

  it('takes the newest, even from the closing relay', async () => {
    const read = await readInboxList(
      'me',
      from({ 'wss://a': list(1), 'wss://b': null, [CLOSING]: list(9) })
    );
    expect(read?.list?.created_at).toBe(9);
  });
  it("won't guess when too few relays answered", async () => {
    expect(await readInboxList('me', from({ 'wss://a': list(1) }))).toBeNull();
    // Inbox relays that have nothing prove nothing.
    expect(
      await readInboxList('me', from({ 'wss://a': list(1), [CLOSING]: null, [OURS]: null }))
    ).toBeNull();
    own.value = { status: 'unknown' };
    expect(await readInboxList('me', from({ 'wss://a': list(1), 'wss://b': null }))).toBeNull();
  });
  it('remembers the newest, even from a read that had too few answers', async () => {
    expect(await readInboxList('me', from({ 'wss://a': list(9) }))).toBeNull();
    const older = from({ 'wss://a': list(1), 'wss://b': list(1) });
    expect((await readInboxList('me', older))?.list?.created_at).toBe(9);
    const yours = from({ 'wss://a': null, 'wss://b': null });
    expect((await readInboxList('you', yours))?.list).toBeNull();
  });
  it("ignores someone else's list", async () => {
    const read = await readInboxList(
      'me',
      from({ 'wss://a': list(5, { pubkey: 'you' }), 'wss://b': list(1) })
    );
    expect(read?.list?.created_at).toBe(1);
  });
});

describe('testing our relay', () => {
  it('passes only when the message comes back', async () => {
    const sent: Event[] = [];
    const publish = async (e: Event) => (sent.push(e), { ok: true as const });
    const back = (events: Event[]) =>
      ({ publish, query: async () => ({ complete: true, events }) }) as any;
    expect((await testInbox(back([]), 'me')).ok).toBe(false);
    const works = { publish, query: async () => ({ complete: true, events: sent }) } as any;
    expect((await testInbox(works, 'me')).ok).toBe(true);
    expect(sent[0].pubkey).not.toBe('me');
    expect(sent[0].tags.map((t) => t[0])).toEqual(['p', 'expiration']);
  });
});

/** A relay holding `stored`, which answers at most `cap` at a time. */
function oldRelay(stored: Event[], cap = 1000) {
  const asked: Filter[] = [];
  return {
    asked,
    query: async (f: Filter): Promise<Answer> => {
      asked.push(f);
      if (asked.length > 500) throw new Error('never ends');
      const events = stored
        .filter((e) => f.until === undefined || e.created_at <= f.until)
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, Math.min(cap, f.limit ?? cap));
      return { complete: true, events };
    },
    publish: async () => ({ ok: true as const })
  };
}
function newRelay(answer: (e: Event, n: number) => any = () => ({ ok: true })) {
  const tries = new Map<string, number>();
  const kept = new Set<string>();
  return {
    kept,
    tries,
    query: async (): Promise<Answer> => ({ complete: true, events: [] }),
    publish: async (e: Event) => {
      const n = (tries.get(e.id) ?? 0) + 1;
      tries.set(e.id, n);
      const r = answer(e, n);
      if (r.ok) kept.add(e.id);
      return r;
    }
  };
}
const message = (id: string, created_at: number, content = '') =>
  ({ id, kind: 1059, created_at, content, tags: [['p', 'me']], pubkey: 'x', sig: 's' }) as Event;
const fast = { spacingMs: 0, retryMs: 0 };

describe('copying old messages', () => {
  it('copies every one, whatever the page size and even with many in one second', async () => {
    const stored = [
      ...Array.from({ length: 30 }, (_, i) => message(`a${i}`, 1000 - i)),
      ...Array.from({ length: 9 }, (_, i) => message(`b${i}`, 500)),
      message('oldest', 0)
    ];
    for (const cap of [10, 1000]) {
      const to = newRelay();
      const report = await copyMessages(oldRelay(stored, cap), to, 'me', fast);
      expect(report).toEqual({ copied: 40, tooLarge: 0, failed: 0, finished: true });
      expect(to.kept.size).toBe(40);
    }
  });

  it('ends when more share one second than a page holds', async () => {
    const stored = Array.from({ length: 25 }, (_, i) => message(`${i}`, i < 20 ? 0 : 5));
    const report = await copyMessages(oldRelay(stored, 10), newRelay(), 'me', fast);
    expect(report.finished).toBe(true);
  });

  it('counts messages too large for our relay without sending them', async () => {
    const to = newRelay();
    const stored = [message('big', 2, 'é'.repeat(33_000)), message('fits', 1, 'x'.repeat(60_000))];
    expect(await copyMessages(oldRelay(stored), to, 'me', fast)).toMatchObject({
      copied: 1,
      tooLarge: 1
    });
    expect([...to.tries.keys()]).toEqual(['fits']);
  });

  it('tries again when told to slow down, but not when refused', async () => {
    const to = newRelay((e, n) =>
      e.id === 'no'
        ? { ok: false, reason: 'invalid: bad' }
        : n < 3
          ? { ok: false, reason: 'rate-limited: too many messages, slow down' }
          : { ok: true }
    );
    const report = await copyMessages(
      oldRelay([message('no', 2), message('slow', 1)]),
      to,
      'me',
      fast
    );
    expect(report).toMatchObject({ copied: 1, failed: 1, finished: true });
    expect(to.tries.get('no')).toBe(1);
  });

  it('logs in again after losing the connection, before sending anything else', async () => {
    const log: string[] = [];
    let loggedIn = false;
    const to = {
      query: async (): Promise<Answer> => {
        await new Promise((r) => setTimeout(r, 5));
        log.push('read');
        loggedIn = true;
        return { complete: true, events: [] };
      },
      publish: async (e: Event) => {
        if (e.id === 'm5' && !log.includes('drop')) {
          log.push('drop');
          loggedIn = false;
          return { ok: false as const, reason: 'disconnected' };
        }
        log.push(loggedIn ? 'sent' : 'sent logged out');
        return { ok: true as const };
      }
    };
    const stored = Array.from({ length: 30 }, (_, i) => message(`m${i}`, 100 - i));
    const report = await copyMessages(oldRelay(stored), to, 'me', fast);
    expect(report).toEqual({ copied: 30, tooLarge: 0, failed: 0, finished: true });
    expect(log.filter((l) => l === 'read')).toHaveLength(2);
    expect(log).not.toContain('sent logged out');
  });

  it('logs in again when told to slow down', async () => {
    let reads = 0;
    const to = newRelay(() =>
      reads < 2 ? { ok: false, reason: 'rate-limited: slow down' } : { ok: true }
    );
    to.query = async () => (reads++, { complete: true, events: [] });
    const report = await copyMessages(oldRelay([message('a', 1)]), to, 'me', fast);
    expect(report).toMatchObject({ copied: 1, failed: 0, finished: true });
  });

  it('stops, instead of failing every message, when our relay is gone', async () => {
    const to = newRelay(() => ({ ok: false, reason: 'disconnected' }));
    let reads = 0;
    to.query = async () =>
      reads++ === 0
        ? { complete: true, events: [] }
        : { complete: false, events: [], reason: 'disconnected' };
    const stored = Array.from({ length: 50 }, (_, i) => message(`m${i}`, 100 - i));
    const report = await copyMessages(oldRelay(stored), to, 'me', fast);
    expect(report).toMatchObject({ copied: 0, failed: 0, finished: false, stopped: 'new-relay' });
  });

  it('stops when our relay is full or the day is used up', async () => {
    for (const reason of [
      'rate-limited: daily storage limit reached, try again later',
      'error: this relay is out of storage, try again later'
    ]) {
      const report = await copyMessages(
        oldRelay([message('a', 1)]),
        newRelay(() => ({ ok: false, reason })),
        'me',
        fast
      );
      expect(report).toMatchObject({ copied: 0, finished: false, stopped: 'full' });
    }
  });

  it("never says it's finished when the old relay stopped answering", async () => {
    const old = oldRelay([]);
    old.query = async () => ({ complete: false, events: [message('a', 1)], reason: 'no answer' });
    const to = newRelay();
    expect(await copyMessages(old, to, 'me', fast)).toMatchObject({
      copied: 1,
      finished: false,
      stopped: 'old-relay'
    });
  });

  it('stops for a declined login on either relay', async () => {
    const declined = {
      ...oldRelay([]),
      query: async () => ({ complete: false, events: [], reason: NO_LOGIN })
    };
    expect((await copyMessages(declined, newRelay(), 'me', fast)).stopped).toBe('login');
    expect((await copyMessages(oldRelay([]), declined, 'me', fast)).stopped).toBe('login');
  });

  it("copies only the member's private messages, and stops when they log out", async () => {
    const other = { ...message('other', 3), tags: [['p', 'you']] };
    const note = { ...message('note', 2), kind: 1 };
    const to = newRelay();
    await copyMessages(oldRelay([other, note, message('mine', 1)]), to, 'me', fast);
    expect([...to.kept]).toEqual(['mine']);
    const after = newRelay();
    const report = await copyMessages(oldRelay([message('a', 1)]), after, 'me', {
      ...fast,
      cancelled: () => true
    });
    expect(report.stopped).toBe('cancelled');
    expect(after.kept.size).toBe(0);
  });
});

describe('the offer on the Messages page', () => {
  const answer = (ok: boolean) => async (url: string) =>
    ({
      url,
      ok,
      list: ok ? { kind: 10050, pubkey: 'me', created_at: 1, tags: [relayTag(CLOSING)] } : null
    }) as any;

  it("appears even while the member's signer is still being set up", async () => {
    resetInboxMove();
    vi.mocked(queryRelayNewest).mockImplementation(answer(true));
    await checkInbox('me');
    expect(get(inboxMove)).toEqual({ step: 'offer', others: false });
  });

  it('is looked for again when the list could not be read the first time', async () => {
    resetInboxMove();
    vi.mocked(queryRelayNewest).mockImplementation(answer(false));
    expect(await checkInbox('me')).toBe(false); // so the site-wide notice tries again
    expect(get(inboxMove)).toEqual({ step: 'hidden' });
    vi.mocked(queryRelayNewest).mockImplementation(answer(true));
    expect(await checkInbox('me')).toBe(true);
    expect(get(inboxMove).step).toBe('offer');
  });
});
