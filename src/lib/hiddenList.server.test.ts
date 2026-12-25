/** Where the "hide everywhere" list is kept, and what the public address gives away. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({ dev: false }));
vi.mock('$app/environment', () => ({
  browser: false,
  building: false,
  get dev() {
    return env.dev;
  }
}));

import { ADMIN_PUBKEY, BACKUP_ADMIN_PUBKEY } from './adminAuth';
import { isBlockedPubkey, setHiddenList } from './blockedAccounts';
import { hashOf } from './hiddenList';
import {
  __resetHiddenList,
  ensureHiddenList,
  hideEverywhere,
  readHiddenHashes,
  readHiddenItems,
  undoHide
} from './hiddenList.server';
import { GET } from '../routes/api/hidden/+server';

const BAD = 'b'.repeat(64);
const POST_ID = '1'.repeat(64);
const LONG = `30023:${BAD}:${'é'.repeat(700)}`;

function fakeKv() {
  const rows = new Map<string, { value: string; metadata?: unknown }>();
  const kv = {
    rows,
    down: false,
    pageSize: 1000,
    get: vi.fn(async (key: string) => rows.get(key)?.value ?? null),
    put: async (key: string, value: string, options?: { metadata?: unknown }) => {
      if (kv.down) throw new Error('KV is down');
      const size = new TextEncoder().encode(JSON.stringify(options?.metadata ?? null)).length;
      if (size > 1024) throw new Error('metadata too large');
      rows.set(key, { value, metadata: structuredClone(options?.metadata) });
    },
    delete: async (key: string) => void rows.delete(key),
    list: async ({ prefix = '', cursor }: { prefix?: string; cursor?: string } = {}) => {
      if (kv.down) throw new Error('KV is down');
      const names = [...rows.keys()].filter((k) => k.startsWith(prefix)).sort();
      const from = Number(cursor ?? 0);
      const to = from + kv.pageSize;
      return {
        keys: names.slice(from, to).map((name) => ({ name, metadata: rows.get(name)!.metadata })),
        list_complete: to >= names.length,
        cursor: to >= names.length ? undefined : String(to)
      };
    }
  };
  return kv;
}
const get = (kv: unknown) =>
  GET({ platform: { env: { GATED_CONTENT: kv } } } as never) as Promise<Response>;

const ISO_TIME = /^\d{4}-\d\d-\d\dT[\d:.]+Z$/;

beforeEach(() => {
  env.dev = false;
  __resetHiddenList();
  setHiddenList({ accounts: [], posts: [], addresses: [] });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('adding and undoing', () => {
  it('records who hid it and who undid it, and when', async () => {
    const kv = fakeKv();
    const target = { type: 'account', value: BAD };
    await hideEverywhere(kv, target, ADMIN_PUBKEY);
    expect((await readHiddenHashes(kv)).accounts).toEqual([hashOf(BAD)]);
    // A second admin pressing the same button doesn't replace the first.
    await hideEverywhere(kv, target, BACKUP_ADMIN_PUBKEY);
    const hidden = await readHiddenItems(kv);
    expect(hidden[0].at).toMatch(ISO_TIME);
    expect(hidden).toEqual([{ ...target, by: ADMIN_PUBKEY, at: hidden[0].at }]);

    await undoHide(kv, target, BACKUP_ADMIN_PUBKEY);
    expect(await readHiddenHashes(kv)).toEqual({ accounts: [], posts: [], addresses: [] });
    const [undone] = await readHiddenItems(kv);
    expect(undone.by).toBe(ADMIN_PUBKEY);
    expect(undone.undone?.by).toBe(BACKUP_ADMIN_PUBKEY);
    expect(undone.undone?.at).toMatch(ISO_TIME);

    await hideEverywhere(kv, target, BACKUP_ADMIN_PUBKEY);
    expect((await readHiddenHashes(kv)).accounts).toEqual([hashOf(BAD)]);
    const [again] = await readHiddenItems(kv);
    expect(again.by).toBe(BACKUP_ADMIN_PUBKEY);
    expect(again.undone).toBeUndefined();
  });

  // Cloudflare KV can answer a read with what was there a minute ago, or with nothing.
  it('saves every press, whatever an old read says', async () => {
    const kv = fakeKv();
    const target = { type: 'account', value: BAD };
    const hidden = async () => (await readHiddenHashes(kv)).accounts.length === 1;
    await hideEverywhere(kv, target, ADMIN_PUBKEY);
    const whenHidden = kv.rows.values().next().value!.value;

    kv.get.mockResolvedValueOnce(null);
    expect(await undoHide(kv, target, ADMIN_PUBKEY)).toMatchObject({
      undone: { by: ADMIN_PUBKEY }
    });
    expect(await hidden()).toBe(false);
    const whenUndone = kv.rows.values().next().value!.value;

    kv.get.mockResolvedValueOnce(whenHidden);
    await hideEverywhere(kv, target, ADMIN_PUBKEY);
    expect(await hidden()).toBe(true);

    kv.get.mockResolvedValueOnce(whenUndone);
    await undoHide(kv, target, ADMIN_PUBKEY);
    expect(await hidden()).toBe(false);
  });

  it('keeps both when two are added at once, over more than one page', async () => {
    const kv = fakeKv();
    kv.pageSize = 1;
    await Promise.all([
      hideEverywhere(kv, { type: 'account', value: BAD }, ADMIN_PUBKEY),
      hideEverywhere(kv, { type: 'post', value: POST_ID }, BACKUP_ADMIN_PUBKEY),
      hideEverywhere(kv, { type: 'address', value: LONG }, ADMIN_PUBKEY)
    ]);
    expect(await readHiddenHashes(kv)).toEqual({
      accounts: [hashOf(BAD)],
      posts: [hashOf(POST_ID)],
      addresses: [hashOf(LONG)]
    });
    // The long address doesn't fit beside its key, and is read from the entry.
    expect((await readHiddenItems(kv)).map((i) => i.value).sort()).toEqual(
      [BAD, POST_ID, LONG].sort()
    );
    await undoHide(kv, { type: 'address', value: LONG }, ADMIN_PUBKEY);
    expect((await readHiddenHashes(kv)).addresses).toEqual([]);
  });

  it('refuses admins and anything that is not a key, an id or an address', async () => {
    const kv = fakeKv();
    const hide = (type: unknown, value: unknown) =>
      hideEverywhere(kv, { type, value }, ADMIN_PUBKEY);
    expect(await hide('account', BACKUP_ADMIN_PUBKEY)).toEqual({ error: 'is_admin' });
    for (const [type, value] of [
      ['account', BAD.toUpperCase()],
      ['account', 'npub1soup'],
      ['post', 7],
      ['word', POST_ID],
      ['address', `1:${BAD}:x`],
      ['address', `30023:${BAD}:${'x'.repeat(1000)}`]
    ])
      expect(await hide(type, value)).toEqual({ error: 'invalid_target' });
    expect(kv.rows.size).toBe(0);
    expect(await undoHide(kv, { type: 'word', value: POST_ID }, ADMIN_PUBKEY)).toBeNull();
    expect(kv.rows.size).toBe(0);
  });
});

describe('the public address', () => {
  it('gives hashes and nothing else', async () => {
    const kv = fakeKv();
    await hideEverywhere(kv, { type: 'account', value: BAD }, ADMIN_PUBKEY);
    await hideEverywhere(kv, { type: 'post', value: POST_ID }, ADMIN_PUBKEY);
    const res = await get(kv);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      version: 1,
      accounts: [hashOf(BAD)],
      posts: [hashOf(POST_ID)],
      addresses: []
    });
    for (const secret of [BAD, POST_ID, ADMIN_PUBKEY]) expect(text).not.toContain(secret);
  });

  it('answers 503, not an empty list, when the list cannot be read', async () => {
    const kv = fakeKv();
    kv.down = true;
    for (const broken of [kv, null]) {
      const res = await get(broken);
      expect(res.status).toBe(503);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.json()).toEqual({ error: 'unavailable' });
    }
    const cut = { ...fakeKv(), list: async () => ({ keys: [], list_complete: false }) };
    expect((await get(cut)).status).toBe(503);
  });
});

describe("this server's own copy", () => {
  it('hides before the page is made, and keeps the last copy when KV fails', async () => {
    vi.useFakeTimers();
    try {
      const kv = fakeKv();
      await hideEverywhere(kv, { type: 'account', value: BAD }, ADMIN_PUBKEY);
      await ensureHiddenList(kv);
      expect(isBlockedPubkey(BAD)).toBe(true);
      kv.down = true;
      vi.advanceTimersByTime(10 * 60_000);
      await ensureHiddenList(kv);
      expect(isBlockedPubkey(BAD)).toBe(true);
      kv.down = false;
      await undoHide(kv, { type: 'account', value: BAD }, ADMIN_PUBKEY);
      vi.advanceTimersByTime(10 * 60_000);
      await ensureHiddenList(kv);
      expect(isBlockedPubkey(BAD)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never throws, and holds a request for a second at most', async () => {
    await expect(ensureHiddenList(null)).resolves.toBeUndefined();
    __resetHiddenList();
    vi.useFakeTimers();
    try {
      const stuck = { ...fakeKv(), list: () => new Promise<never>(() => {}) };
      let done = false;
      void ensureHiddenList(stuck).then(() => (done = true));
      await vi.advanceTimersByTimeAsync(999);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
