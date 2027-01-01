import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

/**
 * NIP-17 is the default only for someone with a NIP-17 inbox. Anyone else may
 * never see the message, and the sender gets no error.
 */

const h = vi.hoisted(() => ({
  method: 'nip44' as 'nip44' | 'nip04' | null,
  fetchEvents: null as unknown as ReturnType<typeof vi.fn>
}));

vi.mock('$app/environment', () => ({ browser: true, dev: false }));
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable({ fetchEvents: (...args: unknown[]) => h.fetchEvents(...args) }),
    userPublickey: writable(''),
    ensureNdkConnected: async () => {}
  };
});
vi.mock('$lib/encryptionService', () => ({
  encrypt: vi.fn(),
  decrypt: vi.fn(),
  getBestEncryptionMethod: () => h.method
}));

import { createDmProtocol } from './dmProtocol';

const ME = '1'.repeat(64);
const ALICE = 'a'.repeat(64);
const BOB = 'b'.repeat(64);

type FakeEvent = { kind: number; tags: string[][] };
type Filter = { kinds: number[]; authors: string[] };

const INBOX: FakeEvent = { kind: 10050, tags: [['relay', 'wss://inbox.example']] };

/** Relays that hold these events, by author and kind. */
function relaysHold(events: Record<string, FakeEvent[]>) {
  h.fetchEvents = vi.fn(
    async (f: Filter) =>
      new Set((events[f.authors[0]] ?? []).filter((e) => f.kinds.includes(e.kind)))
  );
}

/** Lookups that answer only when the test says so. */
function heldLookups() {
  const answer: Record<string, (events: FakeEvent[]) => void> = {};
  h.fetchEvents = vi.fn(
    (f: Filter) =>
      new Promise((resolve) => {
        answer[f.authors[0]] = (events) => resolve(new Set(events));
      })
  );
  return answer;
}

const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  h.method = 'nip44';
  relaysHold({});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('createDmProtocol', () => {
  async function defaultFor(recipient = ALICE) {
    const p = createDmProtocol();
    p.start(recipient, ME);
    await settle();
    return get(p);
  }

  it('uses NIP-17 when the login supports it and the recipient has an inbox', async () => {
    relaysHold({ [ALICE]: [INBOX] });
    expect(await defaultFor()).toBe('nip17');
  });

  it('uses NIP-04 when the recipient has no inbox', async () => {
    expect(await defaultFor()).toBe('nip04');
    expect(h.fetchEvents).toHaveBeenCalled();
  });

  it('does not count a kind 10002 relay list as an inbox', async () => {
    relaysHold({ [ALICE]: [{ kind: 10002, tags: [['r', 'wss://read.example']] }] });
    expect(await defaultFor()).toBe('nip04');
  });

  it('uses NIP-04 when the inbox event lists no usable relay', async () => {
    for (const tags of [[], [['relay', '']], [['relay', 'nope']], [['r', 'wss://x.example']]]) {
      relaysHold({ [ALICE]: [{ kind: 10050, tags }] });
      expect(await defaultFor()).toBe('nip04');
    }
  });

  it('uses NIP-04 when the lookup fails', async () => {
    h.fetchEvents = vi.fn(async () => {
      throw new Error('relay down');
    });
    expect(await defaultFor()).toBe('nip04');
  });

  it('uses NIP-04 when the login does not support NIP-17', async () => {
    relaysHold({ [ALICE]: [INBOX] });
    h.method = 'nip04';
    expect(await defaultFor()).toBe('nip04');
  });

  it('stays on NIP-04 while the lookup runs', async () => {
    const answer = heldLookups();
    const p = createDmProtocol();
    p.start(ALICE, ME);
    await settle();
    expect(get(p)).toBe('nip04');

    answer[ALICE]([INBOX]);
    await settle();
    expect(get(p)).toBe('nip17');
  });

  it('keeps the format the sender picked when the lookup answers late', async () => {
    const answer = heldLookups();
    const p = createDmProtocol();
    p.start(ALICE, ME);
    await settle();
    p.toggle();
    p.toggle(); // back to NIP-04, on purpose
    answer[ALICE]([INBOX]);
    await settle();
    expect(get(p)).toBe('nip04');
  });

  it('keeps a NIP-17 pick when the late answer is no inbox', async () => {
    const answer = heldLookups();
    const p = createDmProtocol();
    p.start(ALICE, ME);
    await settle();
    p.toggle();
    answer[ALICE]([]);
    await settle();
    expect(get(p)).toBe('nip17');
  });

  it('ignores a late answer for the previous conversation', async () => {
    const answer = heldLookups();
    const p = createDmProtocol();
    p.start(ALICE, ME);
    await settle();
    p.start(BOB, ME);
    await settle();
    answer[ALICE]([INBOX]);
    await settle();
    expect(get(p)).toBe('nip04');

    answer[BOB]([INBOX]);
    await settle();
    expect(get(p)).toBe('nip17');
  });

  it('does not carry NIP-17 into the next conversation', async () => {
    relaysHold({ [ALICE]: [INBOX] });
    const p = createDmProtocol();
    p.start(ALICE, ME);
    await settle();
    expect(get(p)).toBe('nip17');

    p.start(BOB, ME);
    expect(get(p)).toBe('nip04');
    await settle();
    expect(get(p)).toBe('nip04');
  });

  it('starts over when the account changes', async () => {
    relaysHold({ [ALICE]: [INBOX] });
    const p = createDmProtocol();
    p.start(ALICE, ME);
    await settle();
    h.method = 'nip04';
    p.start(ALICE, BOB);
    expect(get(p)).toBe('nip04');
    await settle();
    expect(get(p)).toBe('nip04');
  });

  it('keeps the pick when started again for the same conversation', async () => {
    relaysHold({ [ALICE]: [INBOX] });
    const p = createDmProtocol();
    p.start(ALICE, ME);
    await settle();
    p.toggle();
    p.start(ALICE, ME);
    await settle();
    expect(get(p)).toBe('nip04');
  });
});
