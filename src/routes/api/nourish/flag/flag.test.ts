import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createKvFake } from '../../../../test/liveStreamStub';
import { createRateDatabase } from '../../../../test/rateDatabase';
import { POST } from './+server';

let kv: ReturnType<typeof createKvFake>;
let db: ReturnType<typeof createRateDatabase> | { prepare(): never };
const at = (time: string) => vi.setSystemTime(Date.parse(`2026-12-19T${time}Z`));
const flags = () => [...kv.data.keys()].filter((k) => k.startsWith('flag:')).length;

const flag = (n: number) =>
  POST({
    request: new Request('https://zap.cooking/api/nourish/flag', {
      method: 'POST',
      body: JSON.stringify({
        target: `scan:${n}`,
        dimension: 'gut',
        direction: 'too-high',
        score: 5,
        nourishVer: '1'
      })
    }),
    platform: { env: { NOURISH_FLAGS: kv, SCHEDULER_DB: db } },
    getClientAddress: () => '203.0.113.7'
  } as never);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at('10:00:00');
  kv = createKvFake();
  db = createRateDatabase();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('POST /api/nourish/flag limits', () => {
  it('takes one a minute, also when 50 arrive together', async () => {
    const all = await Promise.all(Array.from({ length: 50 }, (_, n) => flag(n)));
    expect(all.filter((r) => r.status === 200).length).toBe(1);
    const refused = all.find((r) => r.status === 429)!;
    expect(await refused.json()).toEqual({
      error: 'rate_limited',
      retryAfter: 60,
      scope: 'per-minute'
    });
    expect(flags()).toBe(1);
    at('10:01:00');
    expect((await flag(99)).status).toBe(200);
  });

  it('takes ten an hour', async () => {
    const results = [];
    for (let n = 10; n < 22; n++) {
      at(`10:${n}:00`);
      results.push(await flag(n));
    }
    expect(results.map((r) => r.status)).toEqual([...Array(10).fill(200), 429, 429]);
    expect((await results[10].json()).scope).toBe('per-hour');
  });

  it('counts a repeat of the same flag only once, and takes a flag it cannot count', async () => {
    await flag(1);
    expect(await (await flag(1)).json()).toEqual({ ok: true, duplicate: true });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    db = {
      prepare() {
        throw new Error('down');
      }
    };
    expect((await flag(2)).status).toBe(200);
    expect(flags()).toBe(2);
  });
});
