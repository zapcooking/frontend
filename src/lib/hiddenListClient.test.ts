/** Loading the "hide everywhere" list in the browser, and when it can't be loaded. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { hashOf } from './hiddenList';

vi.mock('$app/environment', () => ({ browser: true, dev: false }));

const BAD = 'b'.repeat(64);
const list = (...accounts: string[]) => ({
  version: 1,
  accounts: accounts.map(hashOf),
  posts: [],
  addresses: []
});
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const kept = new Map<string, string>();
let look: () => void = () => {};
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  kept.clear();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v)
  });
  vi.stubGlobal('document', {
    visibilityState: 'visible',
    addEventListener: (_: string, fn: () => void) => (look = fn)
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** The site as a freshly loaded page has it. */
async function pageLoad(server: () => Promise<Response>) {
  vi.resetModules();
  const fetched = vi.fn(server);
  vi.stubGlobal('fetch', fetched);
  const client = await import('./hiddenListClient');
  const { isBlockedPubkey } = await import('./blockedAccounts');
  client.startHiddenList();
  let ready = false;
  void client.hiddenListReady().then(() => (ready = true));
  return { fetched, hidden: () => isBlockedPubkey(BAD), ready: () => ready };
}
const never = () => new Promise<Response>(() => {});
const minutes = (n: number) => vi.setSystemTime(Date.now() + n * 60_000);

it('waits for the list on a first visit', async () => {
  let send: (r: Response) => void = () => {};
  const page = await pageLoad(() => new Promise((done) => (send = done)));
  await vi.advanceTimersByTimeAsync(300);
  expect(page.ready()).toBe(false);
  send(answer(list(BAD)));
  await vi.advanceTimersByTimeAsync(0);
  expect([page.ready(), page.hidden()]).toEqual([true, true]);
});

it('shows the feed after a second when the list is slow and there is no copy', async () => {
  const page = await pageLoad(never);
  await vi.advanceTimersByTimeAsync(999);
  expect(page.ready()).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(page.ready()).toBe(true);
});

it('starts at once with a recent copy', async () => {
  await pageLoad(async () => answer(list(BAD)));
  await vi.advanceTimersByTimeAsync(0);
  minutes(5);
  const page = await pageLoad(never);
  await vi.advanceTimersByTimeAsync(0);
  expect([page.ready(), page.hidden()]).toEqual([true, true]);
});

const failures: [string, () => Promise<Response>][] = [
  ['a 503', async () => answer({ error: 'unavailable' }, 503)],
  ['an error page', async () => new Response('<html>', { status: 200 })],
  ['an answer that is not a list', async () => answer({})],
  ['no connection', async () => Promise.reject(new TypeError('offline'))]
];
for (const [name, server] of failures) {
  it(`${name} never empties the list: the last copy stays, however old`, async () => {
    await pageLoad(async () => answer(list(BAD)));
    await vi.advanceTimersByTimeAsync(0);
    minutes(60 * 24 * 30);
    for (let visit = 0; visit < 2; visit++) {
      const page = await pageLoad(server);
      await vi.advanceTimersByTimeAsync(0);
      expect([page.ready(), page.hidden()]).toEqual([true, true]);
    }
  });
}

it('an undo reaches a tab that was left open', async () => {
  let now = list(BAD);
  const page = await pageLoad(async () => answer(now));
  await vi.advanceTimersByTimeAsync(0);
  expect(page.hidden()).toBe(true);
  now = list();
  look();
  expect(page.fetched).toHaveBeenCalledTimes(1);
  minutes(6);
  look();
  await vi.advanceTimersByTimeAsync(0);
  expect(page.hidden()).toBe(false);
});
