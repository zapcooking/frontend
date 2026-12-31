/**
 * Three devices with random changes, forgets, stops, restarts, overlapping saves
 * and out-of-date reads, run through the real code. It's the design's simulation
 * (Dec 21, 2026), which had its own copy of the rules.
 *
 * COOKING_SYNC_RUNS=20000 runs more than the usual few hundred of each group.
 */
import { describe, expect, it, vi } from 'vitest';

const limits = vi.hoisted(() => ({ bytes: 1e9, marker: 1e9 }));
vi.mock('./record', async (original: () => Promise<typeof import('./record')>) => {
  const real = await original();
  return {
    ...real,
    get COOKING_SYNC_MAX_BYTES() {
      return limits.bytes;
    },
    get MARKER_SECONDS() {
      return limits.marker;
    }
  };
});

import {
  answerHeld,
  forgetEverything,
  noteChanges,
  openRecord,
  prepareTurnOn,
  saveAccepted,
  stopEverywhere,
  turnOffHere,
  turnOn,
  type Clock,
  type LocalItems,
  type RecordRead,
  type SyncState
} from './device';
import {
  byteLength,
  canonical,
  serializeRecord,
  SYNCED_FIELDS,
  type CookingRecord
} from './record';

const RUNS = Number(process.env.COOKING_SYNC_RUNS ?? 300);
const FAVORITES = Array.from({ length: 7 }, (_, i) => `30023:${'ab'.repeat(32)}:recipe-${i}`);
const KEYS = [...SYNCED_FIELDS, ...FAVORITES];

function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
  const pick = <T>(from: readonly T[]): T => from[int(0, from.length - 1)];
  return { next, int, pick };
}

interface Device {
  skew: number;
  state: SyncState;
  local: LocalItems;
}
interface Version {
  createdAt: number;
  id: number;
  /** When it was saved, by the real time. */
  at: number;
  record: CookingRecord;
}

class World {
  t = 1_000_000;
  readonly r;
  readonly devices: Device[] = [];
  readonly versions: Version[] = [];
  saves = 0;
  made = new Map<number, number>();
  forgets: number[] = [];
  /** Every change: which, when it was dated, whether it was a removal, and the real time. */
  log: { key: string; at: number; removed: boolean; t: number }[] = [];
  /** Reads are never older than this many seconds. */
  bound: number | null = null;
  private n = 0;

  constructor(seed: number, skews: number[]) {
    this.r = random(seed);
    for (const skew of skews) {
      const local: LocalItems = { fields: {}, favorites: {}, autoMemory: 'on' };
      const read: RecordRead = { status: 'none' };
      const clock: Clock = { now: this.t + skew, known: true, right: true };
      // They join one after the other, with nothing on them.
      const latest = this.newest();
      const now: RecordRead = latest ? this.read(latest) : read;
      const ready = prepareTurnOn(null, now, local, clock, this.id);
      if (ready.status !== 'ready') throw new Error(ready.why);
      const opened = turnOn(ready, now, local, { leaveOut: [], use: {} }, clock, this.id);
      const device = { skew, state: opened.state, local };
      this.devices.push(device);
      this.open(device);
    }
  }

  id = (): string => (++this.n).toString(16).padStart(16, '0');
  read = (v: Version): RecordRead => ({
    status: 'ok',
    createdAt: v.createdAt,
    record: structuredClone(v.record)
  });
  newest(): Version | undefined {
    return this.versions.reduce<Version | undefined>(
      (a, b) =>
        !a || b.createdAt > a.createdAt || (b.createdAt === a.createdAt && b.id < a.id) ? b : a,
      undefined
    );
  }
  private outOfDate(): Version {
    const { bound, versions, t, r } = this;
    if (bound === null) return r.pick(versions);
    const old = versions.filter((v) => v.at <= t - bound);
    const first = old.length
      ? old.reduce((a, b) => (b.createdAt > a.createdAt ? b : a))
      : versions[0];
    return r.pick([first, ...versions.filter((v) => v.at > t - bound)]);
  }
  clock = (d: Device): Clock => ({ now: this.t + d.skew, known: true, right: true });

  /** Which change an item came from. */
  static origin(item: { source?: string; hash?: string } | undefined): number {
    return item?.hash ? parseInt(item.hash, 16) : Number(item?.source ?? 0);
  }

  edit(d: Device, key: string, removed: boolean): void {
    const n = ++this.n;
    this.made.set(n, this.t);
    if (key.startsWith('30023')) {
      if (removed) delete d.local.favorites[key];
      else {
        d.local.favorites[key] = { hash: n.toString(16).padStart(64, '0'), on: '2026-12-21' };
      }
    } else {
      const field = key as (typeof SYNCED_FIELDS)[number];
      if (removed) delete d.local.fields[field];
      else {
        const value = field === 'pantryFirst' ? true : 5 + (n % 20);
        d.local.fields[field] = { value, source: `${n}` };
      }
    }
    const before = d.state;
    d.state = noteChanges(d.state, d.local, this.t + d.skew);
    if (before === d.state) return;
    const item = d.state.fields[key as 'pantryFirst'] ?? d.state.favorites[key];
    this.log.push({ key, at: item.at, removed, t: this.t });
  }

  forget(d: Device): void {
    this.clear(d);
    d.state = forgetEverything(d.state, this.id());
    this.forgets.push(this.t);
  }
  stop(d: Device): void {
    d.state = stopEverywhere(d.state, this.id());
  }
  private clear(d: Device): void {
    d.local.fields = {};
    d.local.favorites = {};
  }
  private apply(d: Device, items: Pick<SyncState, 'fields' | 'favorites'>): void {
    this.clear(d);
    for (const field of SYNCED_FIELDS) {
      const item = items.fields[field];
      if (item && !item.removed) d.local.fields[field] = { value: item.value, source: item.source };
    }
    for (const [a, item] of Object.entries(items.favorites)) {
      if (!item.removed) d.local.favorites[a] = { hash: item.hash, on: item.on };
    }
  }

  open(d: Device, outOfDate = false): void {
    const latest = outOfDate && this.versions.length ? this.outOfDate() : this.newest();
    const read: RecordRead = latest ? this.read(latest) : { status: 'none' };
    d.state = noteChanges(d.state, d.local, this.t + d.skew);
    let opened = openRecord(d.state, read, this.clock(d), this.id);
    if (opened.ask.length) {
      // The cook answers: leave them all out.
      const before = opened.state;
      const state = answerHeld(before, opened.ask, this.t + d.skew);
      for (const key of opened.ask) {
        this.log.push({ key, at: state.favorites[key].at, removed: true, t: this.t });
      }
      if (opened.forgotten) this.clear(d);
      opened = openRecord(state, read, this.clock(d), this.id);
    }
    if (opened.forgotten) this.clear(d);
    if (opened.items) this.apply(d, opened.items);
    if (opened.state.mode === 'on' && opened.state.autoMemory) {
      d.local.autoMemory = opened.state.autoMemory.value;
    }
    d.state = opened.state;
    if (!opened.save) return;
    if (byteLength(serializeRecord(opened.save.record)) > limits.bytes && !opened.save.idsOnly) {
      throw new Error('Too big');
    }
    this.saves++;
    this.versions.push({
      createdAt: opened.save.createdAt,
      id: this.r.next(),
      at: this.t,
      record: structuredClone(opened.save.record)
    });
    d.state = saveAccepted(d.state, opened.save);
  }

  /**
   * A cook who turned sync off here keeps what's here through a forget elsewhere (rule 8),
   * and adds it again by turning sync on. So it counts as made now, under new numbers:
   * another device with the same old items must still lose them.
   */
  private madeAgain(d: Device): void {
    for (const item of [...Object.values(d.local.fields), ...Object.values(d.local.favorites)]) {
      const n = ++this.n;
      this.made.set(n, this.t);
      if ('hash' in item) item.hash = n.toString(16).padStart(64, '0');
      else item.source = `${n}`;
    }
  }

  restart(d: Device, outOfDate = false): void {
    if (d.state.mode === 'on') return;
    const wasOff = d.state.mode === 'off';
    this.open(d, outOfDate);
    if (wasOff) this.madeAgain(d);
    const latest = this.newest();
    const read: RecordRead = latest ? this.read(latest) : { status: 'none' };
    const ready = prepareTurnOn(d.state, read, d.local, this.clock(d), this.id);
    if (ready.status !== 'ready') return;
    const { differ } = ready.preview;
    const use = Object.fromEntries(differ.map((field) => [field, 'device' as const]));
    const opened = turnOn(ready, read, d.local, { leaveOut: [], use }, this.clock(d), this.id);
    if (ready.forgotten) this.clear(d);
    if (opened.items) this.apply(d, opened.items);
    d.state = opened.state;
    this.open(d);
  }

  settle(rounds = 8): void {
    for (let i = 0; i < rounds; i++) {
      const order = [...this.devices].sort(() => this.r.next() - 0.5);
      // Time stands still for the second half.
      for (const d of order) {
        if (i < rounds / 2) this.t++;
        this.open(d);
      }
    }
  }

  problems(): string[] {
    const found = new Set<string>();
    const saves = this.saves;
    for (const d of this.devices) this.open(d);
    if (this.saves !== saves) found.add('keeps saving');
    const { record } = this.newest()!;
    const lastForget = Math.max(-1, ...this.forgets);
    for (const { state, local } of this.devices) {
      if (state.mode === 'on') {
        const same =
          canonical([state.forgets, state.stops, state.autoMemory, state.fields]) ===
          canonical([record.forgets, record.stops, record.autoMemory, record.fields]);
        if (!same) found.add('devices disagree');
        for (const [a, item] of Object.entries(record.favorites)) {
          const mine = state.favorites[a];
          // One left out here, with the record's marker for it, is newer than that marker.
          const waiting = mine && !mine.removed && item.removed && mine.at > item.at;
          if (!waiting && canonical(mine ?? null) !== canonical(item))
            found.add('devices disagree');
        }
      }
      if (state.mode === 'off') continue;
      for (const item of [...Object.values(local.fields), ...Object.values(local.favorites)]) {
        if (this.made.get(World.origin(item))! < lastForget) found.add('kept after forget');
      }
    }
    for (const item of [...Object.values(record.fields), ...Object.values(record.favorites)]) {
      if (!item.removed && this.made.get(World.origin(item))! < lastForget) {
        found.add('kept after forget');
      }
    }
    return [...found];
  }
}

const HOUR_AHEAD = [0, 0, -500, 900, 86400];

function everything(seed: number, wild: boolean, small: boolean): string[] {
  const r = random(seed * 7 + 1);
  limits.bytes = small ? r.pick([1300, 1800, 2400, 3200]) : 1e9;
  limits.marker = small ? r.pick([60, 150, 400]) : 1e9;
  const skews = wild ? HOUR_AHEAD : [0, 0, -60, 60, 200];
  const w = new World(
    seed,
    [0, 1, 2].map(() => r.pick(skews))
  );
  for (let i = 0; i < 50; i++) {
    w.t += r.int(1, 50);
    const d = r.pick(w.devices);
    const [what, old] = [r.next(), r.next() < 0.3];
    const on = d.state.mode === 'on';
    if (what < 0.45 && on) w.edit(d, r.pick(KEYS), r.next() < 0.35);
    else if (what < 0.5 && on) {
      d.local.autoMemory = r.pick(['on', 'off'] as const);
      d.state = noteChanges(d.state, d.local, w.t + d.skew);
    } else if (what < 0.8) w.open(d, old);
    else if (what < 0.85 && on) {
      w.forget(d);
      if (r.next() < 0.5) w.open(d, old);
    } else if (what < 0.89 && on) {
      w.stop(d);
      if (r.next() < 0.5) w.open(d, old);
    } else if (what < 0.91 && on) d.state = turnOffHere(d.state);
    else if (what < 0.97) w.restart(d, old);
  }
  w.settle();
  return w.problems();
}

/** No forgets or stops: a removal that reached the record isn't undone by an older favorite. */
function markers(seed: number, outOfDate: boolean): string[] {
  const r = random(seed * 7 + 3);
  limits.bytes = r.pick([2400, 3200, 1e9]);
  limits.marker = r.pick([60, 150, 400]);
  const skews = outOfDate ? [0, 0, -20, 20] : HOUR_AHEAD;
  const w = new World(
    seed,
    [0, 1, 2].map(() => r.pick(skews))
  );
  if (outOfDate) w.bound = limits.marker / 2;
  for (let i = 0; i < 60; i++) {
    w.t += r.int(1, 50);
    const d = r.pick(w.devices);
    if (r.next() < 0.5) {
      if (d.state.mode === 'on') w.edit(d, r.pick(FAVORITES), r.next() < 0.45);
    } else w.open(d, outOfDate && r.next() < 0.3);
  }
  w.settle();
  const found = w.problems();
  for (const { state } of w.devices) {
    if (state.mode !== 'on') continue;
    for (const [key, item] of Object.entries(state.favorites)) {
      if (item.removed) continue;
      const made = w.made.get(World.origin(item as { hash: string }))!;
      const changes = w.log.filter((c) => c.key === key);
      const lastRemoval = Math.max(0, ...changes.filter((c) => c.removed).map((c) => c.t));
      // The cook added it again since.
      if (changes.some((c) => !c.removed && c.t > made && c.t >= lastRemoval)) continue;
      const top = changes.reduce((a, b) => (b.at > a.at || (b.at === a.at && b.removed) ? b : a));
      if (top.removed && top.at > item.at && top.t >= made)
        found.push('removed favorite came back');
    }
  }
  return found;
}

function failures(run: (seed: number) => string[]): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (let seed = 0; seed < RUNS; seed++) {
    for (const problem of run(seed)) (out[problem] ??= []).push(seed);
  }
  return out;
}

const LONG = 20_000 + RUNS * 60;
describe('three devices', () => {
  it('forgets, stops and restarts, with normal clocks', { timeout: LONG }, () => {
    expect(failures((seed) => everything(seed, false, false))).toEqual({});
  });
  it('the same, with clocks up to a day wrong', { timeout: LONG }, () => {
    expect(failures((seed) => everything(seed, true, false))).toEqual({});
  });
  it('the same, in a small record with short-lived markers', { timeout: LONG }, () => {
    expect(failures((seed) => everything(seed, true, true))).toEqual({});
  });
  it('removal markers, with clocks up to a day wrong', { timeout: LONG }, () => {
    expect(failures((seed) => markers(seed, false))).toEqual({});
  });
  // The design accepts a rare favorite that comes back here: 4 of its 40,000 runs.
  it('removal markers, with out-of-date reads', { timeout: LONG }, () => {
    const { ['removed favorite came back']: back = [], ...others } = failures((seed) =>
      markers(seed, true)
    );
    expect(others).toEqual({});
    expect(back.length).toBeLessThanOrEqual(Math.ceil(RUNS / 5000));
  });

  // Test 6b. One forgets, one stops without knowing, one was away.
  it('a forget, a stop and a device that was away, in every order', () => {
    limits.bytes = limits.marker = 1e9;
    const orders = [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0]
    ];
    for (const order of orders) {
      for (const overtaken of [false, true]) {
        for (const skew of HOUR_AHEAD) {
          const w = new World(1, [0, skew, 0]);
          const [a, b, c] = w.devices;
          w.edit(a, 'householdServings', false);
          w.edit(b, FAVORITES[1], false);
          w.settle(3);
          w.t += 10;
          w.edit(c, FAVORITES[2], false);
          w.t += 10;
          w.forget(a);
          w.open(a);
          w.t += 100;
          w.stop(b);
          if (overtaken) {
            // B's save was made from the version before the forget.
            const kept = w.versions.pop()!;
            w.open(b);
            w.versions.push(kept);
          }
          for (let i = 0; i < 3; i++) {
            for (const n of order) {
              w.t++;
              w.open(w.devices[n]);
            }
          }
          expect(w.problems()).toEqual([]);
          for (const d of w.devices) {
            expect([d.state.mode, d.local.fields, d.local.favorites]).toEqual(['stopped', {}, {}]);
          }
        }
      }
    }
  });
});
