import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import type { RateDatabase } from '../lib/rateCounter.server';

const MIGRATIONS = ['0014_create_rate_counts.sql', '0015_create_note_review_credits.sql'];

/**
 * Real SQLite, with the migrations' tables. Each call waits a turn first, as a real
 * database does, so requests sent together really do overlap.
 */
export function createRateDatabase(): RateDatabase & {
  rows(table: 'rate_counts' | 'rate_salts' | 'note_review_credits'): Record<string, unknown>[];
} {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const sqlite = new DatabaseSync(':memory:');
  for (const file of MIGRATIONS) sqlite.exec(readFileSync(`migrations/scheduler/${file}`, 'utf8'));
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
