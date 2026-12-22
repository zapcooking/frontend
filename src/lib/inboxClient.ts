/**
 * A connection to one private message inbox relay (NIP-17).
 *
 * Inbox relays only show messages to the person they're for, so they need a
 * login (NIP-42). NDK isn't used here because it logs in only once Groups has
 * been opened, never repeats a request that was refused before the login, and
 * drops relays it was asked to use temporarily after 30 seconds. nostr-tools'
 * relay reports a slow answer as a complete one, and after a reconnect asks
 * only for messages dated later than the last. Private messages are backdated
 * by up to two days, so it would miss some.
 */

import type { Event, Filter } from 'nostr-tools';

/**
 * Signs a login for `url`, or returns null if the member can't or won't. It may
 * wait before asking them, and shouldn't ask once `wanted` is false: that
 * connection is gone, and the next one has its own challenge.
 */
export type SignLogin = (
  url: string,
  challenge: string,
  wanted: () => boolean
) => Promise<Event | null>;

export interface Answer {
  /** The relay said it sent everything it has for this request. */
  complete: boolean;
  events: Event[];
  /** Why it isn't complete, in the relay's words or ours. */
  reason?: string;
}

export type Published = { ok: true } | { ok: false; reason: string };

type Socket = Pick<WebSocket, 'send' | 'close' | 'readyState'> & {
  onopen: ((e: any) => void) | null;
  onmessage: ((e: any) => void) | null;
  onclose: ((e: any) => void) | null;
  onerror: ((e: any) => void) | null;
};

interface Request {
  message: unknown[];
  /** Whether it was last sent on a connection that was already logged in. */
  sentLoggedIn: boolean;
  waitingForLogin: boolean;
  onEvent?: (event: Event) => void;
  onComplete?: () => void;
  onFail: (reason: string) => void;
  live?: boolean;
}

const CONNECT_TIMEOUT_MS = 8000;
const RECONNECT_MS = [1000, 3000, 10_000, 30_000, 60_000];
const OPEN = 1;

export const NO_LOGIN = 'no login';
const DISCONNECTED = 'disconnected';
const NO_ANSWER = 'no answer';

const needsLogin = (reason: string) => reason.startsWith('auth-required');

export class InboxRelay {
  private ws: Socket | null = null;
  private opening: Promise<boolean> | null = null;
  private challenge = '';
  private loggedIn = false;
  private loggingIn = false;
  private loginRefused = false;
  /** Requests by subscription id, and publishes and logins by event id. */
  private requests = new Map<string, Request>();
  private count = 0;
  private attempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(
    readonly url: string,
    private signLogin: SignLogin,
    private openSocket: (url: string) => Socket = (u) => new WebSocket(u)
  ) {}

  /** Ask for stored events. Gives up after `quietMs` with nothing arriving. */
  async query(filter: Filter, quietMs = 10_000): Promise<Answer> {
    const id = `q${++this.count}`;
    const events: Event[] = [];
    return new Promise<Answer>((resolve) => {
      const settle = (complete: boolean, reason?: string) => {
        watchdog.stop();
        if (this.requests.delete(id)) this.send(['CLOSE', id]);
        resolve({ complete, events, reason });
      };
      const watchdog = this.watchdog(quietMs, () => settle(false, NO_ANSWER));
      this.start(id, {
        message: ['REQ', id, filter],
        onEvent: (e) => {
          watchdog.reset();
          events.push(e);
        },
        onComplete: () => settle(true),
        onFail: (reason) => settle(false, reason)
      });
    });
  }

  /**
   * Stored events and then new ones as they arrive, reconnecting when needed.
   * Events can repeat. `onFail` is only for a relay that won't let us read.
   */
  watch(filter: Filter, onEvent: (event: Event) => void, onFail?: (reason: string) => void): void {
    const id = `w${++this.count}`;
    this.start(id, {
      message: ['REQ', id, filter],
      onEvent,
      live: true,
      onFail: (reason) => {
        this.requests.delete(id);
        onFail?.(reason);
      }
    });
  }

  async publish(event: Event, timeoutMs = 10_000): Promise<Published> {
    return new Promise<Published>((resolve) => {
      const settle = (result: Published) => {
        watchdog.stop();
        this.requests.delete(event.id);
        resolve(result);
      };
      const watchdog = this.watchdog(timeoutMs, () => settle({ ok: false, reason: NO_ANSWER }));
      this.start(event.id, {
        message: ['EVENT', event],
        onComplete: () => settle({ ok: true }),
        onFail: (reason) => settle({ ok: false, reason })
      });
    });
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.reconnectTimer);
    const ws = this.ws;
    this.ws = null;
    this.failAll(DISCONNECTED, true);
    try {
      ws?.close();
    } catch {
      /* already closed */
    }
  }

  private start(id: string, request: Omit<Request, 'sentLoggedIn' | 'waitingForLogin'>): void {
    if (this.closed) return request.onFail(DISCONNECTED);
    const r: Request = { ...request, sentLoggedIn: false, waitingForLogin: false };
    this.requests.set(id, r);
    if (this.ws?.readyState === OPEN) this.sendRequest(r);
    else void this.connect(); // sends everything once it's open
  }

  private sendRequest(r: Request): void {
    r.sentLoggedIn = this.loggedIn;
    r.waitingForLogin = false;
    this.send(r.message);
  }

  private send(message: unknown[]): void {
    if (this.ws?.readyState !== OPEN) return;
    try {
      this.ws.send(JSON.stringify(message));
    } catch {
      /* the close handler deals with it */
    }
  }

  private connect(): Promise<boolean> {
    if (this.opening) return this.opening;
    clearTimeout(this.reconnectTimer);
    this.opening = new Promise<boolean>((resolve) => {
      let ws: Socket;
      try {
        ws = this.openSocket(this.url); // throws on an address it can't use
      } catch {
        this.failAll('bad address', true);
        return resolve(false);
      }
      this.ws = ws;
      const drop = () => {
        clearTimeout(timer);
        ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
        try {
          ws.close();
        } catch {
          /* already closed */
        }
        resolve(false);
        if (this.ws === ws) this.onDisconnect();
      };
      const timer = setTimeout(drop, CONNECT_TIMEOUT_MS);
      ws.onopen = () => {
        clearTimeout(timer);
        for (const r of this.requests.values()) this.sendRequest(r);
        resolve(true);
      };
      ws.onmessage = (e) => this.onMessage(e.data);
      ws.onclose = ws.onerror = drop;
    }).finally(() => (this.opening = null));
    return this.opening;
  }

  private onDisconnect(): void {
    this.ws = null;
    this.challenge = '';
    this.loggedIn = this.loggingIn = this.loginRefused = false;
    this.failAll(DISCONNECTED, false);
    if (this.closed || this.requests.size === 0) return;
    const wait = RECONNECT_MS[Math.min(this.attempts++, RECONNECT_MS.length - 1)];
    this.reconnectTimer = setTimeout(() => void this.connect(), wait);
  }

  private failAll(reason: string, includingLive: boolean): void {
    for (const r of [...this.requests.values()]) if (includingLive || !r.live) r.onFail(reason);
  }

  private onMessage(data: unknown): void {
    let message: any[];
    try {
      message = JSON.parse(String(data));
    } catch {
      return;
    }
    if (!Array.isArray(message)) return;
    const [type, id] = message;
    const r = this.requests.get(id);
    switch (type) {
      case 'EVENT':
        if (message[2]) r?.onEvent?.(message[2]);
        return;
      case 'EOSE':
        this.attempts = 0;
        r?.onComplete?.();
        return;
      case 'OK':
        if (message[2]) r?.onComplete?.();
        else if (r) this.onRefused(r, String(message[3] || 'refused'));
        return;
      case 'CLOSED':
        if (r) this.onRefused(r, String(message[2] || 'refused'));
        return;
      case 'AUTH':
        this.challenge = String(id || '');
        void this.login();
    }
  }

  private onRefused(r: Request, reason: string): void {
    if (!needsLogin(reason)) return r.onFail(reason);
    if (r.sentLoggedIn) return r.onFail(reason); // logged in and still refused
    if (this.loggedIn) return this.sendRequest(r); // logged in since it was sent
    if (this.loginRefused) return r.onFail(NO_LOGIN);
    r.waitingForLogin = true; // sent again after the login
    void this.login();
  }

  private async login(): Promise<void> {
    if (!this.challenge || this.loggingIn || this.loggedIn || this.loginRefused) return;
    this.loggingIn = true;
    const ws = this.ws;
    const event = await this.signLogin(this.url, this.challenge, () => this.ws === ws).catch(
      () => null
    );
    if (this.ws !== ws || !ws) return; // reconnected while the member was deciding
    const finish = (ok: boolean) => {
      watchdog?.stop();
      if (event) this.requests.delete(event.id);
      if (this.ws !== ws) return;
      this.loggingIn = false;
      this.loggedIn = ok;
      this.loginRefused = !ok;
      for (const r of [...this.requests.values()]) {
        if (!r.waitingForLogin) continue;
        if (ok) this.sendRequest(r);
        else r.onFail(NO_LOGIN);
      }
    };
    let watchdog: ReturnType<InboxRelay['watchdog']> | undefined;
    if (!event) return finish(false);
    watchdog = this.watchdog(10_000, () => finish(false), true);
    this.requests.set(event.id, {
      message: ['AUTH', event],
      sentLoggedIn: true,
      waitingForLogin: false,
      onComplete: () => finish(true),
      onFail: () => finish(false)
    });
    this.send(['AUTH', event]);
  }

  /** A timer that doesn't count time spent on a login, which can need the member. */
  private watchdog(ms: number, onQuiet: () => void, duringLogin = false) {
    let timer: ReturnType<typeof setTimeout>;
    const reset = () => {
      clearTimeout(timer);
      timer = setTimeout(() => (this.loggingIn && !duringLogin ? reset() : onQuiet()), ms);
    };
    reset();
    return { reset, stop: () => clearTimeout(timer) };
  }
}
