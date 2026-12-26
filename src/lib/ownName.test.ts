// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { lookupOwnName, rememberOwnName } from './ownName';

const ME = 'a'.repeat(64);
const server = vi.fn();
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('fetch', server);
  server.mockReset().mockImplementation(async () => Response.json({ name: 'old' }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('asks our server', async () => {
  expect(await lookupOwnName(ME)).toEqual({ known: true, name: 'old', builtIn: false });
  server.mockResolvedValueOnce(Response.json({ name: null }));
  expect(await lookupOwnName(ME)).toEqual({ known: true, name: null, builtIn: false });
  server.mockResolvedValueOnce(Response.json({ name: 'seth', builtIn: true }));
  expect(await lookupOwnName(ME)).toEqual({ known: true, name: 'seth', builtIn: true });
});

it("doesn't know when the answer is missing or wrong, which isn't the same as no name", async () => {
  for (const reply of [
    async () => Response.json({ error: 'x' }, { status: 503 }),
    async () => Response.json({}),
    async () => new Response('<html>'),
    () => Promise.reject(new TypeError('offline'))
  ]) {
    server.mockImplementationOnce(reply);
    expect(await lookupOwnName(ME)).toEqual({ known: false });
  }
});

it('trusts a name saved here until our server has caught up, for that account only', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 0 });
  rememberOwnName(ME, 'new');
  vi.setSystemTime(5 * 60_000 + 1000);
  expect(await lookupOwnName(ME)).toMatchObject({ name: 'new' });
  expect(await lookupOwnName('b'.repeat(64))).toMatchObject({ name: 'old' });
  vi.setSystemTime(6 * 60_000);
  expect(await lookupOwnName(ME)).toMatchObject({ name: 'old' });
  localStorage.setItem('zc_saved_name', '{broken');
  expect(await lookupOwnName(ME)).toMatchObject({ name: 'old' });
});
