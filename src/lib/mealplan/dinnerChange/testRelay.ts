/**
 * Test support: one in-memory relay behind the real meal plan and grocery
 * services. It keeps the newest version by date, as relays do, and keeps
 * the first of two with the same date, so an undated quick save would lose.
 */
export interface StoredEvent {
  kind: number;
  pubkey: string;
  content: string;
  tags: string[][];
  created_at: number;
}

export const relay = {
  events: new Map<string, StoredEvent>(),
  /** Every accepted publish, in order. */
  published: [] as StoredEvent[],
  online: true,
  /** What the next publishes do: refuse, or accept without us hearing back. */
  failures: [] as Array<'refuse' | 'lost-answer' | 'ok'>,
  beforePublish: null as null | (() => void | Promise<void>),

  reset() {
    relay.events.clear();
    relay.published.length = 0;
    relay.online = true;
    relay.failures.length = 0;
    relay.beforePublish = null;
  },
  put(event: StoredEvent) {
    const d = event.tags.find((t) => t[0] === 'd')?.[1] ?? '';
    const now = relay.events.get(d);
    if (!now || event.created_at > now.created_at) relay.events.set(d, event);
  },
  async publish(event: StoredEvent) {
    await relay.beforePublish?.();
    const outcome = relay.failures.shift() ?? 'ok';
    if (outcome === 'refuse') throw new Error('Not enough relays received the event');
    const copy = { ...event, tags: event.tags.map((t) => [...t]) };
    relay.published.push(copy);
    relay.put(copy);
    if (outcome === 'lost-answer') throw new Error('Publish timed out');
  },
  payload(d: string) {
    const event = relay.events.get(d);
    return event ? JSON.parse(event.content) : undefined;
  },
  /** Another device's edit. */
  edit(d: string, change: (payload: any) => void) {
    const event = relay.events.get(d)!;
    const payload = JSON.parse(event.content);
    change(payload);
    relay.put({ ...event, content: JSON.stringify(payload), created_at: event.created_at + 5 });
  }
};
