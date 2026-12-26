import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchOwnStore, storeAccess } from './ownStore';

vi.mock('$app/environment', () => ({ browser: false }));
vi.mock('$lib/nostr', () => ({}));

const me = 'a'.repeat(64);
const event = (kind: number, over: Record<string, unknown> = {}) => ({
  id: String(kind).padStart(64, '0'),
  pubkey: me,
  created_at: 1_600_000_000, // Years old: age doesn't matter here.
  kind,
  tags: [['d', 'x']],
  content: '{"name":"My shop"}',
  sig: 's',
  ...over
});

/** What each relay does with the request: events then EOSE, a refusal, silence, or no connection. */
type Answer = ReturnType<typeof event>[] | 'refuses' | 'silent' | 'down';
function relays(answers: Record<string, Answer>) {
  vi.stubGlobal(
    'WebSocket',
    class {
      onopen?: () => void;
      onmessage?: (m: { data: string }) => void;
      onerror?: () => void;
      constructor(private url: string) {
        queueMicrotask(() => (answers[url] === 'down' ? this.onerror?.() : this.onopen?.()));
      }
      send(raw: string) {
        const [type, id] = JSON.parse(raw);
        const answer = answers[this.url];
        if (type !== 'REQ' || typeof answer === 'string') {
          if (type === 'REQ' && answer === 'refuses')
            this.onmessage?.({ data: JSON.stringify(['CLOSED', id, 'auth-required: no']) });
          return;
        }
        for (const e of answer) this.onmessage?.({ data: JSON.stringify(['EVENT', id, e]) });
        this.onmessage?.({ data: JSON.stringify(['EOSE', id]) });
      }
      close() {}
    }
  );
  return fetchOwnStore(me, { relays: Object.keys(answers), timeoutMs: 40 });
}
afterEach(() => vi.unstubAllGlobals());

describe('who still gets My Store', () => {
  it('a member with neither: closed', async () => {
    const own = await relays({ a: [], b: [] });
    expect(own).toEqual({ store: false, listings: false });
    expect(storeAccess(own)).toBe('closed');
  });
  it('a member with only a store: open', async () => {
    const own = await relays({ a: [], b: [event(30017)] });
    expect(own).toEqual({ store: true, listings: false });
    expect(storeAccess(own)).toBe('open');
  });
  it('a member with only listings, old, sold or of the older kind: open', async () => {
    for (const listing of [
      event(30402),
      event(30018),
      event(30402, {
        tags: [
          ['d', 'x'],
          ['status', 'sold']
        ]
      })
    ]) {
      const own = await relays({ a: [listing], b: [] });
      expect(own).toEqual({ store: false, listings: true });
      expect(storeAccess(own)).toBe('open');
    }
  });
  it('a lookup that failed anywhere is never "no store"', async () => {
    for (const answer of ['refuses', 'silent', 'down'] as const) {
      const own = await relays({ a: [], b: answer });
      expect(own, answer).toEqual({ store: null, listings: null });
      expect(storeAccess(own), answer).toBe('unknown');
    }
  });
  it('what one relay has is enough, and the rest stays unknown', async () => {
    const own = await relays({ a: [event(30402)], b: 'silent' });
    expect(own).toEqual({ store: null, listings: true });
    expect(storeAccess(own)).toBe('open');
  });
  it('ignores what isn’t theirs, and a store with no name', async () => {
    const own = await relays({
      a: [event(30402, { pubkey: 'b'.repeat(64) }), event(30017, { content: '{}' })],
      b: []
    });
    expect(storeAccess(own)).toBe('closed');
  });
  it('is unknown when there was nobody to ask', async () => {
    expect(storeAccess(await relays({}))).toBe('unknown');
  });
});
