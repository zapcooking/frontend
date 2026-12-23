/**
 * Unsent changes, kept in this browser until a relay has them, so closing the
 * page doesn't lose them.
 *
 * Each copy is encrypted with a key of its account's own, which the browser makes
 * and won't export. So looking through the browser's storage shows none of it, and
 * another account here is never shown it. The signer is never asked.
 *
 * Every tab keeps its own copies, and holds a lock while it's open. A copy is only
 * picked up by another tab once that lock is free.
 *
 * Signing out deletes the account's copies and key. Nothing can be written back
 * after that: a copy needs the key it was made with to still be here, and a new key
 * is only made for the account that's signed in.
 *
 * When storage is blocked or full, or the browser lacks something this needs,
 * nothing is kept, and everything else works as it would without it.
 */
import { browser } from '$app/environment';

export type KeptKind = 'planner' | 'grocery' | 'pantry';

const DB_NAME = 'zapcooking-kept-changes';
const KEYS = 'keys';
const COPIES = 'copies';
const SIGNED_IN = 'nostrcooking_loggedInPublicKey';

interface KeyRow {
  pubkey: string;
  id: string;
  key: CryptoKey;
}

/** What storage shows of a copy. What it's a copy of (which week, say) is encrypted too. */
interface CopyRow {
  id: string;
  pubkey: string;
  kind: KeptKind;
  tab: string;
  keyId: string;
  iv: Uint8Array<ArrayBuffer>;
  data: ArrayBuffer;
}

/** One version of one copy. It's only deleted if it hasn't changed since. */
export interface CopyRef {
  id: string;
  stamp: string;
}
export interface Copy<T> extends CopyRef {
  keyId: string;
  name: string;
  value: T;
}
export interface Copies<T> {
  copies: Copy<T>[];
  /** Copies that are there but can't be opened. */
  unopened: number;
}

const canKeep = () =>
  browser &&
  typeof indexedDB !== 'undefined' &&
  typeof navigator !== 'undefined' &&
  !!navigator.locks &&
  !!globalThis.crypto?.subtle;

const isSignedIn = (pubkey: string) => {
  try {
    return localStorage.getItem(SIGNED_IN) === pubkey;
  } catch {
    return false;
  }
};
const stampOf = (row: CopyRow) => row.iv.join();
const lockOf = (tab: string) => `${DB_NAME}:${tab}`;

let opened: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(KEYS, { keyPath: 'pubkey' });
      request.result
        .createObjectStore(COPIES, { keyPath: 'id' })
        .createIndex('pubkey', 'pubkey', { unique: false });
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      db.onclose = () => (opened = null);
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  }).catch((error) => {
    opened = null;
    throw error;
  });
  return opened;
}

/** Runs `work` in one transaction. Resolves with what it passed to `give`, once that's stored. */
async function transact<T>(
  mode: IDBTransactionMode,
  first: T,
  work: (keys: IDBObjectStore, copies: IDBObjectStore, give: (value: T) => void) => void
): Promise<T> {
  const db = await open();
  return new Promise<T>((resolve, reject) => {
    let result = first;
    let tx: IDBTransaction;
    try {
      tx = db.transaction([KEYS, COPIES], mode);
    } catch (error) {
      // The connection was closed.
      opened = null;
      return reject(error);
    }
    tx.oncomplete = () => resolve(result);
    tx.onabort = tx.onerror = () => reject(tx.error);
    work(tx.objectStore(KEYS), tx.objectStore(COPIES), (value) => (result = value));
  });
}

const readKey = (pubkey: string) =>
  transact<KeyRow | undefined>('readonly', undefined, (keys, _copies, give) => {
    const request = keys.get(pubkey);
    request.onsuccess = () => give(request.result);
  });

/** The account's key, made now if it has none. Nothing when the account isn't signed in here. */
async function keyFor(pubkey: string): Promise<KeyRow | undefined> {
  const row = await readKey(pubkey);
  if (row) return row;
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt'
  ]);
  return transact<KeyRow | undefined>('readwrite', undefined, (keys, _copies, give) => {
    const request = keys.get(pubkey);
    request.onsuccess = () => {
      // Another tab may have made one, or signed out, since.
      if (request.result || !isSignedIn(pubkey)) return give(request.result);
      const made = { pubkey, id: crypto.randomUUID(), key };
      keys.put(made);
      give(made);
    };
  });
}

/** Ties a copy to its account, so it can't be passed off as somebody else's. */
const boundTo = (row: Pick<CopyRow, 'id' | 'pubkey' | 'kind'>) =>
  new TextEncoder().encode([row.pubkey, row.kind, row.id].join('|'));

const readRows = (pubkey: string, kind: KeptKind) =>
  transact<CopyRow[]>('readonly', [], (_keys, copies, give) => {
    const request = copies.index('pubkey').getAll(pubkey);
    request.onsuccess = () =>
      give((request.result as CopyRow[]).filter((row) => row.kind === kind));
  });

type Parse<T> = (name: string, value: unknown) => T | null;

async function openRows<T>(pubkey: string, rows: CopyRow[], parse: Parse<T>): Promise<Copies<T>> {
  const found: Copies<T> = { copies: [], unopened: 0 };
  if (!rows.length) return found;
  const key = await readKey(pubkey);
  for (const row of rows) {
    try {
      const { iv, data } = row;
      const text = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: boundTo(row) },
        key!.key,
        data
      );
      const { name, value } = JSON.parse(new TextDecoder().decode(text));
      const parsed = parse(name, value);
      if (!parsed) throw new Error('Not a kept change');
      found.copies.push({
        id: row.id,
        stamp: stampOf(row),
        keyId: row.keyId,
        name,
        value: parsed
      });
    } catch (error) {
      console.warn('[KeptChanges] Could not open a kept change:', error);
      found.unopened++;
    }
  }
  return found;
}

/**
 * Everything kept for an account, open tabs' copies included. Changes nothing.
 * Reads once more when something can't be opened, in case that was temporary.
 */
export async function readKept<T>(
  pubkey: string,
  kind: KeptKind,
  parse: Parse<T>
): Promise<Copies<T>> {
  if (!canKeep() || !pubkey) return { copies: [], unopened: 0 };
  const read = async () => openRows(pubkey, await readRows(pubkey, kind), parse);
  const found = await read().catch(() => null);
  return found && !found.unopened ? found : read();
}

/** Signing out: deletes the account's copies, in every tab, and its key. */
export async function deleteKept(pubkey: string): Promise<void> {
  if (!canKeep() || !pubkey) return;
  const remove = () =>
    transact<void>('readwrite', undefined, (keys, copies) => {
      keys.delete(pubkey);
      const request = copies.index('pubkey').getAllKeys(pubkey);
      request.onsuccess = () => request.result.forEach((id) => copies.delete(id));
    });
  await remove().catch(remove);
}

/**
 * This tab's copies of one kind, for one account. `onDeleted`: something couldn't be
 * kept, because the cook deleted this tab's copies from another tab.
 */
export function createKeptTab<T>(
  pubkey: string,
  kind: KeptKind,
  parse: Parse<T>,
  onDeleted?: () => void
) {
  const tab = globalThis.crypto?.randomUUID?.() ?? '';
  const usable = canKeep() && !!pubkey;
  const stop = new AbortController();
  /** This tab's copy of each thing, by name. */
  const ids = new Map<string, string>();
  /** Copies put back here, deleted once this tab's own takes their place. */
  const putBack = new Map<string, CopyRef[]>();
  /** Still to be written. Only the newest of each matters. Null: delete it. */
  const waiting = new Map<string, (() => T) | null>();
  let writing: Promise<void> | null = null;
  let letGo: (() => void) | null = null;
  let held: Promise<void> | null = null;
  /** The key of this tab's copies. It never changes: another key means they were deleted. */
  let usedKey: string | undefined;
  /** What was last kept of each, or would have been if there was room, with that key. */
  const withKey = new Map<string, T>();
  /** The page is closing, so it doesn't hold on to its copies any more. */
  let leaving = false;

  /** Says this tab is open, so no other takes its copies. */
  function hold(): Promise<void> {
    held ??= new Promise((ready, failed) => {
      navigator.locks
        .request(lockOf(tab), () => {
          ready();
          return new Promise<void>((resolve) => (letGo = resolve));
        })
        .catch(failed);
    });
    return held;
  }
  function release(): void {
    letGo?.();
    letGo = held = null;
  }

  async function write(name: string, make: (() => T) | null): Promise<void> {
    const id = ids.get(name)!;
    const replaces = putBack.get(name) ?? [];
    let row: CopyRow | null = null;
    if (make) {
      const value = make();
      if (!leaving) await hold();
      const key = await keyFor(pubkey);
      if (usedKey && key?.id !== usedKey) return onDeleted?.();
      if (!key) return;
      usedKey = key.id;
      withKey.set(name, value);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const bare = { id, pubkey, kind, tab, keyId: key.id, iv };
      const data = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: boundTo(bare) },
        key.key,
        new TextEncoder().encode(JSON.stringify({ name, value }))
      );
      row = { ...bare, data };
    } else withKey.delete(name);
    await transact<void>('readwrite', undefined, (keys, copies) => {
      const request = keys.get(pubkey);
      request.onsuccess = () => {
        // Signed out since: the key is gone, and a copy must not come back.
        if (row && request.result?.id !== row.keyId) return;
        if (row) copies.put(row);
        else copies.delete(id);
        for (const { id: other, stamp } of replaces) {
          const found = copies.get(other);
          found.onsuccess = () => {
            if (found.result && stampOf(found.result) === stamp) copies.delete(other);
          };
        }
      };
    });
    // Another may have been put back while this was written: that one is still to go.
    const left = (putBack.get(name) ?? []).filter((copy) => !replaces.includes(copy));
    if (left.length) putBack.set(name, left);
    else putBack.delete(name);
  }

  async function writeAll(): Promise<void> {
    while (waiting.size) {
      const [[name, make]] = waiting;
      waiting.delete(name);
      await write(name, make).catch((error) =>
        console.warn('[KeptChanges] Could not keep a change in this browser:', error)
      );
    }
    writing = null;
  }

  /** Makes a closed tab's copies this tab's. */
  const take = (from: string) =>
    transact<CopyRow[]>('readwrite', [], (_keys, copies, give) => {
      const request = copies.index('pubkey').getAll(pubkey);
      request.onsuccess = () => {
        const rows = (request.result as CopyRow[]).filter(
          (row) => row.kind === kind && row.tab === from
        );
        for (const row of rows) copies.put({ ...row, tab });
        give(rows);
      };
    });

  return {
    /**
     * Keep this, in place of what was kept under the same name. Null: it's not needed
     * any more. Never throws, so a save doesn't stop because a change can't be kept.
     */
    keep(name: string, make: (() => T) | null): void {
      if (!usable) return;
      if (!make && !ids.has(name) && !putBack.has(name)) return;
      if (!ids.has(name)) ids.set(name, crypto.randomUUID());
      waiting.set(name, make);
      writing ??= writeAll();
    },

    /** Resolves once everything passed to `keep` is written. */
    async written(): Promise<void> {
      while (writing) await writing;
    },

    /** This copy's changes are in this tab now: its own copy replaces that one. */
    nowHere(name: string, copy: CopyRef): void {
      putBack.set(name, [...(putBack.get(name) ?? []), copy]);
    },

    /** An open tab's changes are in this one too, so `wasDeleted` goes for those as well. */
    borrow: (copy: Copy<T>): void => void (usedKey ??= copy.keyId),

    /** Is this one of this tab's own copies, or one that's about to be replaced by one? */
    has: (copy: CopyRef): boolean =>
      [...ids.values()].includes(copy.id) ||
      [...putBack.values()].flat().some((c) => c.id === copy.id && c.stamp === copy.stamp),

    /**
     * Did the cook sign out, or forget this login, in another tab? That deleted what
     * was kept, so what this tab still has mustn't be sent either. Nothing else deletes
     * the key, so this still tells after the cook has signed back in.
     */
    async wasDeleted(): Promise<boolean> {
      if (!usedKey) return false;
      return (await readKey(pubkey).catch(() => ({ id: usedKey })))?.id !== usedKey;
    },

    /** What was deleted, if `wasDeleted`. Anything newer in this tab was changed since. */
    deleted: (name: string): T | undefined => withKey.get(name),

    /** Is there anything from another tab or an earlier visit? Opens none of it. */
    async anyElsewhere(): Promise<boolean> {
      return usable && (await readRows(pubkey, kind)).some((row) => row.tab !== tab);
    },

    /**
     * Picks up what closed tabs left. Resolves once those are handed over. Tabs that
     * are still open are waited for after that: one may be this page before a reload.
     */
    async pickUp(found: (copies: Copy<T>[]) => void): Promise<void> {
      if (!usable) return;
      const tabs = new Set((await readRows(pubkey, kind)).map((row) => row.tab));
      tabs.delete(tab);
      if (!tabs.size) return;
      await hold();
      const pass = async (from: string) => {
        const rows = await take(from);
        usedKey ??= rows[0]?.keyId;
        if (!stop.signal.aborted) found((await openRows(pubkey, rows, parse)).copies);
      };
      const open: string[] = [];
      for (const from of tabs) {
        await navigator.locks.request(lockOf(from), { ifAvailable: true }, async (lock) => {
          if (lock) await pass(from);
          else open.push(from);
        });
      }
      for (const from of open) {
        navigator.locks
          .request(lockOf(from), { signal: stop.signal }, () => pass(from))
          .catch((error) => {
            if (!stop.signal.aborted) console.warn('[KeptChanges] Could not pick up:', error);
          });
      }
    },

    /** The page is closing: a reloaded one can pick these up at once. */
    leave(): void {
      leaving = true;
      release();
    },
    /** The browser brought the page back. */
    back: (): void => void (leaving = false),

    /**
     * The account changed, or the page is done with these. What's being written is
     * finished first. `deleting`: they're about to be deleted, so the lock stays until
     * the page closes, and no other tab can pick them up first.
     */
    async end(deleting = false): Promise<void> {
      stop.abort();
      await this.written();
      if (!deleting) release();
    }
  };
}

export type KeptTab<T> = ReturnType<typeof createKeptTab<T>>;
