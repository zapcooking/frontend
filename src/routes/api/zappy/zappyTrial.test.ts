import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createTrialDatabase } from '../../../test/cheffyTrialDatabase';
import {
  FREE_MESSAGES_A_DAY,
  FREE_MESSAGES_PER_ADDRESS,
  GIVEN_BACK_A_DAY,
  trialRemaining
} from '../../../lib/cheffyTrial.server';
const mocks = vi.hoisted(() => ({ verify: vi.fn(), member: vi.fn() }));
vi.mock('$lib/nip98.server', () => ({ verifyNip98: mocks.verify }));
vi.mock('$lib/membershipApi.server', () => ({ checkMembership: mocks.member }));
import { POST } from './+server';
import { POST as STATUS } from './trial-status/+server';
const pubkey = 'a'.repeat(64);
let db: ReturnType<typeof createTrialDatabase>;
const fetcher = vi.fn();
const body = (id: number) => ({
  mode: 'chat',
  prompt: 'What can I make with beans?',
  experience: true,
  trialRequestId: `message-request-${id}`
});
let address = '203.0.113.1';
function event(payload: unknown, database: unknown = db, signal?: AbortSignal, ctx?: unknown) {
  return {
    getClientAddress: () => address,
    request: new Request('https://zap.cooking/api/zappy', {
      method: 'POST',
      signal,
      headers: { authorization: 'Nostr proof', 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    }),
    platform: {
      ctx,
      env: {
        OPENAI_API_KEY: 'test',
        MEMBERSHIP_ENABLED: 'true',
        RELAY_API_SECRET: 'test',
        SCHEDULER_DB: database
      }
    }
  } as never;
}
beforeEach(() => {
  db = createTrialDatabase();
  address = '203.0.113.1';
  mocks.verify.mockReset().mockResolvedValue({ ok: true, pubkey });
  mocks.member
    .mockReset()
    .mockResolvedValue({ state: 'inactive', found: false, reason: 'not-found' });
  fetcher.mockReset().mockResolvedValue({
    ok: true,
    json: async () => ({ choices: [{ message: { content: 'Try a bean stew.' } }] })
  });
  vi.stubGlobal('fetch', fetcher);
});
describe('three signed-in text samples', () => {
  it('counts three successful messages and refuses the fourth before a model call', async () => {
    for (let i = 0; i < 3; i++) {
      const r = await POST(event(body(i)));
      expect(r.status).toBe(200);
      expect((await r.json()).trial.remaining).toBe(2 - i);
    }
    const r = await POST(event(body(3)));
    expect(r.status).toBe(429);
    expect((await r.json()).code).toBe('CHEFFY_EXPERIENCE_USED');
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('holds the cap across concurrent API calls and duplicate in-flight IDs', async () => {
    let finish: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    fetcher.mockImplementation(async () => {
      await gate;
      return {
        ok: true,
        json: async () => ({ choices: [{ message: { content: 'Cook beans.' } }] })
      };
    });
    const pending = Array.from({ length: 6 }, (_, i) => POST(event(body(i))));
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
    const duplicate = await POST(event(body(0)));
    expect(duplicate.status).toBe(409);
    expect((await duplicate.json()).code).toBe('TRIAL_REQUEST_IN_PROGRESS');
    finish!();
    const responses = await Promise.all(pending);
    expect(responses.filter((r) => r.status === 200)).toHaveLength(3);
    expect(responses.filter((r) => r.status === 429)).toHaveLength(3);
  });
  it('does not reset quota when client cookies or body identities change', async () => {
    for (let i = 0; i < 3; i++) await POST(event(body(i)));
    const r = await POST(event({ ...body(4), pubkey: 'b'.repeat(64), used: 0 }));
    expect(r.status).toBe(429);
  });
  it('deduplicates successful request retries without retaining chat content', async () => {
    await POST(event(body(0)));
    const r = await POST(event(body(0)));
    expect(r.status).toBe(409);
    expect((await r.json()).code).toBe('TRIAL_REQUEST_COMPLETED');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await trialRemaining(db, pubkey)).toBe(2);
  });
  it('releases failed model attempts for a same-ID retry', async () => {
    fetcher.mockResolvedValueOnce({ ok: false, json: async () => ({}) });
    expect((await POST(event(body(0)))).status).toBe(500);
    expect(await trialRemaining(db, pubkey)).toBe(3);
    expect((await POST(event(body(0)))).status).toBe(200);
  });
  it('keeps formatting paid and validation above reservations', async () => {
    expect((await POST(event({ ...body(0), mode: 'format' }))).status).toBe(403);
    expect((await POST(event({ ...body(0), prompt: 'x'.repeat(751) }))).status).toBe(400);
    expect(await trialRemaining(db, pubkey)).toBe(3);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('fails closed when the database or schema is unavailable', async () => {
    expect((await POST(event(body(0), null))).status).toBe(503);
    expect(
      (
        await POST(
          event(body(0), {
            prepare() {
              throw Error('missing table');
            }
          })
        )
      ).status
    ).toBe(503);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('keeps members outside the trial ledger', async () => {
    mocks.member.mockResolvedValue({ state: 'active' });
    for (let i = 0; i < 4; i++)
      expect((await POST(event({ prompt: 'Hello', mode: 'chat' }, null))).status).toBe(200);
  });
  it('returns signed private status and refuses unauthenticated status requests', async () => {
    await POST(event(body(0)));
    const r = await STATUS(event({}));
    expect(r.headers.get('cache-control')).toBe('private, no-store');
    expect(await r.json()).toEqual({ remaining: 2, limit: 3 });
    mocks.verify.mockResolvedValue({ ok: false });
    expect((await STATUS(event({}))).status).toBe(401);
  });
});

describe('limits on free messages from many accounts', () => {
  let n = 0;
  /** One message from a brand-new account. */
  const newAccount = () => {
    mocks.verify.mockResolvedValueOnce({ ok: true, pubkey: String(++n).padStart(64, '0') });
    return POST(event(body(n)));
  };
  const many = (count: number, send = newAccount) =>
    Promise.all(Array.from({ length: count }, send));
  const ok = (all: Response[]) => all.filter((r) => r.status === 200).length;
  /** As if this many were already sent today, from other addresses and in earlier hours. */
  const sentToday = async (count: number) => {
    address = '198.51.100.9';
    await newAccount();
    db.exec(
      `UPDATE rate_counts SET count = ${count} WHERE key LIKE 'cheffy-free-all:__________:%'`
    );
    fetcher.mockClear();
    address = '203.0.113.1';
  };
  afterEach(() => void vi.useRealTimers());

  it('one address gets its hourly limit however many accounts ask at once', async () => {
    const all = await many(80);
    expect(ok(all)).toBe(FREE_MESSAGES_PER_ADDRESS.perHour);
    expect(fetcher).toHaveBeenCalledTimes(FREE_MESSAGES_PER_ADDRESS.perHour);
    const refused = all.find((r) => r.status === 429)!;
    const answer = await refused.json();
    expect(answer.code).toBe('RATE_LIMITED');
    expect(answer.error).toContain('in an hour');
    address = '203.0.113.2';
    expect((await newAccount()).status).toBe(200);
  });

  it('one address gets its daily limit', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let sent = 0;
    for (const hour of ['08', '09', '10']) {
      vi.setSystemTime(Date.parse(`2026-12-20T${hour}:00:00Z`));
      sent += ok(await many(40));
    }
    expect(sent).toBe(FREE_MESSAGES_PER_ADDRESS.perDay);
    expect((await (await newAccount()).json()).error).toContain('tomorrow');
    vi.setSystemTime(Date.parse('2026-12-21T00:00:00Z'));
    expect((await newAccount()).status).toBe(200);
  });

  it('the whole site stops at its daily limit, whatever the address', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await sentToday(FREE_MESSAGES_A_DAY - 2);
    const all = await many(6, () => {
      address = `203.0.113.${n + 10}`;
      return newAccount();
    });
    expect(ok(all)).toBe(2);
    expect(fetcher).toHaveBeenCalledTimes(2);
    // Logged so we notice, with nothing about who asked.
    const line = "[Cheffy] the site's 1000 free messages for today are used up";
    expect(warn.mock.calls).toEqual(Array(4).fill([line]));
    warn.mockClear();
    db.exec("DELETE FROM rate_counts WHERE key LIKE 'cheffy-free-all:%'");
    address = '203.0.113.99';
    expect(ok(await many(40))).toBe(FREE_MESSAGES_PER_ADDRESS.perHour);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a refused message is not used up', async () => {
    await sentToday(FREE_MESSAGES_A_DAY);
    const refused = await POST(event(body(0)));
    expect(refused.status).toBe(429);
    expect((await refused.json()).error).toContain('tomorrow');
    expect(await trialRemaining(db, pubkey)).toBe(3);
  });

  it("a message that can't be counted is refused, and not used up", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    db.exec('DROP TABLE rate_counts');
    const r = await POST(event(body(0)));
    expect(r.status).toBe(503);
    expect((await r.json()).code).toBe('TRY_AGAIN');
    expect(fetcher).not.toHaveBeenCalled();
    expect(await trialRemaining(db, pubkey)).toBe(3);
  });

  it("a fourth message or a repeat doesn't use up the address's limit", async () => {
    for (let i = 0; i < 3; i++) await POST(event(body(i)));
    for (let i = 0; i < 40; i++) await POST(event(body(i % 5)));
    expect(ok(await many(40))).toBe(FREE_MESSAGES_PER_ADDRESS.perHour - 3);
  });

  it('members are not stopped by the free-message cap', async () => {
    await sentToday(FREE_MESSAGES_A_DAY);
    mocks.member.mockResolvedValue({ state: 'active' });
    const all = await many(10, () => POST(event({ prompt: 'Hello', mode: 'chat' })));
    expect(ok(all)).toBe(10);
    mocks.member.mockResolvedValue({ state: 'inactive', found: false, reason: 'not-found' });
    db.exec("DELETE FROM rate_counts WHERE key LIKE 'cheffy-free-all:%'");
    expect((await newAccount()).status).toBe(200);
  });
});

describe('leaving before the reply', () => {
  /** The AI answers only when it's told to stop. */
  const leave = async (id: number, ctx?: unknown) => {
    const person = new AbortController();
    fetcher.mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(new DOMException('', 'AbortError')));
          person.abort();
        })
    );
    return POST(event(body(id), db, person.signal, ctx));
  };
  afterEach(() => void vi.useRealTimers());

  it('gives the message back a few times a day, then uses it up', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-12-20T08:00:00Z'));
    for (let i = 0; i < GIVEN_BACK_A_DAY; i++) {
      await leave(i);
      expect(await trialRemaining(db, pubkey)).toBe(3);
    }
    await leave(10);
    expect(await trialRemaining(db, pubkey)).toBe(2);
    vi.setSystemTime(Date.parse('2026-12-21T00:00:00Z'));
    await leave(11);
    expect(await trialRemaining(db, pubkey)).toBe(2);
  });

  it('leaving over and over stops calling the AI', async () => {
    for (let i = 0; i < 20; i++) await leave(i);
    expect(fetcher).toHaveBeenCalledTimes(GIVEN_BACK_A_DAY + 3);
  });

  it('one account leaving does not use up what another gets back', async () => {
    for (let i = 0; i <= GIVEN_BACK_A_DAY; i++) await leave(i);
    expect(await trialRemaining(db, pubkey)).toBe(2);
    const other = 'b'.repeat(64);
    mocks.verify.mockResolvedValue({ ok: true, pubkey: other });
    await leave(0);
    expect(await trialRemaining(db, other)).toBe(3);
  });

  it('a failed reply is always given back, and a message the AI never saw is not counted', async () => {
    fetcher.mockResolvedValue({ ok: false, json: async () => ({}) });
    for (let i = 0; i < 6; i++) await POST(event(body(i)));
    expect(await trialRemaining(db, pubkey)).toBe(3);
    db.exec("UPDATE rate_counts SET count = 60 WHERE key LIKE 'cheffy-free:%'");
    for (let i = 0; i < 6; i++) await POST(event(body(i), db, AbortSignal.abort()));
    expect(await trialRemaining(db, pubkey)).toBe(3);
    db.exec("DELETE FROM rate_counts WHERE key LIKE 'cheffy-free:%'");
    await leave(7);
    expect(await trialRemaining(db, pubkey)).toBe(3);
  });

  it('keeps the request going until the message is given back', async () => {
    const kept: Promise<unknown>[] = [];
    const work = leave(0, { waitUntil: (p: Promise<unknown>) => void kept.push(p) });
    expect(kept).toHaveLength(1);
    await kept[0];
    expect(await trialRemaining(db, pubkey)).toBe(3);
    await work;
  });

  it('a message whose give-back was cut off is free again after five minutes', async () => {
    const held = (id: number, ago: number) =>
      db.exec(
        `INSERT INTO cheffy_trial_turns VALUES ('${pubkey}', 'message-request-${id}', 'pending', ${Date.now() - ago})`
      );
    for (const id of [0, 1]) held(id, 5 * 60_000 + 1000);
    held(2, 4 * 60_000);
    expect(await trialRemaining(db, pubkey)).toBe(2);
    expect((await POST(event(body(0)))).status).toBe(200);
    expect((await POST(event(body(2)))).status).toBe(409);
    expect((await POST(event(body(3)))).status).toBe(200);
    expect((await POST(event(body(4)))).status).toBe(429);
  });

  it("clearing an account's old holds leaves everyone else's alone", async () => {
    const other = 'b'.repeat(64);
    const old = Date.now() - 6 * 60_000;
    db.exec(
      `INSERT INTO cheffy_trial_turns VALUES ('${other}', 'message-request-0', 'pending', ${old})`
    );
    expect((await POST(event(body(0)))).status).toBe(200);
    const row = db.prepare('SELECT status FROM cheffy_trial_turns WHERE pubkey = ?').bind(other);
    expect(await row.first()).toEqual({ status: 'pending' });
  });
});
