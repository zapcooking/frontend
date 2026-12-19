import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const app = vi.hoisted(() => ({ dev: false }));
vi.mock('$app/environment', () => ({
  get dev() {
    return app.dev;
  }
}));

import { createRateDatabase } from '../test/rateDatabase';
import { countRequest, visitorAddress, type RateDatabase } from './rateCounter.server';

const IP = '203.0.113.7';
const limit = (extra = {}) => ({ ip: IP, scope: 'x', perHour: 8, perDay: 30, ...extra });
const HOURLY = { error: 'rate_limited', retryAfter: 3600, scope: 'per-hour' };
const DAILY = { error: 'rate_limited', retryAfter: 86400, scope: 'per-day' };
const together = (n: number, db: RateDatabase, extra = {}) =>
  Promise.all(Array.from({ length: n }, () => countRequest(db, limit(extra))));
const allowed = (results: unknown[]) => results.filter((r) => r === null).length;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-19T10:20:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  app.dev = false;
});

describe('counting requests', () => {
  it('lets exactly the hourly number through when 500 arrive together', async () => {
    const results = await together(500, createRateDatabase());
    expect(allowed(results)).toBe(8);
    expect(results.find((r) => r !== null)).toEqual(HOURLY);
  });

  it('holds the daily number across hours, also when requests arrive together', async () => {
    const db = createRateDatabase();
    let total = 0;
    for (let hour = 10; hour < 15; hour++) {
      vi.setSystemTime(Date.parse(`2026-12-19T${hour}:20:00Z`));
      total += allowed(await together(50, db));
    }
    expect(total).toBe(30);
    expect(await countRequest(db, limit())).toEqual(DAILY);
    vi.setSystemTime(Date.parse('2026-12-20T00:00:01Z'));
    expect(await countRequest(db, limit())).toBeNull();
  });

  it('does not use up the day with refused requests', async () => {
    const db = createRateDatabase();
    await together(100, db);
    vi.setSystemTime(Date.parse('2026-12-19T11:00:00Z'));
    expect(allowed(await together(100, db))).toBe(8);
  });

  it('shares one count between workers', async () => {
    const db = createRateDatabase();
    await together(5, db);
    vi.resetModules();
    const other = await import('./rateCounter.server');
    const there = await Promise.all(
      Array.from({ length: 20 }, () => other.countRequest(db, limit()))
    );
    expect(allowed(there)).toBe(3);
    expect(await countRequest(db, limit())).toEqual(HOURLY);
  });

  it('counts each visitor and each scope apart', async () => {
    const db = createRateDatabase();
    await together(20, db);
    expect(await countRequest(db, limit({ ip: '203.0.113.8' }))).toBeNull();
    expect(await countRequest(db, limit({ scope: 'y' }))).toBeNull();
  });

  it('counts one IPv6 connection as one visitor', async () => {
    const results = [];
    const db = createRateDatabase();
    for (let i = 1; i < 20; i++)
      results.push(await countRequest(db, limit({ ip: `2001:db8:0:1::${i}` })));
    expect(allowed(results)).toBe(8);
    expect(await countRequest(db, limit({ ip: '2001:db8:0:2::1' }))).toBeNull();
  });
});

describe('visitorAddress', () => {
  it('reads every way of writing an address', () => {
    for (const [ip, want] of [
      [IP, IP],
      [`::ffff:${IP}`, IP],
      ['2001:db8:0:1:2:3:4:5', '2001:db8:0:1'],
      ['2001:0DB8::1:0:0:1', '2001:db8:0:0'],
      ['2001:db8::', '2001:db8:0:0'],
      ['::1', '0:0:0:0']
    ])
      expect(visitorAddress(ip)).toBe(want);
  });
});

describe('what is stored', () => {
  it('never has the address, and changes every day', async () => {
    const db = createRateDatabase();
    await countRequest(db, limit());
    const [first] = db.rows('rate_counts');
    expect(JSON.stringify([db.rows('rate_counts'), db.rows('rate_salts')])).not.toContain(IP);
    vi.setSystemTime(Date.parse('2026-12-20T10:20:00Z'));
    await countRequest(db, limit());
    const hashes = [first, ...db.rows('rate_counts')].map((r) => String(r.key).split(':').pop());
    expect(new Set(hashes).size).toBe(2);
  });

  it('is gone after its day, salts included', async () => {
    const db = createRateDatabase();
    await countRequest(db, limit());
    vi.setSystemTime(Date.parse('2026-12-20T00:00:00Z'));
    await countRequest(db, limit());
    expect(db.rows('rate_counts').every((r) => String(r.key).includes('2026-12-20'))).toBe(true);
    expect(db.rows('rate_salts').map((r) => r.day)).toEqual(['2026-12-20']);
  });
});

describe('when it cannot count', () => {
  it('says so', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = {
      prepare: () => {
        throw new Error('down');
      }
    };
    expect(await countRequest(broken, limit())).toBe('unavailable');
    expect(await countRequest(undefined, limit())).toBe('unavailable');
    expect(log).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(log.mock.calls)).not.toContain(IP);
  });

  it('lets local development through without a database', async () => {
    app.dev = true;
    expect(await countRequest(undefined, limit())).toBeNull();
  });

  it('still allows a counted request when old rows cannot be deleted', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = createRateDatabase();
    vi.setSystemTime(Date.parse('2026-12-19T20:00:00Z'));
    const noDelete: RateDatabase = {
      prepare: (sql) => {
        if (sql.startsWith('DELETE')) throw new Error('down');
        return db.prepare(sql);
      }
    };
    expect(await countRequest(noDelete, limit())).toBeNull();
  });
});
