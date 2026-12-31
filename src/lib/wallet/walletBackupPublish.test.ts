import { beforeEach, expect, it, vi } from 'vitest';
import type { NDKEvent } from '@nostr-dev-kit/ndk';

// Which relays a backup goes to, and what a deletion can promise. Fake relays: `copy`
// is what each still hands out, `null` when it doesn't answer.

const h = vi.hoisted(() => ({
  copy: {} as Record<string, object | null | undefined>,
  sets: [] as string[][],
  timeouts: [] as number[]
}));
vi.mock('$lib/nostr', () => ({ getCurrentRelays: () => ['wss://app.example/'] }));
vi.mock('$lib/savedList', () => ({
  discoverOwnWriteRelays: async () => ({
    status: 'known',
    write: ['wss://mine.example', 'wss://app.example']
  }),
  publishUntilAcked: async (_e: unknown, set: { size: number }, ms: number) => {
    h.timeouts.push(ms);
    if (!set.size) throw new Error('none');
  }
}));
vi.mock('@nostr-dev-kit/ndk', () => ({
  NDKRelaySet: {
    fromRelayUrls: (urls: string[]) => {
      h.sets.push(urls);
      return new Set(urls);
    }
  }
}));
vi.mock('./walletBackupSearch', async () => ({
  ...((await vi.importActual('./walletBackupSearch')) as object),
  askRelay: async (url: string, _f: unknown, onEvent: (e: object) => void) => {
    const copy = h.copy[url.replace(/\/$/, '')];
    if (copy) onEvent(copy);
    return copy !== null;
  }
}));

import { deleteBackup, saveBackup } from './walletBackupPublish';

const ME = 'a'.repeat(64);
const TAG = 'zapcooking-nwc-backup';
const kept = { pubkey: ME, created_at: 1, content: 'secret', tags: [['d', TAG]] };
/** A deletion that these relays confirm. */
const deletion = (...confirm: string[]) =>
  ({
    kind: 30078,
    publish: async () => {
      if (!confirm.length) throw new Error('Not enough relays received the event');
      return new Set(confirm.map((url) => ({ url })));
    }
  }) as unknown as NDKEvent;
const remove = (...confirm: string[]) => deleteBackup(deletion(...confirm), ME, {} as never, TAG);

beforeEach(() => {
  h.copy = {};
  h.sets.length = h.timeouts.length = 0;
});

it("a backup goes to the account's own relays and the app's, once each, with time for slow ones", async () => {
  await saveBackup({} as NDKEvent, ME, {} as never);
  expect(h.sets).toEqual([['wss://mine.example', 'wss://app.example']]);
  expect(h.timeouts[0]).toBeGreaterThanOrEqual(8000);
});

it('a deletion every relay confirmed', async () => {
  expect(await remove('wss://mine.example/', 'wss://app.example/')).toEqual({
    left: 0,
    unanswered: 0
  });
});

it('counts a relay that still has the backup', async () => {
  h.copy['wss://app.example'] = kept;
  expect(await remove('wss://mine.example')).toEqual({ left: 1, unanswered: 0 });
});

it('a relay that refuses writes but never had it is no reason to worry', async () => {
  expect(await remove('wss://mine.example')).toEqual({ left: 0, unanswered: 0 });
});

it('one that does not answer may still have it', async () => {
  h.copy['wss://app.example'] = null;
  expect(await remove('wss://mine.example')).toEqual({ left: 0, unanswered: 1 });
});

it('fails when no relay confirmed it', async () => {
  await expect(remove()).rejects.toThrow("couldn't be deleted");
});
