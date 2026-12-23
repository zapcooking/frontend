import { beforeEach, expect, it, vi } from 'vitest';
import type { NDKEvent } from '@nostr-dev-kit/ndk';

const { publishWithRetry } = vi.hoisted(() => ({ publishWithRetry: vi.fn() }));
vi.mock('$lib/publishQueue', () => ({ publishQueue: { publishWithRetry } }));
vi.mock('$lib/powMiner', () => ({
  minePowIntoEvent: async () => {},
  powCancel: () => {},
  isPowCanceled: () => false
}));

import { startMinedPost } from './minedPost';

const storage = new Map<string, string>();
beforeEach(() => {
  storage.clear();
  storage.set('draft', 'soup');
  vi.stubGlobal('localStorage', { removeItem: (key: string) => void storage.delete(key) });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

const event = { id: '', sign: async () => {} } as unknown as NDKEvent;
const mine = () => startMinedPost({ event, bits: 8, relayMode: 'all', draftKey: 'draft' });

/** The queue saves the post, the cook writes the next note, then the post is over. */
const savedThen = (result: object) =>
  publishWithRetry.mockImplementation(async (...args: unknown[]) => {
    (args[4] as () => void)();
    expect(storage.has('draft')).toBe(false);
    storage.set('draft', 'the next note');
    return result;
  });

for (const result of [
  { success: true, queued: false },
  { success: false, queued: true }
])
  it(`leaves the next note's draft alone: ${JSON.stringify(result)}`, async () => {
    savedThen(result);
    await mine();
    expect(storage.get('draft')).toBe('the next note');
  });

it("could not be saved first: the draft goes once it's sent, and stays if it fails", async () => {
  publishWithRetry.mockResolvedValue({ success: false, queued: false });
  await mine();
  expect(storage.get('draft')).toBe('soup');
  publishWithRetry.mockResolvedValue({ success: true, queued: false });
  await mine();
  expect(storage.has('draft')).toBe(false);
});
