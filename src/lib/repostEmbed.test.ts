import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchEventViaRepostEmbed, REPOST_EMBED_TIMEOUT_MS } from './repostEmbed';
import { NDKEvent } from '@nostr-dev-kit/ndk';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import type NDK from '@nostr-dev-kit/ndk';

vi.mock('$app/environment', () => ({ browser: true }));

const AUTHOR_KEY = generateSecretKey();
const AUTHOR = getPublicKey(AUTHOR_KEY);
const photo = (content: string) =>
  finalizeEvent(
    { kind: 1, created_at: 1690000000, tags: [['e', 'c'.repeat(64), '', 'root']], content },
    AUTHOR_KEY
  );
const NOTE = photo('A year-old recipe photo');
const EVENT_ID = NOTE.id;

function embeddedEvent(overrides: Record<string, unknown> = {}) {
  return { ...NOTE, ...overrides };
}

function repostOf(inner: unknown) {
  return { content: JSON.stringify(inner), kind: 6, tags: [['e', EVENT_ID]] } as NDKEvent;
}

function ndkReturning(reposts: NDKEvent[]): NDK {
  return { fetchEvents: vi.fn(async () => reposts) } as unknown as NDK;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('fetchEventViaRepostEmbed', () => {
  it('reconstructs the original event from an exact-id embed', async () => {
    const ndk = ndkReturning([repostOf(embeddedEvent())]);

    const result = await fetchEventViaRepostEmbed(ndk, EVENT_ID, 1000);

    expect(result).toBeInstanceOf(NDKEvent);
    expect(result!.id).toBe(EVENT_ID);
    expect(result!.pubkey).toBe(AUTHOR);
    expect(result!.content).toBe('A year-old recipe photo');
  });

  it('skips embeds of a different event and finds the matching one later', async () => {
    const other = photo('Another photo');
    const ndk = ndkReturning([repostOf(other), repostOf(embeddedEvent())]);

    const result = await fetchEventViaRepostEmbed(ndk, EVENT_ID, 1000);

    expect(result?.id).toBe(EVENT_ID);
  });

  it('skips an embed without its author’s signature and uses the next one', async () => {
    const changed = repostOf(embeddedEvent({ content: 'Something else' }));

    const result = await fetchEventViaRepostEmbed(
      ndkReturning([changed, repostOf(embeddedEvent())]),
      EVENT_ID,
      1000
    );

    expect(result?.content).toBe('A year-old recipe photo');
    expect(await fetchEventViaRepostEmbed(ndkReturning([changed]), EVENT_ID, 1000)).toBeNull();
  });

  it('skips a signed event under another id', async () => {
    const moved = repostOf({ ...photo('Another photo'), id: EVENT_ID });

    expect(await fetchEventViaRepostEmbed(ndkReturning([moved]), EVENT_ID, 1000)).toBeNull();
  });

  it('skips reposts whose embed is not valid JSON', async () => {
    const ndk = ndkReturning([
      { content: 'not json at all', kind: 6 } as NDKEvent,
      repostOf(embeddedEvent())
    ]);

    const result = await fetchEventViaRepostEmbed(ndk, EVENT_ID, 1000);

    expect(result?.id).toBe(EVENT_ID);
  });

  it('says when the repost came only from the Pantry', async () => {
    const from = async (url: string) => {
      const repost = Object.assign(repostOf(embeddedEvent()), { relay: { url } });
      return fetchEventViaRepostEmbed(ndkReturning([repost]), EVENT_ID, 1000);
    };
    expect(await from('wss://pantry.zap.cooking')).toHaveProperty('_pantryRepost', true);
    expect(await from('wss://nos.lol')).not.toHaveProperty('_pantryRepost');
  });

  it('returns null when no repost exists', async () => {
    const ndk = ndkReturning([]);

    const result = await fetchEventViaRepostEmbed(ndk, EVENT_ID, 1000);

    expect(result).toBeNull();
  });

  it('returns null when the relay fetch rejects', async () => {
    const ndk = {
      fetchEvents: vi.fn(async () => {
        throw new Error('relays down');
      })
    } as unknown as NDK;

    const result = await fetchEventViaRepostEmbed(ndk, EVENT_ID, 1000);

    expect(result).toBeNull();
  });

  it('returns null when the relay fetch hangs past the timeout', async () => {
    vi.useFakeTimers();
    const ndk = { fetchEvents: vi.fn(() => new Promise(() => {})) } as unknown as NDK;

    const pending = fetchEventViaRepostEmbed(ndk, EVENT_ID);
    vi.advanceTimersByTime(REPOST_EMBED_TIMEOUT_MS + 1);

    expect(await pending).toBeNull();
  });

  it('answers null without a relay pool or an id', async () => {
    expect(await fetchEventViaRepostEmbed(null as unknown as NDK, EVENT_ID)).toBeNull();
    expect(await fetchEventViaRepostEmbed(ndkReturning([]), '')).toBeNull();
  });
});
