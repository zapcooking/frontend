/** The daily Cook+ reminder: who gets it, what it says, and that nobody gets it twice. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, getPublicKey, nip04, verifyEvent } from 'nostr-tools';
import { createRateDatabase } from '../../../../test/rateDatabase';

type Event = ReturnType<typeof finalizeEvent>;
const relays = vi.hoisted(() => ({ got: [] as unknown[], fail: 0, tries: 0 }));
vi.mock('$lib/rawPublish', () => ({
  publishEventRaw: vi.fn(async (event: unknown) => {
    relays.tries++;
    if (relays.fail-- > 0) throw new Error('no relay took it');
    relays.got.push(event);
    return 1;
  })
}));

import { FIXED_FOUNDERS } from '$lib/fixedFounders.server';
import { ALERT_RELAYS } from '$lib/live/reportAlert.server';
import { publishEventRaw } from '$lib/rawPublish';
import { POST } from './+server';

const DAY = 24 * 60 * 60 * 1000;
const HOUR = DAY / 24;
const NOW = Date.parse('2027-01-16T09:00:00Z');
const SENDER = '7'.repeat(64);

/** Made-up members, whose keys we have so the test can read what they got. */
const secret = (n: number) => Uint8Array.from({ length: 32 }, () => n);
const key = (n: number) => getPublicKey(secret(n));
const member = (n: number, over: Record<string, unknown> = {}) => ({
  pubkey: key(n),
  status: 'active',
  subscription_end: new Date(NOW + 6.5 * DAY).toISOString(),
  payment_id: `receive_${n}`,
  payment_method: 'lightning_strike',
  ...over
});
const ends = (days: number) => ({ subscription_end: new Date(NOW + days * DAY).toISOString() });

let members: ReturnType<typeof member>[];
let db: ReturnType<typeof createRateDatabase>;
let env: Record<string, unknown>;
const run = async () => {
  const request = new Request('https://zap.cooking/x', {
    method: 'POST',
    headers: { authorization: 'Bearer cron-secret' }
  });
  const res = (await POST({ request, platform: { env } } as never)) as Response;
  const text = await res.text();
  expect(text).not.toMatch(/[0-9a-f]{16}/); // Never part of a key.
  return { status: res.status, body: JSON.parse(text) };
};
const reminded = () => (relays.got as Event[]).map((e) => e.tags[0][1]);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  relays.got = [];
  relays.fail = 0;
  relays.tries = 0;
  members = [member(1)];
  db = createRateDatabase();
  env = {
    CRON_SECRET: 'cron-secret',
    RELAY_API_SECRET: 'api\n',
    NOTIFICATION_PRIVATE_KEY: SENDER,
    SCHEDULER_DB: db
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit) => {
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer api');
      const url = new URL(input);
      const [limit, offset] = ['limit', 'offset'].map((k) => Number(url.searchParams.get(k)));
      return Response.json({
        members: members.slice(offset, offset + limit),
        total: members.length
      });
    })
  );
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('sends a private message from the notification account, with the end date', async () => {
  members = [member(1, ends(7))];
  expect(await run()).toEqual({
    status: 200,
    body: { success: true, due: 1, sent: 1, already: 0, failed: 0, unclear: 0 }
  });
  const [event] = relays.got as Event[];
  expect(verifyEvent(event)).toBe(true);
  expect(event).toMatchObject({ kind: 4, tags: [['p', key(1)]], created_at: NOW / 1000 });
  expect(event.pubkey).toBe(getPublicKey(Uint8Array.from({ length: 32 }, () => 0x77)));
  expect(nip04.decrypt(secret(1), event.pubkey, event.content))
    .toBe(`⚡ Your Zap Cooking membership is due for renewal in 7 days
(January 23, 2027)
Renew to continue your Zap Cooking membership without interruption.
🔗 Renew here: https://zap.cooking/membership/cook-plus-checkout?period=annual
We're glad you're cooking with us 🍳`);
  expect(vi.mocked(publishEventRaw).mock.calls[0][1]).toEqual(ALERT_RELAYS);
});

it('links to checkout on the plan they had, or annual if we cannot tell', async () => {
  const lasting = (days: number) => ({
    subscription_start: new Date(NOW + (6.5 - days) * DAY).toISOString()
  });
  const cases: [Record<string, unknown>, string][] = [
    [lasting(28), 'monthly'],
    [lasting(31), 'monthly'],
    [lasting(59), 'annual'],
    [lasting(365), 'annual'],
    [{}, 'annual'],
    [{ subscription_start: null }, 'annual'],
    [{ subscription_start: 'soon' }, 'annual']
  ];
  members = cases.map(([over], i) => member(i + 1, over));
  expect((await run()).body).toMatchObject({ due: 7, sent: 7, failed: 0 });
  const links = (relays.got as Event[]).map(
    (e, i) => nip04.decrypt(secret(i + 1), e.pubkey, e.content).match(/Renew here: (.*)/)?.[1]
  );
  expect(links).toEqual(
    cases.map(([, plan]) => `https://zap.cooking/membership/cook-plus-checkout?period=${plan}`)
  );
});

describe('who gets it', () => {
  it('only memberships that end in 6 to 7 days', async () => {
    members = [0.5, 3, 5.9, 6.01, 6.99, 7.01, 30, -1].map((days, i) => member(i + 1, ends(days)));
    await run();
    expect(reminded()).toEqual([key(4), key(5)]);
  });

  it('Lightning members, not card members or Founders', async () => {
    members = [
      member(1, { payment_method: 'lightning' }), // Added by hand.
      member(2, { payment_method: 'stripe' }),
      member(3, { payment_id: 'genesis_7' }),
      member(4, { payment_id: 'GENESIS_8' }),
      member(5, { payment_id: 'founder' }),
      member(6, { pubkey: FIXED_FOUNDERS[2] }),
      member(7, { status: 'cancelled' }),
      member(8, { status: 'expired' })
    ];
    expect((await run()).body).toMatchObject({ due: 1, sent: 1, unclear: 0 });
    expect(reminded()).toEqual([key(1)]);
  });

  it("nobody whose way of paying we don't know, but it says how many", async () => {
    members = [member(1, { payment_method: null }), member(2, { payment_method: 'cash' })];
    expect((await run()).body).toMatchObject({ due: 0, sent: 0, unclear: 2 });
    expect(relays.tries).toBe(0);
  });

  it('members past the first page too', async () => {
    const others = Array.from({ length: 1200 }, () => member(2, ends(200)));
    members = [...others, member(1)];
    await run();
    expect(reminded()).toEqual([key(1)]);
  });

  it('nobody, if the list is cut short', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) =>
        Response.json({ members: input.includes('offset=0') ? [member(1)] : [], total: 2 })
      )
    );
    expect((await run()).status).toBe(500);
    expect(relays.tries).toBe(0);
  });
});

describe('once for each end date', () => {
  it('running it again, or twice at once, sends no second one', async () => {
    await Promise.all([run(), run()]);
    vi.setSystemTime(NOW + HOUR / 2);
    expect((await run()).body).toMatchObject({ success: true, due: 1, sent: 0, already: 1 });
    expect(reminded()).toEqual([key(1)]);
  });

  it('every day at 9, also when it starts a little late, finds each member once', async () => {
    const late = [0, 40, 5, 90, 0, 15, 2, 30, 0, 60].map((s) => s * 1000);
    members = Array.from({ length: 48 }, (_, i) => member(i + 1, ends(7 + i / 8)));
    // Just too far off for the first run, and just under 6 days when the late second one starts.
    members.push(member(60, ends(7 + 20_000 / DAY)));
    for (const [day, by] of late.entries()) {
      vi.setSystemTime(NOW + day * DAY + by);
      await run();
    }
    expect(reminded().sort()).toEqual(members.map((m) => m.pubkey).sort());
  });

  it('after a renewal, the new end date gets its own', async () => {
    await run();
    members = [member(1, ends(6.5 + 30))];
    vi.setSystemTime(NOW + 30 * DAY);
    await run();
    expect(reminded()).toEqual([key(1), key(1)]);
  });

  it('keeps no key, and drops the row long after the end', async () => {
    await run();
    const [row] = db.rows('membership_reminders');
    expect(JSON.stringify(row)).not.toContain(key(1));
    members = [];
    vi.setSystemTime(NOW + 66 * DAY);
    await run();
    expect(db.rows('membership_reminders')).toHaveLength(1);
    vi.setSystemTime(NOW + 67 * DAY);
    await run();
    expect(db.rows('membership_reminders')).toHaveLength(0);
  });
});

describe('when something fails', () => {
  it('a second try sends the same message', async () => {
    relays.fail = 1;
    expect((await run()).body).toMatchObject({ success: true, sent: 1 });
    const ids = vi
      .mocked(publishEventRaw)
      .mock.calls.slice(-2)
      .map((call: unknown[]) => (call[0] as Event).id);
    expect(ids[0]).toBe(ids[1]);
  });

  it('no relay takes it: an error, no later repeat, and the others still get theirs', async () => {
    members = [member(1), member(2)];
    relays.fail = 2;
    expect(await run()).toMatchObject({
      status: 500,
      body: { success: false, due: 2, sent: 1, failed: 1 }
    });
    expect(reminded()).toEqual([key(2)]);
    expect((await run()).body).toMatchObject({ success: true, sent: 0, already: 2 });
  });

  it("a member whose key isn't a real account doesn't stop the others", async () => {
    // 64 hex characters, but no such point: checkout takes it, and signing for it throws.
    members = [member(9, { pubkey: 'f'.repeat(64) }), member(1), member(2)];
    expect(await run()).toMatchObject({
      status: 500,
      body: { success: false, due: 3, sent: 2, failed: 1 }
    });
    expect(reminded()).toEqual([key(1), key(2)]);
  });

  it("a row that can't be saved: nothing for that member, and the others get theirs", async () => {
    members = [member(1), member(2), member(3)];
    let inserts = 0;
    env.SCHEDULER_DB = {
      prepare: (sql: string) => {
        if (sql.startsWith('INSERT') && ++inserts === 2) throw new Error('D1 is busy');
        return db.prepare(sql);
      }
    };
    expect(await run()).toMatchObject({
      status: 500,
      body: { success: false, due: 3, sent: 2, failed: 1 }
    });
    expect(reminded()).toEqual([key(1), key(3)]);
  });

  it("a wrong sender key is an error and doesn't use up the reminder", async () => {
    env.NOTIFICATION_PRIVATE_KEY = 'nonsense';
    expect((await run()).status).toBe(500);
    env.NOTIFICATION_PRIVATE_KEY = SENDER;
    expect((await run()).body).toMatchObject({ sent: 1 });
  });

  it('nothing goes out without the saved rows, or with a setting missing', async () => {
    env.SCHEDULER_DB = {
      prepare: () => {
        throw new Error('no such table');
      }
    };
    expect((await run()).status).toBe(500);
    for (const name of ['SCHEDULER_DB', 'RELAY_API_SECRET', 'NOTIFICATION_PRIVATE_KEY']) {
      const all = { ...env, SCHEDULER_DB: db };
      env = { ...all, [name]: undefined };
      expect((await run()).status, name).toBe(503);
      env = all;
    }
    expect(relays.tries).toBe(0);
  });
});
