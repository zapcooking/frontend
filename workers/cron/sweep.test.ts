/**
 * Unit tests for the scheduled-posts sweep (workers/cron/sweep.ts)
 * and the cron trigger routing (workers/cron/index.js).
 *
 * The D1 fake implements exactly the five statements the sweep
 * issues and throws on anything else. Its mutations are synchronous
 * inside run()/all(), which mirrors D1's per-statement atomicity —
 * that's what makes the concurrency test honest: two racing sweeps
 * interleave at await boundaries but each claim is atomic.
 *
 * Crypto runs for real (rows are encrypted with the shared helper);
 * relays never do — the publisher is injected and keeps a call log.
 */
import { openList, saveList } from '../../src/lib/blogImport/list.server';
import { describe, it, expect, beforeAll, vi } from 'vitest';
import {
  sweepDueEvents,
  relaysFor,
  PANTRY_RELAY,
  SCHEDULER_FLOOR_RELAYS,
  MAX_ATTEMPTS,
  SWEEP_BATCH_LIMIT,
  TICK_BUDGET_SECONDS,
  PUBLISH_GRACE_AFTER_FIRST_OK_MS,
  PUBLISH_HARD_CAP_MS,
  SWEEP_PUBLISH_OPTIONS
} from './sweep';
import {
  cleanBlogLists,
  cleanRateCounts,
  dispatchScheduled,
  runSweepTick,
  MINUTELY_CRON,
  DAILY_CRON
} from './index';
import { countRequest } from '../../src/lib/rateCounter.server';
import { createRateDatabase } from '../../src/test/rateDatabase';
import { publishEventRaw, PER_RELAY_TIMEOUT_MS, type WebSocketLike } from './publisher';
import { importScheduleKey, encryptScheduledEvent } from '../../src/lib/scheduleCrypto.server';
import { standardRelays } from '../../src/lib/consts';
import {
  MAX_SCHEDULE_RELAYS,
  WORKERS_SIMULTANEOUS_CONNECTIONS
} from '../../src/lib/scheduleRelays';

const ENC_KEY = 'd'.repeat(64);
const NOW = 1_800_000_000;
const fixedClock = () => NOW;

let key: CryptoKey;
beforeAll(async () => {
  key = await importScheduleKey(ENC_KEY);
});

// ── fake D1 ─────────────────────────────────────────────────────────

interface Row {
  id: string;
  pubkey: string;
  kind: number;
  publish_at: number;
  relay_mode: string;
  relays: string | null;
  ciphertext: string;
  iv: string;
  status: string;
  attempts: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
  sent_at: number | null;
}

function fakeD1(rows: Row[]) {
  return {
    rows,
    prepare(sql: string) {
      return {
        bind(...args: any[]) {
          return {
            async first() {
              if (sql.startsWith('SELECT status')) {
                const r = rows.find((r) => r.id === args[0]);
                return r ? { status: r.status } : null;
              }
              throw new Error(`fakeD1: unexpected first(): ${sql}`);
            },
            async all() {
              if (sql.includes('publish_at <= ?1')) {
                const results = rows
                  .filter((r) => r.status === 'pending' && r.publish_at <= args[0])
                  .sort((a, b) => a.publish_at - b.publish_at)
                  .slice(0, SWEEP_BATCH_LIMIT)
                  .map(({ id, publish_at, relay_mode, relays, ciphertext, iv }) => ({
                    id,
                    publish_at,
                    relay_mode,
                    // Only what the SELECT names comes back, as in D1.
                    relays: /\brelays\b/.test(sql) ? relays : undefined,
                    ciphertext,
                    iv
                  }));
                return { results };
              }
              throw new Error(`fakeD1: unexpected all(): ${sql}`);
            },
            async run() {
              if (sql.includes("SET status = 'pending'") && sql.includes("'publishing'")) {
                let changes = 0;
                for (const r of rows) {
                  if (r.status === 'publishing' && r.updated_at < args[1]) {
                    r.status = 'pending';
                    r.updated_at = args[0];
                    changes++;
                  }
                }
                return { meta: { changes } };
              }
              if (sql.includes("SET status = 'publishing'")) {
                const r = rows.find((r) => r.id === args[0] && r.status === 'pending');
                if (!r) return { meta: { changes: 0 } };
                r.status = 'publishing';
                r.updated_at = args[1];
                return { meta: { changes: 1 } };
              }
              if (sql.includes("SET status = 'sent'")) {
                const r = rows.find((r) => r.id === args[0]);
                if (!r) return { meta: { changes: 0 } };
                r.status = 'sent';
                r.sent_at = args[1];
                r.updated_at = args[1];
                return { meta: { changes: 1 } };
              }
              if (sql.includes('attempts = attempts + 1')) {
                const r = rows.find((r) => r.id === args[0]);
                if (!r) return { meta: { changes: 0 } };
                r.attempts += 1;
                r.last_error = args[1];
                r.updated_at = args[2];
                r.status =
                  r.attempts >= MAX_ATTEMPTS || args[2] > r.publish_at + 86400
                    ? 'failed'
                    : 'pending';
                return { meta: { changes: 1 } };
              }
              throw new Error(`fakeD1: unexpected run(): ${sql}`);
            }
          };
        }
      };
    }
  };
}

type FakeDb = ReturnType<typeof fakeD1>;

let seq = 0;
/** Seed a row whose ciphertext really decrypts to a distinct event. */
async function seedRow(rows: Row[], overrides: Partial<Row> = {}): Promise<Row & { eventId: string }> {
  const eventId = `event-${++seq}`;
  const { ciphertext, iv } = await encryptScheduledEvent(
    key,
    JSON.stringify({ id: eventId, kind: 1, content: `content ${seq}` })
  );
  const row: Row = {
    id: seq.toString(16).padStart(64, '0'),
    pubkey: 'p'.repeat(64),
    kind: 1,
    publish_at: NOW - 60,
    relay_mode: 'all',
    relays: null,
    ciphertext,
    iv,
    status: 'pending',
    attempts: 0,
    last_error: null,
    created_at: NOW - 3600,
    updated_at: NOW - 3600,
    sent_at: null,
    ...overrides
  };
  rows.push(row);
  return Object.assign(row, { eventId });
}

/** Injected publisher with a call log; okCount relays "accept". */
function makePublisher(okCount = 1, delayMs = 0) {
  const calls: { eventId: string; relays: string[] }[] = [];
  const publish = async (event: any, relays: string[]) => {
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    calls.push({ eventId: event.id, relays });
    return okCount;
  };
  return { calls, publish };
}

function sweep(db: FakeDb, publish: any, clock: () => number = fixedClock) {
  return sweepDueEvents({ db, encKeyHex: ENC_KEY, publish, clock });
}

// ── relay sets ──────────────────────────────────────────────────────

describe('relaysFor', () => {
  const USER = ['wss://a.example.com', 'wss://b.example.com'];

  it("'pantry' broadcasts to the pantry relay only, ignoring the row's relays", () => {
    expect(relaysFor('pantry')).toEqual([PANTRY_RELAY]);
    expect(relaysFor('pantry', JSON.stringify(USER))).toEqual([PANTRY_RELAY]);
  });

  it("'all' with no row relays is the floor only", () => {
    expect(SCHEDULER_FLOOR_RELAYS).toEqual(['wss://nos.lol', 'wss://relay.primal.net']);
    expect(relaysFor('all')).toEqual(SCHEDULER_FLOOR_RELAYS);
    expect(relaysFor('all', null)).toEqual(SCHEDULER_FLOOR_RELAYS);
    expect(relaysFor('all', '[]')).toEqual(SCHEDULER_FLOOR_RELAYS);
  });

  it("'all' is the floor first, then the row's relays", () => {
    expect(relaysFor('all', JSON.stringify(USER))).toEqual([...SCHEDULER_FLOOR_RELAYS, ...USER]);
  });

  it('a row relay that is already a floor relay is not connected to twice', () => {
    const targets = relaysFor('all', JSON.stringify(['wss://nos.lol/', 'wss://a.example.com', 'wss://Relay.Primal.net']));
    expect(targets).toEqual([...SCHEDULER_FLOOR_RELAYS, 'wss://a.example.com']);
  });

  it('never returns a fresh copy of the floor that callers could mutate into the constant', () => {
    relaysFor('all').push('wss://mutated.example.com');
    expect(SCHEDULER_FLOOR_RELAYS).toHaveLength(2);
  });

  it('the floor is its own list, not the app default relays (which include two that never take a note)', () => {
    expect(relaysFor('all')).not.toEqual(standardRelays);
    expect(SCHEDULER_FLOOR_RELAYS).not.toContain('wss://purplepag.es');
    expect(SCHEDULER_FLOOR_RELAYS).not.toContain('wss://nostr.wine');
  });

  it('a damaged or hostile relays column cannot widen the target set', () => {
    expect(relaysFor('all', '{not json')).toEqual(SCHEDULER_FLOOR_RELAYS);
    expect(relaysFor('all', '"wss://a.example.com"')).toEqual(SCHEDULER_FLOOR_RELAYS);
    expect(
      relaysFor('all', JSON.stringify(['wss://localhost', 'ws://a.example.com', 'wss://10.0.0.1', 7, 'wss://ok.example.com']))
    ).toEqual([...SCHEDULER_FLOOR_RELAYS, 'wss://ok.example.com']);
    // More than the cap in the column: only the first MAX_SCHEDULE_RELAYS are used.
    const many = Array.from({ length: 9 }, (_, i) => `wss://r${i}.example.com`);
    expect(relaysFor('all', JSON.stringify(many))).toEqual([
      ...SCHEDULER_FLOOR_RELAYS,
      ...many.slice(0, MAX_SCHEDULE_RELAYS)
    ]);
  });

  it('floor + client cap fits the Workers simultaneous-connection limit', () => {
    expect(WORKERS_SIMULTANEOUS_CONNECTIONS).toBe(6);
    expect(SCHEDULER_FLOOR_RELAYS.length + MAX_SCHEDULE_RELAYS).toBeLessThanOrEqual(
      WORKERS_SIMULTANEOUS_CONNECTIONS
    );
    const full = Array.from({ length: MAX_SCHEDULE_RELAYS }, (_, i) => `wss://r${i}.example.com`);
    expect(relaysFor('all', JSON.stringify(full)).length).toBeLessThanOrEqual(
      WORKERS_SIMULTANEOUS_CONNECTIONS
    );
  });
});

describe('row relays reach the publisher', () => {
  it("an 'all' row is published to floor + its relays; a pantry row to pantry alone", async () => {
    const rows: Row[] = [];
    const withRelays = await seedRow(rows, {
      publish_at: NOW - 180,
      relays: JSON.stringify(['wss://a.example.com'])
    });
    const plainRow = await seedRow(rows, { publish_at: NOW - 120 });
    const pantryRow = await seedRow(rows, {
      publish_at: NOW - 60,
      relay_mode: 'pantry',
      relays: JSON.stringify(['wss://a.example.com'])
    });
    const pub = makePublisher(1);
    await sweep(fakeD1(rows), pub.publish);

    expect(pub.calls).toEqual([
      { eventId: withRelays.eventId, relays: [...SCHEDULER_FLOOR_RELAYS, 'wss://a.example.com'] },
      { eventId: plainRow.eventId, relays: SCHEDULER_FLOOR_RELAYS },
      { eventId: pantryRow.eventId, relays: [PANTRY_RELAY] }
    ]);
  });
});

// ── early settle: the sweep through the real publisher ──────────────

/** Fake relay socket: opens, then answers the EVENT as scripted (or never). */
class RelaySocket implements WebSocketLike {
  closed = false;
  private listeners = new Map<string, ((ev: any) => void)[]>();
  constructor(private behaviour: 'accept' | 'reject' | 'silent' | 'never-opens') {
    if (behaviour !== 'never-opens') setTimeout(() => this.emit('open', {}), 0);
  }
  addEventListener(type: string, fn: (ev: any) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  private emit(type: string, ev: any) {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }
  send(data: string) {
    const id = JSON.parse(data)[1].id;
    if (this.behaviour === 'accept') {
      setTimeout(() => this.emit('message', { data: JSON.stringify(['OK', id, true, '']) }), 1);
    } else if (this.behaviour === 'reject') {
      setTimeout(
        () => this.emit('message', { data: JSON.stringify(['OK', id, false, 'blocked: spam filter']) }),
        1
      );
    }
  }
  close() {
    this.closed = true;
  }
}

describe('sweep with the real publisher and early settle', () => {
  const DEAD = 'wss://dead.example.com';
  // The production numbers scaled 1:50 so the test takes milliseconds;
  // the real values are pinned in the next describe block.
  const scaled = {
    graceAfterFirstOkMs: PUBLISH_GRACE_AFTER_FIRST_OK_MS / 50,
    hardCapMs: PUBLISH_HARD_CAP_MS / 50
  };

  function realPublisher(behaviours: Record<string, ConstructorParameters<typeof RelaySocket>[0]>) {
    const sockets: Record<string, RelaySocket> = {};
    const publish = (event: any, relays: string[]) =>
      publishEventRaw(event, relays, {
        ...scaled,
        timeoutMs: PER_RELAY_TIMEOUT_MS, // the real 10 s: only early settle can beat it
        wsFactory: (url) => (sockets[url] = new RelaySocket(behaviours[url] ?? 'silent'))
      });
    return { sockets, publish };
  }

  it('one dead user relay + one accepting floor relay: the row is sent, quickly, with every socket closed', async () => {
    const rows: Row[] = [];
    const row = await seedRow(rows, { relays: JSON.stringify([DEAD]) });
    const { sockets, publish } = realPublisher({
      'wss://nos.lol': 'accept',
      'wss://relay.primal.net': 'never-opens',
      [DEAD]: 'silent'
    });

    const started = Date.now();
    const summary = await sweep(fakeD1(rows), publish);
    const elapsed = Date.now() - started;

    expect(summary.sent).toBe(1);
    expect(row.status).toBe('sent');
    expect(row.sent_at).toBe(NOW);
    expect(row.last_error).toBeNull();
    expect(row.attempts).toBe(0);
    // Settled by the grace period, far inside the 10 s per-relay timeout.
    expect(elapsed).toBeLessThan(1500);
    expect(Object.keys(sockets).sort()).toEqual([DEAD, 'wss://nos.lol', 'wss://relay.primal.net'].sort());
    expect(Object.values(sockets).every((s) => s.closed)).toBe(true);
  });

  it('nothing answers: the row goes back to pending with a last_error that says so', async () => {
    const rows: Row[] = [];
    const row = await seedRow(rows, { relays: JSON.stringify([DEAD]) });
    const { sockets, publish } = realPublisher({
      'wss://nos.lol': 'silent',
      'wss://relay.primal.net': 'never-opens',
      [DEAD]: 'silent'
    });

    const started = Date.now();
    const summary = await sweep(fakeD1(rows), publish);

    expect(Date.now() - started).toBeLessThan(1500); // the hard cap, not 10 s
    expect(summary.retried).toBe(1);
    expect(row.status).toBe('pending');
    expect(row.attempts).toBe(1);
    expect(row.last_error).toBe('no relay answered before the publish was abandoned (3 pending)');
    expect(Object.values(sockets).every((s) => s.closed)).toBe(true);
  });

  it('a relay that refused is what last_error reports, even with silent relays listed before it', async () => {
    const rows: Row[] = [];
    const REFUSES = 'wss://refuses.example.com';
    const row = await seedRow(rows, { relays: JSON.stringify([REFUSES]) });
    const { publish } = realPublisher({
      'wss://nos.lol': 'silent',
      'wss://relay.primal.net': 'silent',
      [REFUSES]: 'reject'
    });

    await sweep(fakeD1(rows), publish);

    expect(row.status).toBe('pending');
    expect(row.last_error).toBe('blocked: spam filter');
  });
});

describe('sweep publish options', () => {
  it('are 2 s grace and a 6 s cap, under the per-relay timeout and the tick budget', () => {
    expect(SWEEP_PUBLISH_OPTIONS).toEqual({ graceAfterFirstOkMs: 2000, hardCapMs: 6000 });
    expect(PUBLISH_GRACE_AFTER_FIRST_OK_MS).toBeLessThan(PUBLISH_HARD_CAP_MS);
    expect(PUBLISH_HARD_CAP_MS).toBeLessThan(PER_RELAY_TIMEOUT_MS);
    expect(PUBLISH_HARD_CAP_MS).toBeLessThan(TICK_BUDGET_SECONDS * 1000);
  });

  it('the worker entry hands exactly those options to the publisher for every row', async () => {
    const rows: Row[] = [];
    const row = await seedRow(rows, { relays: JSON.stringify(['wss://a.example.com']) });
    const calls: { id: string; relays: string[]; opts: unknown }[] = [];
    const publishImpl = async (event: any, relays: string[], opts: unknown) => {
      calls.push({ id: event.id, relays, opts });
      return 1;
    };
    const realNow = Date.now;
    Date.now = () => NOW * 1000; // runSweepTick uses the wall clock
    try {
      await runSweepTick({ SCHEDULER_DB: fakeD1(rows), SCHEDULE_ENC_KEY: ENC_KEY }, publishImpl);
    } finally {
      Date.now = realNow;
    }
    expect(calls).toEqual([
      {
        id: row.eventId,
        relays: [...SCHEDULER_FLOOR_RELAYS, 'wss://a.example.com'],
        opts: SWEEP_PUBLISH_OPTIONS
      }
    ]);
    expect(row.status).toBe('sent');
  });
});

// ── Gate A: concurrency ─────────────────────────────────────────────

describe('concurrent sweeps', () => {
  it('two sweeps racing over the same due rows broadcast every row exactly once', async () => {
    const rows: Row[] = [];
    const seeded = [];
    for (let i = 0; i < 5; i++) seeded.push(await seedRow(rows));
    const db = fakeD1(rows);

    // Slow publisher forces interleaving: while sweep 1 awaits a
    // publish, sweep 2 runs its select + claims.
    const p1 = makePublisher(1, 5);
    const p2 = makePublisher(1, 5);
    const [s1, s2] = await Promise.all([sweep(db, p1.publish), sweep(db, p2.publish)]);

    const allCalls = [...p1.calls, ...p2.calls];
    const broadcastIds = allCalls.map((c) => c.eventId).sort();
    expect(broadcastIds).toEqual(seeded.map((r) => r.eventId).sort()); // once each, none missing
    expect(new Set(broadcastIds).size).toBe(5);
    expect(rows.every((r) => r.status === 'sent')).toBe(true);
    expect(s1.sent + s2.sent).toBe(5);
    expect(s1.skipped + s2.skipped).toBeGreaterThan(0); // the loser actually raced
  });
});

// ── Gate B: recovery ────────────────────────────────────────────────

describe('stuck-claim recovery', () => {
  it('re-claims and broadcasts a row stuck in publishing for 6 minutes; leaves a 2-minute-old claim alone', async () => {
    const rows: Row[] = [];
    const stale = await seedRow(rows, { status: 'publishing', updated_at: NOW - 360 });
    const fresh = await seedRow(rows, { status: 'publishing', updated_at: NOW - 120 });
    const db = fakeD1(rows);

    const pub = makePublisher(1);
    const summary = await sweep(db, pub.publish);

    expect(summary.recovered).toBe(1);
    expect(pub.calls.map((c) => c.eventId)).toEqual([stale.eventId]);
    expect(stale.status).toBe('sent');
    // The fresh claim belongs to a sweep that may still be alive.
    expect(fresh.status).toBe('publishing');
  });
});

// ── Gate C: cancel-vs-sweep race ────────────────────────────────────

describe('cancel-vs-sweep race', () => {
  it('a row cancelled between SELECT and claim is skipped and stays cancelled', async () => {
    const rows: Row[] = [];
    const row = await seedRow(rows);
    const db = fakeD1(rows);

    // Interpose on the due-select: the owner cancels right after the
    // sweep has read the row but before it claims.
    const origPrepare = db.prepare.bind(db);
    db.prepare = (sql: string) => {
      const stmt = origPrepare(sql);
      if (!sql.includes('publish_at <= ?1')) return stmt;
      return {
        bind(...args: any[]) {
          const bound = stmt.bind(...args);
          return {
            ...bound,
            async all() {
              const res = await bound.all();
              row.status = 'cancelled';
              return res;
            }
          };
        }
      };
    };

    const pub = makePublisher(1);
    const summary = await sweep(db, pub.publish);

    expect(summary.skipped).toBe(1);
    expect(pub.calls).toEqual([]); // nothing broadcast
    expect(row.status).toBe('cancelled');
  });
});

// ── Gate D: terminal transitions ────────────────────────────────────

describe('terminal failure transitions', () => {
  it("the 10th failed attempt parks the row in 'failed'", async () => {
    const rows: Row[] = [];
    const row = await seedRow(rows, { attempts: MAX_ATTEMPTS - 1 });
    const db = fakeD1(rows);

    const pub = makePublisher(0); // zero relays accept
    const summary = await sweep(db, pub.publish);

    expect(row.status).toBe('failed');
    expect(row.attempts).toBe(MAX_ATTEMPTS);
    expect(row.last_error).toBe('no_relay_accepted');
    expect(summary.failed).toBe(1);
  });

  it("a row past publish_at + 24h fails terminally even on attempt 1", async () => {
    const rows: Row[] = [];
    const row = await seedRow(rows, { publish_at: NOW - 86400 - 300, attempts: 0 });
    const db = fakeD1(rows);

    const pub = makePublisher(0);
    await sweep(db, pub.publish);

    expect(row.status).toBe('failed');
    expect(row.attempts).toBe(1);
  });

  it("a mid-window failure goes back to 'pending' for the next tick", async () => {
    const rows: Row[] = [];
    const row = await seedRow(rows, { attempts: 3 });
    const db = fakeD1(rows);

    const pub = makePublisher(0);
    const summary = await sweep(db, pub.publish);

    expect(row.status).toBe('pending');
    expect(row.attempts).toBe(4);
    expect(summary.retried).toBe(1);
  });

  it("an undecryptable row records last_error='decrypt_failed' as a normal attempt (no hot loop)", async () => {
    const rows: Row[] = [];
    const row = await seedRow(rows);
    // Valid base64, wrong bytes — GCM auth fails on decrypt.
    row.ciphertext = btoa('not the real ciphertext');
    const db = fakeD1(rows);

    const pub = makePublisher(1);
    const summary = await sweep(db, pub.publish);

    expect(pub.calls).toEqual([]);
    expect(row.status).toBe('pending');
    expect(row.attempts).toBe(1);
    expect(row.last_error).toBe('decrypt_failed');
    expect(summary.retried).toBe(1);
  });
});

// ── Gate E: partial relay success ───────────────────────────────────

describe('partial relay success', () => {
  it("1 OK out of 3 relays counts as 'sent'", async () => {
    const rows: Row[] = [];
    const row = await seedRow(rows);
    const db = fakeD1(rows);

    const pub = makePublisher(1); // 1 accept (the other 2 "failed")
    const summary = await sweep(db, pub.publish);

    expect(row.status).toBe('sent');
    expect(row.sent_at).toBe(NOW);
    expect(summary.sent).toBe(1);
  });
});

// ── tick budget ─────────────────────────────────────────────────────

describe('tick wall-clock budget', () => {
  it('stops claiming once the budget is exhausted; unprocessed rows stay pending', async () => {
    const rows: Row[] = [];
    const first = await seedRow(rows, { publish_at: NOW - 120 });
    const second = await seedRow(rows, { publish_at: NOW - 60 });
    const db = fakeD1(rows);

    // Clock advances 30 s on every publish — after the first row the
    // 25 s budget is blown.
    let t = NOW;
    const clock = () => t;
    const calls: string[] = [];
    const publish = async (event: any) => {
      calls.push(event.id);
      t += 30;
      return 1;
    };

    const summary = await sweep(db, publish, clock);

    expect(calls).toEqual([first.eventId]);
    expect(first.status).toBe('sent');
    expect(second.status).toBe('pending'); // untouched — next tick's work
    expect(summary.sent).toBe(1);
  });
});

// ── Gate F: trigger routing ─────────────────────────────────────────

describe('cron trigger routing', () => {
  function spies() {
    const calls: string[] = [];
    return {
      calls,
      impl: {
        sweep: async () => {
          calls.push('sweep');
        },
        liveSweep: async () => {
          calls.push('liveSweep');
        },
        rateCounts: async () => {
          calls.push('rateCounts');
        },
        blogLists: async () => {
          calls.push('blogLists');
        },
        membership: async () => {
          calls.push('membership');
        },
        deletionDigest: async () => {
          calls.push('deletionDigest');
        },
        reportDigest: async () => {
          calls.push('reportDigest');
        }
      }
    };
  }

  it('the minutely trigger runs both sweeps and the cleanups, never the daily jobs', async () => {
    const { calls, impl } = spies();
    await dispatchScheduled({ cron: MINUTELY_CRON }, {}, impl);
    expect(calls).toEqual(['sweep', 'liveSweep', 'rateCounts', 'blogLists']);
  });

  it('a failing scheduled-posts sweep does not stop the live sweep, and the reverse', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const a = spies();
    a.impl.sweep = async () => {
      throw new Error('boom');
    };
    await expect(dispatchScheduled({ cron: MINUTELY_CRON }, {}, a.impl)).resolves.toBeUndefined();
    expect(a.calls).toEqual(['liveSweep', 'rateCounts', 'blogLists']);

    const b = spies();
    b.impl.liveSweep = async () => {
      throw new Error('boom');
    };
    await expect(dispatchScheduled({ cron: MINUTELY_CRON }, {}, b.impl)).resolves.toBeUndefined();
    expect(b.calls).toEqual(['sweep', 'rateCounts', 'blogLists']);
    expect(quiet).toHaveBeenCalledTimes(2);
    quiet.mockRestore();
  });

  it('the daily trigger runs the membership check and both digests, never a sweep', async () => {
    const { calls, impl } = spies();
    await dispatchScheduled({ cron: DAILY_CRON }, {}, impl);
    expect(calls).toEqual(['membership', 'deletionDigest', 'reportDigest']);
  });

  it('a failing membership check does not stop the digests', async () => {
    const { calls, impl } = spies();
    impl.membership = async () => {
      throw new Error('boom');
    };
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    await dispatchScheduled({ cron: DAILY_CRON }, {}, impl);
    expect(calls).toEqual(['deletionDigest', 'reportDigest']);
    expect(quiet).toHaveBeenCalledWith('[Reminders] failed:', 'boom');
    quiet.mockRestore();
  });

  it('a failing report digest is logged', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { impl } = spies();
    impl.reportDigest = async () => {
      throw new Error('boom');
    };
    await dispatchScheduled({ cron: DAILY_CRON }, {}, impl);
    expect(quiet).toHaveBeenCalledWith('[ReportDigest] failed:', 'boom');
    quiet.mockRestore();
  });

  it('an unknown cron falls through to the daily jobs (pre-split behavior)', async () => {
    const { calls, impl } = spies();
    await dispatchScheduled({ cron: '30 12 * * *' }, {}, impl);
    expect(calls).toEqual(['membership', 'deletionDigest', 'reportDigest']);
  });
});

describe('old request counts', () => {
  it("are deleted on the hour after their day, with their salt, and today's stay", async () => {
    const db = createRateDatabase();
    const env = { SCHEDULER_DB: db };
    const at = (time: string) => {
      vi.setSystemTime(Date.parse(time));
      return { cron: MINUTELY_CRON, scheduledTime: Date.now() };
    };
    const rows = () => [db.rows('rate_counts').length, db.rows('rate_salts').length];
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const last = at('2026-12-19T23:00:00Z');
      await countRequest(db, { ip: '203.0.113.7', scope: 'x', perHour: 8, perDay: 30 });
      await cleanRateCounts(last, env);
      expect(rows()).toEqual([2, 1]);
      await cleanRateCounts(at('2026-12-20T00:00:00Z'), env);
      expect(rows()).toEqual([0, 0]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the database alone between hours, and fails loudly without one', async () => {
    const at = (time: string) => ({ cron: MINUTELY_CRON, scheduledTime: Date.parse(time) });
    await cleanRateCounts(at('2026-12-20T00:01:00Z'), {});
    await expect(cleanRateCounts(at('2026-12-20T01:00:00Z'), {})).rejects.toThrow('SCHEDULER_DB');
  });
});

describe('blog recipe lists', () => {
  const recipe = {
    url: 'https://made-up.blog/soup/',
    title: 'Soup',
    image: '',
    publishedAt: null,
    reasons: []
  };

  it('go 30 days after they were last shown, with their recipes, and others stay', async () => {
    const db = createRateDatabase();
    const env = { SCHEDULER_DB: db };
    const at = (time: string) => {
      vi.setSystemTime(Date.parse(time));
      return { cron: MINUTELY_CRON, scheduledTime: Date.now() };
    };
    const left = () =>
      (['blog_lists', 'blog_list_recipes'] as const).map((t) =>
        db
          .rows(t)
          .map((r) => r.pubkey)
          .sort()
      );
    // The other jobs aren't what this is about.
    const run = (event: ReturnType<typeof at>) =>
      dispatchScheduled(event, env, {
        sweep: async () => {},
        liveSweep: async () => {},
        rateCounts: async () => {},
        blogLists: cleanBlogLists
      });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      at('2027-01-01T10:00:00Z');
      for (const cook of ['opened', 'unopened'])
        await saveList(db, cook, 'made-up.blog', [recipe, recipe]);
      at('2027-01-11T10:00:00Z');
      await openList(db, 'opened', 'www.made-up.blog');
      await run(at('2027-01-31T09:00:00Z'));
      expect(left()).toEqual([
        ['opened', 'unopened'],
        ['opened', 'opened', 'unopened', 'unopened']
      ]);
      await run(at('2027-01-31T10:01:00Z'));
      expect(left()[0]).toEqual(['opened', 'unopened']);
      await run(at('2027-01-31T11:00:00Z'));
      expect(left()).toEqual([['opened'], ['opened', 'opened']]);
      await run(at('2027-02-10T10:00:00Z'));
      expect(left()).toEqual([[], []]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails loudly without a database', async () => {
    const event = { cron: MINUTELY_CRON, scheduledTime: Date.parse('2027-01-01T01:00:00Z') };
    await expect(cleanBlogLists(event, {})).rejects.toThrow('SCHEDULER_DB');
  });
});
