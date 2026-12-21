import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Event } from 'nostr-tools';
import { InboxRelay, NO_LOGIN, type SignLogin } from './inboxClient';

const event = (id: string, created_at = 1) =>
  ({ id, kind: 1059, created_at, tags: [], content: '', pubkey: 'x', sig: 's' }) as Event;

/** A socket whose other end is played by the test. */
class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: any[][] = [];
  onopen: any = null;
  onmessage: any = null;
  onclose: any = null;
  onerror: any = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(text: string) {
    this.sent.push(JSON.parse(text));
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  say(...message: unknown[]) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  drop() {
    this.readyState = 3;
    this.onclose?.({});
  }
  of(type: string) {
    return this.sent.filter((m) => m[0] === type);
  }
}
const latest = () => FakeSocket.all[FakeSocket.all.length - 1];
const signs: SignLogin = async () => event('login');
const relay = (sign: SignLogin = signs) =>
  new InboxRelay('wss://inbox.example', sign, (u) => new FakeSocket(u) as any);
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
});
afterEach(() => vi.useRealTimers());

describe('reading', () => {
  it('returns what the relay sends, and says it is complete', async () => {
    const answer = relay().query({ kinds: [1059] });
    latest().open();
    latest().say('EVENT', 'q1', event('a'));
    latest().say('EOSE', 'q1');
    expect(await answer).toMatchObject({ complete: true, events: [{ id: 'a' }] });
    expect(latest().of('CLOSE')).toHaveLength(1);
  });

  it('is not complete when the relay goes quiet, but a slow steady answer is', async () => {
    const quiet = relay().query({}, 1000);
    latest().open();
    latest().say('EVENT', 'q1', event('a'));
    await vi.advanceTimersByTimeAsync(1001);
    expect(await quiet).toMatchObject({ complete: false, events: [{ id: 'a' }] });

    const slow = relay().query({}, 1000);
    latest().open();
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(900);
      latest().say('EVENT', 'q1', event(`${i}`));
    }
    latest().say('EOSE', 'q1');
    expect((await slow).events).toHaveLength(5);
  });

  it('is not complete when the connection drops or never opens', async () => {
    const dropped = relay().query({});
    latest().open();
    latest().drop();
    expect(await dropped).toMatchObject({ complete: false, reason: 'disconnected' });
    const never = relay().query({}, 60_000);
    await vi.advanceTimersByTimeAsync(8001);
    expect((await never).complete).toBe(false);
  });

  it('survives an address a browser refuses', async () => {
    const bad = new InboxRelay('ws://x', signs, () => {
      throw new Error('mixed content');
    });
    expect((await bad.query({})).complete).toBe(false);
  });
});

describe('logging in', () => {
  it('sends a refused request again once logged in, whichever comes first', async () => {
    for (const challengeFirst of [true, false]) {
      const answer = relay().query({});
      const s = latest();
      s.open();
      if (challengeFirst) s.say('AUTH', 'c');
      s.say('CLOSED', 'q1', 'auth-required: log in');
      if (!challengeFirst) s.say('AUTH', 'c');
      await settle();
      expect(s.of('AUTH')).toHaveLength(1);
      expect(s.of('REQ')).toHaveLength(1);
      s.say('OK', 'login', true, '');
      expect(s.of('REQ')).toHaveLength(2);
      s.say('EOSE', 'q1');
      expect((await answer).complete).toBe(true);
    }
  });

  it("doesn't repeat a request the relay is holding until the login", async () => {
    const answer = relay().query({});
    const s = latest();
    s.open();
    s.say('AUTH', 'c');
    await settle();
    s.say('OK', 'login', true, '');
    s.say('EOSE', 'q1');
    await answer;
    expect(s.of('REQ')).toHaveLength(1);
  });

  it('sends a refused message again once logged in', async () => {
    const sent = relay().publish(event('m'));
    const s = latest();
    s.open();
    s.say('OK', 'm', false, 'auth-required: log in');
    s.say('AUTH', 'c');
    await settle();
    s.say('OK', 'login', true, '');
    s.say('OK', 'm', true, '');
    expect(await sent).toEqual({ ok: true });
  });

  it('gives the member time to approve the login', async () => {
    let approve!: (e: Event) => void;
    const answer = relay(() => new Promise((r) => (approve = r))).query({}, 1000);
    const s = latest();
    s.open();
    s.say('AUTH', 'c');
    s.say('CLOSED', 'q1', 'auth-required: log in');
    await vi.advanceTimersByTimeAsync(30_000);
    approve(event('login'));
    await settle();
    s.say('OK', 'login', true, '');
    s.say('EOSE', 'q1');
    expect((await answer).complete).toBe(true);
  });

  it('says so when the login is declined, and asks only once', async () => {
    const sign = vi.fn(async () => null);
    const r = relay(sign);
    const first = r.query({});
    const s = latest();
    s.open();
    s.say('AUTH', 'c');
    s.say('CLOSED', 'q1', 'auth-required: log in');
    expect(await first).toMatchObject({ complete: false, reason: NO_LOGIN });
    const second = r.query({});
    s.say('CLOSED', 'q2', 'auth-required: log in');
    expect((await second).reason).toBe(NO_LOGIN);
    expect(sign).toHaveBeenCalledTimes(1);
  });

  it('stops if it is refused even when logged in', async () => {
    const answer = relay().query({});
    const s = latest();
    s.open();
    s.say('AUTH', 'c');
    await settle();
    s.say('OK', 'login', true, '');
    s.say('CLOSED', 'q1', 'auth-required: x'); // sent before the login
    s.say('CLOSED', 'q1', 'auth-required: x');
    expect((await answer).complete).toBe(false);
    expect(s.of('REQ')).toHaveLength(2);
  });
});

describe('watching', () => {
  it('reconnects, logs in again and asks for the same thing, since messages are backdated', async () => {
    const got: string[] = [];
    const r = relay();
    r.watch({ kinds: [1059], limit: 500 }, (e) => got.push(e.id));
    latest().open();
    latest().say('EVENT', 'w1', event('a', 100));
    latest().say('EOSE', 'w1');
    latest().say('EVENT', 'w1', event('b', 200));
    const before = latest();
    before.drop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(FakeSocket.all).toHaveLength(2);
    latest().open();
    latest().say('AUTH', 'c2');
    await settle();
    expect(latest().of('AUTH')).toHaveLength(1);
    expect(latest().of('REQ')).toEqual(before.of('REQ'));
    latest().say('EVENT', 'w1', event('backdated', 50));
    expect(got).toEqual(['a', 'b', 'backdated']);
    r.close();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('waits longer between tries while the relay is down', async () => {
    const r = relay();
    r.watch({}, () => {});
    for (let i = 0; i < 40; i++) {
      latest().drop();
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(FakeSocket.all.length).toBeLessThan(15);
    r.close();
  });

  it('gives up when it is not allowed to read', async () => {
    const onFail = vi.fn();
    const r = relay();
    r.watch({}, () => {}, onFail);
    latest().open();
    latest().say('CLOSED', 'w1', 'restricted: no');
    expect(onFail).toHaveBeenCalledWith('restricted: no');
    latest().drop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(FakeSocket.all).toHaveLength(1);
  });
});

it('tells a login that is still waiting when its connection is gone', async () => {
  const asked: (() => boolean)[] = [];
  const watch = relay((_url, _challenge, wanted) => {
    asked.push(wanted);
    return new Promise(() => {});
  });
  watch.watch({ kinds: [1059] }, () => {});
  latest().open();
  latest().say('AUTH', 'one');
  expect(asked[0]()).toBe(true);
  latest().drop();
  expect(asked[0]()).toBe(false);
  await vi.advanceTimersByTimeAsync(1000);
  latest().open();
  latest().say('AUTH', 'two');
  expect(asked.map((w) => w())).toEqual([false, true]);
  watch.close();
  expect(asked[1]()).toBe(false);
});
