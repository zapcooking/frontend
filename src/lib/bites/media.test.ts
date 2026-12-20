import { beforeEach, describe, expect, it, vi } from 'vitest';

/** A disk that fails when told to. Only what media.ts asks of it. */
function pretendDisk() {
  const kept = new Map<string, unknown>();
  const disk = { kept, badReads: 0, full: false };
  const request = () => ({ result: undefined as unknown });
  const store = {
    put: (value: unknown, key: string) => {
      if (disk.full) throw new Error('full');
      kept.set(key, value);
      return request();
    },
    delete: (key: string) => void kept.delete(key),
    getAll: ({ from, to }: { from: string; to: string }) => {
      if (disk.badReads-- > 0) throw new Error('read failed');
      const keys = [...kept.keys()].filter((k) => k >= from && k <= to).sort();
      return { result: keys.map((k) => kept.get(k)) };
    }
  };
  const db = {
    transaction: () => {
      const t = { objectStore: () => store, oncomplete: () => {} };
      setTimeout(() => t.oncomplete());
      return t;
    }
  };
  vi.stubGlobal('IDBKeyRange', { bound: (from: string, to: string) => ({ from, to }) });
  vi.stubGlobal('indexedDB', {
    open: () => {
      const opening = { result: db, onsuccess: () => {} };
      setTimeout(() => opening.onsuccess());
      return opening;
    }
  });
  return disk;
}

const shot = (id: number) => ({ id, blob: new Blob([`shot ${id}`]), seconds: 1 });

describe('what is kept of a Bite on this device', () => {
  let disk: ReturnType<typeof pretendDisk>;
  let media: typeof import('./media');
  /** As after a reload: what was only held is gone. */
  const reload = async () => {
    vi.resetModules();
    media = await import('./media');
  };
  const ids = async () => (await media.loadMedia('ana', 'm')).shots.map((s) => s.id);

  beforeEach(async () => {
    disk = pretendDisk();
    await reload();
  });

  it('tries a failed read once more', async () => {
    await media.saveShot('ana', 'm', shot(1));
    await reload();
    disk.badReads = 1;
    expect(await ids()).toEqual([1]);
  });

  it('says it could not be read, not that nothing is there', async () => {
    await media.saveShot('ana', 'm', shot(1));
    await reload();
    disk.badReads = 2;
    await expect(media.loadMedia('ana', 'm')).rejects.toThrow('read failed');
    expect(await ids()).toEqual([1]);
    expect((await media.loadMedia('ana', 'gone')).shots).toEqual([]);
  });

  it('gives back what could not be stored, and says so', async () => {
    disk.full = true;
    expect(await media.saveShot('ana', 'm', shot(1))).toBe(false);
    disk.badReads = 2;
    expect(await media.loadMedia('ana', 'm')).toMatchObject({ unstored: true, shots: [{ id: 1 }] });
  });

  it('does not pass off what it holds as everything', async () => {
    await media.saveShot('ana', 'm', shot(1));
    disk.full = true;
    await media.saveShot('ana', 'm', shot(2));
    disk.badReads = 2;
    await expect(media.loadMedia('ana', 'm')).rejects.toThrow('read failed');
    expect(await ids()).toEqual([1, 2]);
  });

  it('never gives two shots the same number', () => {
    const first = media.nextShotId([]);
    expect(first).toBeGreaterThan(1_000_000);
    const later = first + 1e6;
    expect(media.nextShotId([shot(later)])).toBe(later + 1);
  });
});
