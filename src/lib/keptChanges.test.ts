import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeKeptStorage } from '../test/fakeKeptStorage';

vi.mock('$app/environment', () => ({ browser: true }));
import { createKeptTab, deleteKept, readKept, type Copy } from './keptChanges';

const ANNA = 'a'.repeat(64);
const BEN = 'b'.repeat(64);
const storage = fakeKeptStorage();
const local = new Map<string, string>();
const signIn = (pubkey: string) => local.set('nostrcooking_loggedInPublicKey', pubkey);
const signOut = () => local.delete('nostrcooking_loggedInPublicKey');

type Note = { text: string };
const parse = (_name: string, value: any): Note | null =>
  typeof value?.text === 'string' ? value : null;
const tabFor = (pubkey: string) => createKeptTab<Note>(pubkey, 'planner', parse);
const note = (text: string) => () => ({ text });
const read = async (pubkey: string) => {
  const { copies, unopened } = await readKept(pubkey, 'planner', parse);
  return { texts: copies.map((c) => c.value.text).sort(), unopened };
};
async function pickUp(pubkey: string) {
  const tab = tabFor(pubkey);
  const found: Copy<Note>[] = [];
  await tab.pickUp((copies) => void found.push(...copies));
  return { tab, found };
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('indexedDB', storage.indexedDB);
  vi.stubGlobal('navigator', { locks: storage.locks });
  vi.stubGlobal('localStorage', { getItem: (key: string) => local.get(key) ?? null });
  storage.empty();
  Object.assign(storage.state, { full: false, blocked: false });
  signIn(ANNA);
});

/** Everything stored, as text. Binary parts are tried as text too. */
const allText = () =>
  ['keys', 'copies']
    .flatMap((name) => storage.rows(name as 'keys').flatMap((row) => Object.values(row)))
    .map((value) =>
      value instanceof ArrayBuffer || value instanceof Uint8Array
        ? Buffer.from(value as ArrayBuffer).toString('latin1')
        : String(value)
    )
    .join('\n');

describe('what storage shows', () => {
  it('has no text of the change, nor which week it is, and a key that cannot be exported', async () => {
    const tab = tabFor(ANNA);
    tab.keep('2026-W51', note('Curry'));
    await tab.written();
    expect((await read(ANNA)).texts).toEqual(['Curry']);
    expect(allText()).not.toMatch(/Curry|2026|W51/);
    const [{ key }] = storage.rows('keys');
    expect(key.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('raw', key)).rejects.toThrow();
  });

  it('keeps only the newest version of each, and nothing once it is sent', async () => {
    const tab = tabFor(ANNA);
    for (const text of ['Soup', 'Stew', 'Curry']) tab.keep('w', note(text));
    tab.keep('other', note('Pie'));
    await tab.written();
    expect((await read(ANNA)).texts).toEqual(['Curry', 'Pie']);
    expect(storage.rows('copies')).toHaveLength(2);
    tab.keep('w', null);
    tab.keep('other', null);
    await tab.written();
    expect(storage.rows('copies')).toEqual([]);
  });
});

describe('two accounts in one browser', () => {
  it('one never gets the other’s, and each has its own key', async () => {
    const anna = tabFor(ANNA);
    anna.keep('w', note('Curry'));
    await anna.end();
    signIn(BEN);
    expect((await pickUp(BEN)).found).toEqual([]);
    const ben = tabFor(BEN);
    ben.keep('w', note('Pie'));
    await ben.end();
    expect(await read(BEN)).toEqual({ texts: ['Pie'], unopened: 0 });
    expect(new Set(storage.rows('keys').map((row) => row.id)).size).toBe(2);
    signIn(ANNA);
    expect((await pickUp(ANNA)).found.map((c) => c.value.text)).toEqual(['Curry']);
  });

  it('a copy passed off as the other account’s does not open', async () => {
    const anna = tabFor(ANNA);
    anna.keep('w', note('Curry'));
    await anna.end();
    const [copy] = storage.rows('copies');
    const [key] = storage.rows('keys');
    storage.put('copies', { ...copy, pubkey: BEN });
    storage.put('keys', { ...key, pubkey: BEN });
    expect(await read(BEN)).toEqual({ texts: [], unopened: 1 });
  });
});

describe('signing out', () => {
  it('deletes this account’s copies and key, and leaves the other account’s', async () => {
    for (const pubkey of [BEN, ANNA]) {
      signIn(pubkey);
      const tab = tabFor(pubkey);
      tab.keep('w', note('Curry'));
      await tab.end();
    }
    signOut();
    await deleteKept(ANNA);
    expect(storage.rows('copies').map((row) => row.pubkey)).toEqual([BEN]);
    expect(storage.rows('keys').map((row) => row.pubkey)).toEqual([BEN]);
  });

  it('nothing comes back from a late write, in this tab or another', async () => {
    const here = tabFor(ANNA);
    const other = tabFor(ANNA);
    here.keep('w', note('Curry'));
    other.keep('v', note('Pie'));
    await Promise.all([here.written(), other.written()]);
    here.keep('w', note('late'));
    signOut();
    await deleteKept(ANNA);
    other.keep('v', note('later'));
    await Promise.all([here.written(), other.written()]);
    expect(storage.rows('copies')).toEqual([]);
    expect(storage.rows('keys')).toEqual([]);
  });
});

describe('signing out in the middle of keeping something', () => {
  /** Signs out while this step of it is under way. */
  async function signOutDuring(step: 'generateKey' | 'encrypt') {
    const real = (crypto.subtle[step] as (...args: any[]) => Promise<any>).bind(crypto.subtle);
    const spy = vi.spyOn(crypto.subtle, step as any).mockImplementation(async (...args: any[]) => {
      const made = await real(...args);
      signOut();
      await deleteKept(ANNA);
      return made;
    });
    const tab = tabFor(ANNA);
    tab.keep('w', note('Curry'));
    await tab.written();
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  }
  for (const step of ['generateKey', 'encrypt'] as const) {
    it(`during ${step}: no key and no copy is left`, async () => {
      await signOutDuring(step);
      expect(storage.rows('keys')).toEqual([]);
      expect(storage.rows('copies')).toEqual([]);
    });
  }

  it('signed in again since, with a new key: the old write is still dropped', async () => {
    const real = crypto.subtle.encrypt.bind(crypto.subtle);
    const spy = vi
      .spyOn(crypto.subtle, 'encrypt')
      .mockImplementationOnce(async (...args: Parameters<typeof real>) => {
        const made = await real(...args);
        signOut();
        await deleteKept(ANNA);
        signIn(ANNA);
        const next = tabFor(ANNA);
        next.keep('v', note('Pie'));
        await next.end();
        return made;
      });
    const tab = tabFor(ANNA);
    tab.keep('w', note('Curry'));
    await tab.end();
    spy.mockRestore();
    expect(await read(ANNA)).toEqual({ texts: ['Pie'], unopened: 0 });
  });
});

describe('tabs', () => {
  it('a copy is only picked up once its tab has closed', async () => {
    const first = tabFor(ANNA);
    first.keep('w', note('Curry'));
    await first.written();
    const { tab, found } = await pickUp(ANNA);
    expect(found).toEqual([]);
    await first.end();
    await vi.waitFor(() => expect(found.map((c) => c.value.text)).toEqual(['Curry']));
    await tab.end();
  });

  it('two new tabs: only one of them picks it up', async () => {
    const first = tabFor(ANNA);
    first.keep('w', note('Curry'));
    await first.end();
    const both = await Promise.all([pickUp(ANNA), pickUp(ANNA)]);
    expect(both.flatMap((t) => t.found)).toHaveLength(1);
  });

  it('picked up, it is replaced by this tab’s own, unless it changed since', async () => {
    const first = tabFor(ANNA);
    first.keep('w', note('Curry'));
    await first.written();
    const { copies } = await readKept(ANNA, 'planner', parse);
    const second = tabFor(ANNA);
    second.nowHere('w', copies[0]);
    expect(second.has(copies[0])).toBe(true);
    first.keep('w', note('Pie'));
    await first.written();
    second.keep('w', note('Curry'));
    await second.written();
    expect((await read(ANNA)).texts).toEqual(['Curry', 'Pie']);
    const now = (await readKept(ANNA, 'planner', parse)).copies.find(
      (c) => c.value.text === 'Pie'
    )!;
    expect(second.has(now)).toBe(false);
    second.nowHere('w', now);
    second.keep('w', null);
    await second.written();
    expect((await read(ANNA)).texts).toEqual([]);
  });
});

describe('storage that fails', () => {
  it('a damaged copy counts as unopened, and the rest still open', async () => {
    const tab = tabFor(ANNA);
    tab.keep('w', note('Curry'));
    tab.keep('v', note('Pie'));
    await tab.end();
    const damaged = storage.rows('copies')[0];
    storage.put('copies', { ...damaged, data: damaged.data.slice(1) });
    expect(await read(ANNA)).toEqual({ texts: ['Pie'], unopened: 1 });
    expect((await pickUp(ANNA)).found).toHaveLength(1);
    // Still there for another try, and to be asked about.
    expect((await read(ANNA)).unopened).toBe(1);
  });

  it('reads once more before saying one cannot be opened', async () => {
    const tab = tabFor(ANNA);
    tab.keep('w', note('Curry'));
    await tab.end();
    const decrypt = vi.spyOn(crypto.subtle, 'decrypt').mockRejectedValueOnce(new Error('busy'));
    expect(await read(ANNA)).toEqual({ texts: ['Curry'], unopened: 0 });
    expect(decrypt).toHaveBeenCalledTimes(2);
    decrypt.mockRestore();
  });

  it('full: keeping throws nothing, and works again when there is room', async () => {
    const tab = tabFor(ANNA);
    storage.state.full = true;
    tab.keep('w', note('Curry'));
    await tab.written();
    expect((await read(ANNA)).texts).toEqual([]);
    storage.state.full = false;
    tab.keep('w', note('Pie'));
    await tab.written();
    expect((await read(ANNA)).texts).toEqual(['Pie']);
    await tab.end();
  });

  it('a browser without locks keeps nothing', async () => {
    vi.stubGlobal('navigator', {});
    const tab = tabFor(ANNA);
    tab.keep('w', note('Curry'));
    await tab.written();
    expect(storage.rows('copies')).toEqual([]);
  });
});
