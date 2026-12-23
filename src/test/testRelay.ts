/**
 * Relays in memory, for tests that run the real NDK against them. Importing this
 * replaces the WebSocket of the test file.
 */
import type { finalizeEvent } from 'nostr-tools';

export type StoredEvent = ReturnType<typeof finalizeEvent>;

/** Relays that can be reached, by address. */
const reachable = new Map<string, TestRelay>();

/** The browser's WebSocket, connected to a TestRelay. Everything arrives a turn later, in order. */
class TestSocket {
  static readonly OPEN = 1;
  readyState = 0;
  onopen?: () => void;
  onmessage?: (message: { data: string }) => void;
  onerror?: (error: Error) => void;
  onclose?: () => void;
  private relay?: TestRelay;

  constructor(url: string) {
    setImmediate(() => {
      if (this.readyState !== 0) return;
      this.relay = reachable.get(new URL(url).host);
      if (!this.relay) {
        this.onerror?.(new Error('connection refused'));
        return this.close();
      }
      this.relay.sockets.add(this);
      this.readyState = TestSocket.OPEN;
      this.onopen?.();
    });
  }
  /** From the app to the relay. */
  send(text: string) {
    setImmediate(() => {
      if (this.readyState === TestSocket.OPEN) this.relay!.handle(this, JSON.parse(text));
    });
  }
  /** From the relay to the app. */
  reply(message: unknown[]) {
    const data = JSON.stringify(message);
    setImmediate(() => {
      if (this.readyState === TestSocket.OPEN) this.onmessage?.({ data });
    });
  }
  close() {
    if (this.readyState > TestSocket.OPEN) return;
    this.readyState = 3;
    this.relay?.sockets.delete(this);
    setImmediate(() => this.onclose?.());
  }
}
// Not vi.stubGlobal: a test that clears its own stubs would bring back the real one.
globalThis.WebSocket = TestSocket as unknown as typeof WebSocket;

let relayCount = 0;

/** A relay that answers newest first, up to `cap` events per request. */
export class TestRelay {
  events: StoredEvent[] = [];
  cap = 500;
  /** Connected, but never answers. */
  silent = false;
  /** Answers this many ms late. */
  slow = 0;
  /** Refuses saves. */
  refuses = false;
  /** Takes saves, and never says so. */
  quiet = false;
  sockets = new Set<TestSocket>();
  private host = `relay${++relayCount}.test`;

  constructor() {
    reachable.set(this.host, this);
  }
  get url() {
    return `ws://${this.host}`;
  }
  close() {
    reachable.delete(this.host);
    for (const socket of [...this.sockets]) socket.close();
  }
  handle(socket: TestSocket, [type, id, ...filters]: [string, unknown, ...any[]]) {
    if (this.silent) return;
    if (type === 'EVENT') {
      const event = id as StoredEvent;
      if (this.refuses) {
        socket.reply(['OK', event.id, false, 'blocked: not allowed']);
        return;
      }
      this.events.push(event);
      if (!this.quiet) socket.reply(['OK', event.id, true, '']);
      return;
    }
    if (type !== 'REQ') return;
    const tagged = (e: StoredEvent, name: string, values?: string[]) =>
      !values || e.tags.some((t) => t[0] === name && values.includes(t[1]));
    const found = filters.flatMap((filter) =>
      this.events
        .filter((e) => !filter.kinds || filter.kinds.includes(e.kind))
        .filter((e) => tagged(e, 'd', filter['#d']) && tagged(e, 'a', filter['#a']))
        .filter((e) => filter.until === undefined || e.created_at <= filter.until)
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, Math.min(filter.limit ?? this.cap, this.cap))
    );
    const answer = () => {
      for (const event of found) socket.reply(['EVENT', id, event]);
      socket.reply(['EOSE', id]);
    };
    if (this.slow) setTimeout(answer, this.slow);
    else answer();
  }
}
