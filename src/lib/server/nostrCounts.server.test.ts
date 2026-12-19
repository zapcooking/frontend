import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  COUNT_RELAYS,
  MAX_COUNT_CACHE_ENTRIES,
  clearCountMemoryCache,
  fetchBatchCountsFromRelays,
  getCachedCounts,
  getCountMemoryCacheSize,
  setCachedCounts
} from './nostrCounts.server';

type Listener = (ev?: any) => void;

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static behavior: (ws: FakeWebSocket, sent: unknown[]) => void = () => {};

  url: string;
  sent: unknown[][] = [];
  closed = false;
  private listeners = new Map<string, Listener[]>();

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      if (!this.closed) {
        this.emit('open');
      }
    });
  }

  addEventListener(type: string, cb: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), cb]);
  }

  send(raw: string): void {
    const parsed = JSON.parse(raw) as unknown[];
    this.sent.push(parsed);
    FakeWebSocket.behavior(this, parsed);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }

  emit(type: string, ev?: unknown): void {
    for (const cb of this.listeners.get(type) ?? []) {
      cb(ev);
    }
  }

  receive(frame: unknown[]): void {
    if (this.closed) return;
    this.emit('message', { data: JSON.stringify(frame) });
  }
}

describe('nostrCounts.server', () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    FakeWebSocket.behavior = () => {};
    clearCountMemoryCache();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses verified NIP-45 relays (no blocked nostr.wine)', () => {
    expect(COUNT_RELAYS).toEqual(['wss://relay.nostr.net', 'wss://nos.lol']);
  });

  it('multiplexes a 10-event batch over exactly 1 WebSocket per relay and merges with Math.max', async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `${i}`.padStart(64, 'a'));

    FakeWebSocket.behavior = (ws, frame) => {
      if (frame[0] !== 'COUNT') return;
      const subId = frame[1] as string;
      const filter = frame[2] as { kinds: number[]; '#e': string[] };
      const kind = filter.kinds[0];
      // Relay 1 reports 0 for reactions while relay 2 reports 14; relay 1 reports 7 for comments while relay 2 reports 2
      let count = 0;
      if (ws.url === 'wss://relay.nostr.net') {
        count = kind === 1 ? 7 : 0;
      } else {
        count = kind === 7 ? 14 : kind === 1 ? 2 : kind === 6 ? 3 : 5;
      }
      queueMicrotask(() => ws.receive(['COUNT', subId, { count }]));
    };

    const result = await fetchBatchCountsFromRelays(ids, {
      WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket
    });

    // Exactly 2 WebSockets opened (1 per relay) instead of 10 * 4 * 2 = 80
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(FakeWebSocket.instances[0].sent).toHaveLength(40);
    expect(FakeWebSocket.instances[1].sent).toHaveLength(40);
    expect(FakeWebSocket.instances[0].closed).toBe(true);
    expect(FakeWebSocket.instances[1].closed).toBe(true);

    for (const id of ids) {
      expect(result.get(id)).toEqual({
        reactions: 14,
        comments: 7,
        reposts: 3,
        zaps: 5
      });
    }
  });

  it('closes WebSockets cleanly when a relay times out without answering', async () => {
    vi.useFakeTimers();
    const id = 'b'.repeat(64);
    // Silent relay that never responds
    FakeWebSocket.behavior = () => {};

    const promise = fetchBatchCountsFromRelays([id], {
      relays: ['wss://relay.nostr.net'],
      timeoutMs: 500,
      fallbackTimeoutMs: 500,
      WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket
    });

    await vi.advanceTimersByTimeAsync(1100);
    await promise;

    // 1 socket for NIP-45 COUNT + 1 socket for bounded REQ fallback; both closed
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(FakeWebSocket.instances.every((ws) => ws.closed)).toBe(true);
  });

  it('falls back to a single multiplexed bounded REQ when all relays reject NIP-45', async () => {
    const id = 'c'.repeat(64);
    FakeWebSocket.behavior = (ws, frame) => {
      if (frame[0] === 'COUNT') {
        const subId = frame[1] as string;
        queueMicrotask(() => ws.receive(['CLOSED', subId, 'unsupported: COUNT']));
      } else if (frame[0] === 'REQ') {
        const subId = frame[1] as string;
        const filter = frame[2] as { kinds: number[]; limit?: number };
        expect(filter.limit).toBe(500);
        queueMicrotask(() => {
          if (filter.kinds[0] === 7) {
            ws.receive(['EVENT', subId, { id: 'ev1' }]);
            ws.receive(['EVENT', subId, { id: 'ev1' }]); // duplicate ignored
            ws.receive(['EVENT', subId, { id: 'ev2' }]);
          }
          ws.receive(['EOSE', subId]);
        });
      }
    };

    const result = await fetchBatchCountsFromRelays([id], {
      WebSocketCtor: FakeWebSocket as unknown as typeof WebSocket
    });

    // 2 NIP-45 sockets + 1 fallback socket = 3 sockets total (all closed)
    expect(FakeWebSocket.instances).toHaveLength(3);
    expect(FakeWebSocket.instances.every((ws) => ws.closed)).toBe(true);
    expect(result.get(id)).toEqual({
      reactions: 2,
      comments: 0,
      reposts: 0,
      zaps: 0
    });
  });

  it('bounds the in-memory count cache to MAX_COUNT_CACHE_ENTRIES with LRU eviction', () => {
    const now = 1_700_000_000_000;
    const sample = { reactions: 1, comments: 0, reposts: 0, zaps: 0 };

    for (let i = 0; i < MAX_COUNT_CACHE_ENTRIES + 50; i++) {
      setCachedCounts(`ev-${i}`, sample, now);
    }

    expect(getCountMemoryCacheSize()).toBe(MAX_COUNT_CACHE_ENTRIES);
    expect(getCachedCounts('ev-0', now)).toBeNull();
    expect(getCachedCounts(`ev-${MAX_COUNT_CACHE_ENTRIES + 49}`, now)).toEqual(sample);
  });
});
