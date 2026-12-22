import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { kitchenEditorOf } from './kitchenPages';

const MEMBER = { allowed: true, editing: 'yes', name: 'testcook', nameKnown: true };
const asked = vi.fn();

beforeEach(() => {
  asked.mockReset();
  vi.stubGlobal('fetch', asked);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('gives up on a server that never answers, and asks again next time', async () => {
  // A shorter wait than the real one, which is checked below.
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const limit = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(20));
  asked.mockImplementationOnce(
    (_url: string, init?: RequestInit) =>
      new Promise((_done, fail) => {
        init?.signal?.addEventListener('abort', () => fail(new Error('timed out')));
      })
  );
  expect(await kitchenEditorOf('hangs')).toBeNull();
  expect(limit).toHaveBeenCalledWith(8000);
  asked.mockResolvedValueOnce(Response.json(MEMBER));
  expect(await kitchenEditorOf('hangs')).toEqual(MEMBER);
});

it('asks once in a visit, unless a fresh answer is needed', async () => {
  asked.mockImplementation(async () => Response.json(MEMBER));
  await kitchenEditorOf('cook');
  await kitchenEditorOf('cook');
  expect(asked).toHaveBeenCalledTimes(1);
  await kitchenEditorOf('cook', true);
  expect(asked).toHaveBeenCalledTimes(2);
});
