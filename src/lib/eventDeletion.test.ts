import { describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import {
  deleteEvents,
  deletionTemplate,
  isPostToDelete,
  type DeletionSteps
} from './eventDeletion';
import { signAs } from './signAs';
import type { NostrEvent } from './relayCollect';

const NOW = 1_800_000_000;
const key = generateSecretKey();
const me = getPublicKey(key);
const signer = {
  sign: async (e: NostrEvent) => finalizeEvent({ ...e, tags: e.tags }, key).sig
} as never;
const make = (kind: number, tags: string[][] = [], by = key) =>
  finalizeEvent({ kind, created_at: NOW - 10, tags, content: '' }, by) as NostrEvent;
const note = make(1);
const relays = { confirm: ['wss://a', 'wss://b'], also: ['wss://c'] };
const steps = (o: Partial<DeletionSteps> = {}) => ({
  account: me,
  signer,
  currentAccount: () => me,
  relays,
  sign: vi.fn(signAs),
  send: vi.fn(async () => [] as string[]),
  find: vi.fn(async () => [] as string[]),
  now: () => NOW,
  ...o
});

describe('deletionTemplate', () => {
  it('names a note by id, and an addressable event by address as well', () => {
    const article = make(30023, [['d', 'soup']]);
    expect(deletionTemplate([note, article], NOW).tags).toEqual([
      ['a', `30023:${me}:soup`],
      ['e', note.id],
      ['e', article.id],
      ['k', '1'],
      ['k', '30023']
    ]);
  });
});

describe('isPostToDelete', () => {
  it('covers notes, comments and polls, not what has its own Delete', () => {
    for (const kind of [1, 6, 20, 21, 1068, 1111, 6969]) expect(isPostToDelete(kind)).toBe(true);
    for (const kind of [undefined, 0, 3, 22, 10002, 30023, 34236])
      expect(isPostToDelete(kind)).toBe(false);
  });
});

describe('deleteEvents', () => {
  it('is deleted once one relay has it, and says if not all do', async () => {
    const all = await deleteEvents([note], steps({ send: async () => relays.confirm }));
    expect(all).toEqual({ status: 'deleted', everywhere: true });
    const one = await deleteEvents([note], steps({ send: async () => ['wss://a'] }));
    expect(one).toEqual({ status: 'deleted', everywhere: false });
  });

  it('looks for it when no relay answered: the reply may be lost', async () => {
    const find = vi.fn(async () => ['wss://a']);
    expect(await deleteEvents([note], steps({ find }))).toEqual({
      status: 'deleted',
      everywhere: false
    });
    expect((find.mock.calls as unknown as [string, string[]][])[0][1]).toEqual(relays.confirm);
  });

  it('is unconfirmed otherwise, and trying again sends the same event', async () => {
    const s = steps();
    const first = await deleteEvents([note], s);
    if (first.status !== 'unconfirmed') throw new Error(first.status);
    await deleteEvents([note], s, first.signed);
    expect(s.sign).toHaveBeenCalledOnce();
    const sent = (vi.mocked(s.send).mock.calls as unknown as [NostrEvent][]).map((c) => c[0].id);
    expect(sent).toEqual([first.signed.id, first.signed.id]);
  });

  it('sends nothing when signing is refused', async () => {
    const s = steps({ signer: { sign: () => Promise.reject(new Error('no')) } as never });
    expect((await deleteEvents([note], s)).status).toBe('not-signed');
    expect(s.send).not.toHaveBeenCalled();
  });

  it("doesn't ask to sign for someone else's event", async () => {
    const s = steps();
    const theirs = make(1, [], generateSecretKey());
    expect((await deleteEvents([note, theirs], s)).status).toBe('not-signed');
    expect(s.sign).not.toHaveBeenCalled();
  });

  it('sends nothing if the account changes before or while signing', async () => {
    let current = 'other';
    const s = steps({ currentAccount: () => current });
    expect((await deleteEvents([note], s)).status).toBe('stopped');
    expect(s.sign).not.toHaveBeenCalled();
    current = me;
    const during = steps({
      currentAccount: () => current,
      sign: async (...a) => {
        const signed = await signAs(...a);
        current = 'other';
        return signed;
      }
    });
    expect((await deleteEvents([note], during)).status).toBe('stopped');
    expect(during.send).not.toHaveBeenCalled();
  });

  it('refuses a signature from another account', async () => {
    const other = generateSecretKey();
    const s = steps({
      signer: { sign: async (e: NostrEvent) => finalizeEvent(e, other).sig } as never
    });
    expect((await deleteEvents([note], s)).status).toBe('not-signed');
    expect(s.send).not.toHaveBeenCalled();
  });
});
