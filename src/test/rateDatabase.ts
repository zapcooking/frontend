import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import type { RateDatabase } from '../lib/rateCounter.server';

/**
 * Real SQLite, with the migration's tables. Each call waits a turn first, as a real
 * database does, so requests sent together really do overlap.
 */
export function createRateDatabase(): RateDatabase & {
  rows(table: 'rate_counts' | 'rate_salts'): Record<string, unknown>[];
} {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync('migrations/scheduler/0014_create_rate_counts.sql', 'utf8'));
  const turn = () => new Promise((resolve) => setImmediate(resolve));
  return {
    rows: (table) => sqlite.prepare(`SELECT * FROM ${table}`).all(),
    prepare: (sql) => ({
      bind: (...values) => ({
        async first<T>() {
          await turn();
          return (sqlite.prepare(sql).get(...values) ?? null) as T | null;
        },
        async run() {
          await turn();
          return { meta: { changes: Number(sqlite.prepare(sql).run(...values).changes) } };
        }
      })
    })
  };
}
