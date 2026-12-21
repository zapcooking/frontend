/**
 * Enough of IndexedDB and the Web Locks API for `$lib/keptChanges`, in memory.
 * Transactions run one at a time, and each request answers a moment later.
 */
type Row = Record<string, any>;

export function fakeKeptStorage() {
  const tables = new Map<string, { keyPath: string; rows: Map<string, Row> }>();
  /** `full`: every write fails, as when the disk is full. `blocked`: nothing can be read either. */
  const state = { full: false, blocked: false };
  let last: Promise<unknown> = Promise.resolve();

  function transaction() {
    // As when the browser closed the connection, and won't open it again.
    if (state.blocked) throw new DOMException('blocked', 'InvalidStateError');
    const tx: Row = { error: null };
    const queue: (() => void)[] = [];
    tx.objectStore = (name: string) => {
      const { keyPath, rows } = tables.get(name)!;
      const ask = (work: () => unknown) => {
        const request: Row = {};
        queue.push(() => {
          request.result = work();
          request.onsuccess?.();
        });
        return request;
      };
      const by = (index: string, value: unknown) =>
        [...rows.values()].filter((row) => row[index] === value);
      return {
        get: (key: string) => ask(() => structuredClone(rows.get(key))),
        delete: (key: string) => ask(() => void rows.delete(key)),
        put: (row: Row) =>
          ask(() => {
            if (state.full) throw new DOMException('full', 'QuotaExceededError');
            rows.set(row[keyPath], structuredClone(row));
          }),
        index: (index: string) => ({
          getAll: (value: unknown) => ask(() => by(index, value).map((r) => structuredClone(r))),
          getAllKeys: (value: unknown) => ask(() => by(index, value).map((r) => r[keyPath]))
        })
      };
    };
    last = last.then(async () => {
      await Promise.resolve();
      const before = [...tables].map(([name, t]) => [name, new Map(t.rows)] as const);
      try {
        while (queue.length) {
          queue.shift()!();
          await Promise.resolve();
        }
        tx.oncomplete?.();
      } catch (error) {
        for (const [name, rows] of before) tables.get(name)!.rows = rows;
        tx.error = error;
        tx.onabort?.();
      }
    });
    return tx;
  }

  const db = {
    transaction,
    close() {},
    createObjectStore(name: string, { keyPath }: { keyPath: string }) {
      tables.set(name, { keyPath, rows: new Map() });
      return { createIndex() {} };
    }
  };
  const indexedDB = {
    open() {
      const request: Row = { result: db };
      queueMicrotask(() => {
        if (state.blocked) {
          request.error = new DOMException('blocked', 'SecurityError');
          return request.onerror?.();
        }
        if (!tables.size) request.onupgradeneeded?.();
        request.onsuccess?.();
      });
      return request;
    }
  };

  const lines = new Map<string, (() => void)[]>();
  const next = (line: (() => void)[]) => {
    line.shift();
    line[0]?.();
  };
  const locks = {
    async request(name: string, ...rest: any[]) {
      const run = rest.pop();
      const { ifAvailable, signal } = rest[0] ?? {};
      const line = lines.get(name) ?? [];
      lines.set(name, line);
      if (ifAvailable && line.length) return run(null);
      let turn!: () => void;
      const mine = new Promise<void>((resolve, reject) => {
        turn = resolve;
        signal?.addEventListener('abort', () => {
          const at = line.indexOf(turn);
          if (at > 0) line.splice(at, 1);
          if (at !== 0) reject(signal.reason);
        });
      });
      line.push(turn);
      if (line[0] === turn) turn();
      await mine;
      try {
        return await run({ name });
      } finally {
        // Not when `stopSaving` already ended it.
        if (line[0] === turn) next(line);
      }
    }
  };
  return {
    indexedDB,
    locks,
    state,
    /** What's stored, as it is. */
    rows: (name: 'keys' | 'copies') => [...(tables.get(name)?.rows.values() ?? [])],
    put: (name: 'keys' | 'copies', row: Row) =>
      tables.get(name)!.rows.set(row[tables.get(name)!.keyPath], row),
    /** Forgets what's stored, keeping the tables. */
    empty: () => tables.forEach((t) => t.rows.clear()),
    isHeld: (name: string) => !!lines.get(name)?.length,
    /** The page that was saving closed: its turn (`$lib/services/saveTurn`) is over. */
    stopSaving: () =>
      lines.forEach((line, name) => name.startsWith('zapcooking-saves:') && next(line))
  };
}
