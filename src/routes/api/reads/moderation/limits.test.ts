import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ countRequest: vi.fn() }));
vi.mock('$lib/rateCounter.server', () => ({ countRequest: mocks.countRequest }));

import { createKvFake } from '../../../../test/liveStreamStub';
import { dailyIpHash } from '$lib/ipRateLimit.server';
import { POST as hit } from './hit/+server';
import { POST as report } from './report/+server';

const db = { db: true };
const send = (handler: typeof hit | typeof report) =>
  handler({
    request: new Request('https://zap.cooking/x', { method: 'POST', body: 'not json' }),
    platform: { env: { SCHEDULER_DB: db } },
    getClientAddress: () => '203.0.113.7'
  } as never);

beforeEach(() => mocks.countRequest.mockReset());

describe('limits on Reads reports and matches', () => {
  it('refuse over the limit, and go on when the request cannot be counted', async () => {
    const limited = { error: 'rate_limited', retryAfter: 3600, scope: 'per-hour' };
    for (const [handler, scope, perHour, perDay] of [
      [hit, 'reads-mod-hit', 60, 200],
      [report, 'reads-mod-report', 8, 20]
    ] as const) {
      mocks.countRequest.mockReset().mockResolvedValue(limited);
      const over = await send(handler);
      expect(over.status).toBe(429);
      expect(await over.json()).toEqual(limited);
      expect(mocks.countRequest.mock.calls).toEqual([
        [db, { ip: '203.0.113.7', scope, perHour, perDay }]
      ]);
      for (const ok of ['unavailable', null]) {
        mocks.countRequest.mockResolvedValue(ok);
        expect((await send(handler)).status).toBe(400); // it got as far as the body
      }
    }
  });

  it('keep the hash the admin page shows, and take a report that cannot be counted', async () => {
    mocks.countRequest.mockResolvedValue('unavailable');
    const kv = createKvFake();
    const res = await report({
      request: new Request('https://zap.cooking/x', {
        method: 'POST',
        body: JSON.stringify({ pubkey: 'a'.repeat(64), eventId: '1'.repeat(64), reason: 'spam' })
      }),
      platform: { env: { GATED_CONTENT: kv } },
      getClientAddress: () => '203.0.113.7'
    } as never);
    expect(res.status).toBe(200);
    const logs = [...kv.data.values()].filter((v) => v.includes('ipHash'));
    expect(logs).toHaveLength(1);
    const { ipHash } = JSON.parse(logs[0]);
    expect(ipHash).toMatch(/^[0-9a-f]{64}$/);
    expect(ipHash).toBe(await dailyIpHash(kv, '203.0.113.7'));
  });
});
