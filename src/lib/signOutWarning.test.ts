import { beforeEach, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

const { publishQueue } = vi.hoisted(() => ({ publishQueue: { countUnsent: vi.fn() } }));
vi.mock('$lib/publishQueue', () => ({ publishQueue }));
import { okToSignOut, signOutWarning } from './signOutWarning';

beforeEach(() => vi.spyOn(console, 'warn').mockImplementation(() => {}));

it('nothing unsent: no question', async () => {
  publishQueue.countUnsent.mockResolvedValue(0);
  expect(await okToSignOut()).toBe(true);
  expect(get(signOutWarning)).toBe(null);
});

it('something unsent: waits for the answer', async () => {
  publishQueue.countUnsent.mockResolvedValue(2);
  for (const answer of [false, true]) {
    const asked = okToSignOut();
    await vi.waitFor(() => expect(get(signOutWarning)?.count).toBe(2));
    get(signOutWarning)!.answer(answer);
    expect(await asked).toBe(answer);
    expect(get(signOutWarning)).toBe(null);
  }
});

it("a queue that can't be read doesn't keep anyone signed in", async () => {
  publishQueue.countUnsent.mockRejectedValue(new Error('locked'));
  expect(await okToSignOut()).toBe(true);
});
