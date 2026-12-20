import { beforeEach, describe, expect, it, vi } from 'vitest';

const lookupPubkey = vi.fn();
const raceRelays = vi.fn();
vi.mock('$lib/handleDirectory.server', () => ({ lookupPubkey }));
vi.mock('$lib/recipePackOg.server', () => ({ raceRelays }));
vi.mock('$lib/parser', () => ({ validateMarkdownTemplate: () => 'not a recipe' }));

const { load } = await import('./+page.server');
const { POST } = await import('../../api/shorten/+server');
const ALICE = 'a'.repeat(64);
const open = (handle: string) =>
  load({ params: { handle, slug: 'my-post' } }).then(
    () => null,
    (e) => e
  );

beforeEach(() => {
  lookupPubkey.mockReset();
  raceRelays.mockReset().mockResolvedValue({ tags: [], content: '' });
});

describe('zap.cooking/<name>/<post>', () => {
  it("opens the member's post", async () => {
    lookupPubkey.mockResolvedValue({ ok: true, value: ALICE });
    const to = await open('Alice');
    expect(lookupPubkey).toHaveBeenCalledWith('alice');
    expect(raceRelays.mock.calls[0][0].authors).toEqual([ALICE]);
    expect(to.status).toBe(302);
    expect(to.location).toMatch(/^\/reads\/naddr1/);
  });

  it('is a 404 for an unknown name, but a 503 when names cannot be checked', async () => {
    lookupPubkey.mockResolvedValue({ ok: true, value: null });
    expect((await open('nobody')).status).toBe(404);
    lookupPubkey.mockResolvedValue({ ok: false });
    expect((await open('alice')).status).toBe(503);
  });
});

describe('short links under a name', () => {
  const put = vi.fn();
  const shorten = () =>
    POST({
      request: new Request('https://zap.cooking/api/shorten', {
        method: 'POST',
        body: JSON.stringify({
          url: 'https://zap.cooking/reads/naddr1abc',
          namespace: 'alice',
          authorPubkey: ALICE
        })
      }),
      platform: { env: { SHORTLINKS: { get: async () => null, put } } },
      getClientAddress: () => '127.0.0.1'
    } as never);
  beforeEach(() => put.mockReset());

  it('are made only for the account that has the name', async () => {
    lookupPubkey.mockResolvedValue({ ok: true, value: ALICE });
    expect((await (await shorten()).json()).shortUrl).toMatch(
      /^https:\/\/zap\.cooking\/alice\/\w+$/
    );
    for (const [answer, status] of [
      [{ ok: true, value: 'b'.repeat(64) }, 403],
      [{ ok: true, value: null }, 403],
      [{ ok: false }, 503]
    ] as const) {
      put.mockClear();
      lookupPubkey.mockResolvedValue(answer);
      expect((await shorten()).status).toBe(status);
      expect(put).not.toHaveBeenCalled();
    }
  });
});
