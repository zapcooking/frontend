import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const lookupPubkey = vi.fn();
const raceRelays = vi.fn();
vi.mock('$lib/handleDirectory.server', () => ({ lookupPubkey }));
vi.mock('$lib/recipePackOg.server', () => ({ raceRelays }));
vi.mock('$lib/recipeValidator', () => ({ validateMarkdownTemplate: () => 'not a recipe' }));

const { load } = await import('./+page.server');
const { POST } = await import('../../api/shorten/+server');
const secret = generateSecretKey();
const ALICE = getPublicKey(secret);
const BOB = getPublicKey(generateSecretKey());
const naddr = (pubkey: string) => nip19.naddrEncode({ kind: 30023, pubkey, identifier: 'x' });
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
  const shorten = (path = `reads/${naddr(ALICE)}`, note?: unknown) =>
    POST({
      request: new Request('https://zap.cooking/api/shorten', {
        method: 'POST',
        body: JSON.stringify({
          url: `https://zap.cooking/${path}`,
          namespace: 'alice',
          authorPubkey: ALICE,
          note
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

  describe('open only what that member made', () => {
    const write = (key: Uint8Array, content = 'Hi.') =>
      finalizeEvent({ kind: 1, created_at: 1, tags: [], content }, key);
    beforeEach(() => lookupPubkey.mockResolvedValue({ ok: true, value: ALICE }));

    it('recipes, articles, packs and their profile', async () => {
      for (const path of ['', 'r/', 'reads/', 'pack/']) {
        expect((await shorten(path + naddr(ALICE))).status).toBe(200);
        put.mockClear();
        expect((await shorten(path + naddr(BOB))).status).toBe(403);
        expect(put).not.toHaveBeenCalled();
      }
      expect((await shorten(nip19.npubEncode(ALICE))).status).toBe(200);
      expect((await shorten(nip19.npubEncode(BOB))).status).toBe(403);
    });

    it('notes, shared by anyone who has the signed note', async () => {
      const mine = write(secret);
      const links = (id: string) => [
        nip19.noteEncode(id),
        nip19.neventEncode({ id }),
        nip19.neventEncode({ id, author: ALICE })
      ];
      for (const link of links(mine.id)) expect((await shorten(link, mine)).status).toBe(200);

      put.mockClear();
      const theirs = write(generateSecretKey());
      for (const link of links(theirs.id))
        for (const note of [theirs, mine, { ...theirs, pubkey: ALICE }, undefined, null, 'x'])
          expect((await shorten(link, note)).status).toBe(403);
      const changed = { ...mine, content: 'Something else.' };
      expect((await shorten(links(mine.id)[0], changed)).status).toBe(403);
      expect((await shorten(links(mine.id)[0], { ...mine, sig: theirs.sig })).status).toBe(403);
      expect(put).not.toHaveBeenCalled();
    });

    it('nothing that cannot be read', async () => {
      expect((await shorten('reads/naddr1abc')).status).toBe(403);
      for (const path of [`${naddr(ALICE)}/more`, 'r/', 'recipe/x', `x/${naddr(ALICE)}`])
        expect((await shorten(path)).status).toBe(400);
    });

    it("another cook's post with the member's own after it", async () => {
      for (const path of ['r/', 'reads/', 'pack/', ''])
        for (const end of [naddr(ALICE), nip19.npubEncode(ALICE), `r/${naddr(ALICE)}`])
          expect((await shorten(`${path}${naddr(BOB)}/${end}`)).status).toBe(400);
      expect(put).not.toHaveBeenCalled();
    });
  });
});
