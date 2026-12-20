/**
 * The shots and video of the Bite someone is working on, kept on this device
 * until it's live or discarded. A recording can't be chosen again.
 *
 * Kept per account. What the browser won't store (it's full, or a private
 * window) is held until the page closes, and the saving call answers false.
 */
import type { ReadyVideo } from './upload';

export interface Shot {
  /** Their order. Never used twice: see nextShotId. */
  id: number;
  blob: Blob;
  seconds: number;
}
export interface Clip extends ReadyVideo {
  /** Picked from the device, not made from the shots. */
  chosen: boolean;
}
export interface Media {
  shots: Shot[];
  clip: Clip | null;
  /** Some of it isn't on this device's disk, and goes when the page closes. */
  unstored: boolean;
}

/** As bytes: some Safari versions lose a stored Blob. */
interface Stored {
  bytes: ArrayBuffer;
  type: string;
  shot?: { id: number; seconds: number };
  clip?: Omit<Clip, 'file'> & { name: string };
}

const STORE = 'media';
const WAIT_MS = 10_000;
const held = new Map<string, Stored>();
/** What has something on the disk, as far as this page knows. */
const onDisk = new Set<string>();
const CLIP = 'clip';
const prefixFor = (owner: string, media: string) => `${owner}:${media}:`;
const keyFor = (owner: string, media: string, name: string | number) =>
  `${prefixFor(owner, media)}${String(name).padStart(6, '0')}`;

/** By the clock, so a shot this page couldn't read is never written over. */
export const nextShotId = (shots: Shot[]) => Math.max(Date.now(), (shots.at(-1)?.id ?? 0) + 1);

const NO_ANSWER = new Error('no answer');
let opened: Promise<IDBDatabase> | null = null;
function open(): Promise<IDBDatabase> {
  opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('zapcooking-bites', 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => {
      request.result.onclose = () => (opened = null);
      request.result.onversionchange = () => {
        request.result.close();
        opened = null;
      };
      resolve(request.result);
    };
    request.onerror = () => reject(request.error);
  });
  return opened;
}

/** Runs one transaction. Rejects if it isn't known to be on the disk. */
async function transact<T>(
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => IDBRequest<T> | void
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      open().then(
        (db) =>
          new Promise<T | undefined>((resolve, reject) => {
            const t = db.transaction(STORE, mode);
            const request = work(t.objectStore(STORE));
            t.oncomplete = () => resolve(request?.result);
            t.onabort = t.onerror = () => reject(t.error);
          })
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(NO_ANSWER), WAIT_MS);
      })
    ]);
  } catch (error) {
    opened = null;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// One at a time, in the order asked: a shot can't be saved after its discard.
let last: Promise<unknown> = Promise.resolve();
function inTurn<T>(step: () => Promise<T>): Promise<T> {
  const next = last.then(step, step);
  last = next.catch(() => {});
  return next;
}

const save = (
  owner: string,
  media: string,
  name: string | number,
  blob: Blob,
  about: Pick<Stored, 'shot' | 'clip'>
) =>
  inTurn(async () => {
    const key = keyFor(owner, media, name);
    const entry: Stored = { bytes: await blob.arrayBuffer(), type: blob.type, ...about };
    try {
      await transact('readwrite', (store) => store.put(entry, key));
      held.delete(key);
      onDisk.add(prefixFor(owner, media));
      return true;
    } catch (error) {
      console.warn('[Bites] Not stored on this device:', error);
      held.set(key, entry);
      return false;
    }
  });

const remove = (key: string) =>
  inTurn(async () => {
    held.delete(key);
    await transact('readwrite', (store) => void store.delete(key)).catch(() => {});
  });

export const saveShot = (owner: string, media: string, { id, blob, seconds }: Shot) =>
  save(owner, media, id, blob, { shot: { id, seconds } });
export const removeShot = (owner: string, media: string, id: number) =>
  remove(keyFor(owner, media, id));
export const saveClip = (owner: string, media: string, { file, ...about }: Clip) =>
  save(owner, media, CLIP, file, { clip: { ...about, name: file.name } });
export const removeClip = (owner: string, media: string) => remove(keyFor(owner, media, CLIP));

/** Rejects if it couldn't be read: that doesn't mean there's nothing there. */
export const loadMedia = (owner: string, media: string): Promise<Media> =>
  inTurn(async () => {
    const prefix = prefixFor(owner, media);
    const read = () =>
      transact<Stored[]>('readonly', (store) =>
        store.getAll(IDBKeyRange.bound(prefix, `${prefix}\uffff`))
      );
    const mine = [...held].filter(([key]) => key.startsWith(prefix)).map(([, entry]) => entry);
    let stored: Stored[] = [];
    try {
      // A lost connection works again once it's opened again.
      stored =
        (await read().catch((error) => {
          if (error === NO_ANSWER) throw error;
          return read();
        })) ?? [];
    } catch (error) {
      // Nothing of it ever reached the disk: what's held is all there is.
      if (!mine.length || onDisk.has(prefix)) throw error;
    }
    if (stored.length) onDisk.add(prefix);
    const shots = new Map<number, Shot>();
    let found: Clip | null = null;
    for (const { bytes, type, shot, clip } of [...stored, ...mine]) {
      if (shot) shots.set(shot.id, { ...shot, blob: new Blob([bytes], { type }) });
      if (clip) {
        const { name, ...about } = clip;
        found = { ...about, file: new File([bytes], name, { type }) };
      }
    }
    return {
      shots: [...shots.values()].sort((a, b) => a.id - b.id),
      clip: found,
      unstored: mine.length > 0
    };
  });

/** Everything kept for this account. */
export const forgetMedia = (owner: string): Promise<void> =>
  inTurn(async () => {
    for (const key of held.keys()) if (key.startsWith(`${owner}:`)) held.delete(key);
    if (typeof indexedDB === 'undefined') return;
    await transact('readwrite', (store) => {
      store.delete(IDBKeyRange.bound(`${owner}:`, `${owner}:\uffff`));
    }).catch((error) => console.warn('[Bites] Not removed from this device:', error));
  });
