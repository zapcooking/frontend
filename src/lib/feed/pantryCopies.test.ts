import { readFileSync } from 'node:fs';
import NDK, { NDKEvent } from '@nostr-dev-kit/ndk';
import ts from 'typescript';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable<any>(null) };
});

import { ndk } from '$lib/nostr';
import { isPantryOnly } from '../pantryPosts';
import { keepPantrySource } from '../relayHints';

/**
 * What the feed saves in the browser and takes out of reposts doesn't say which
 * relay it came from. These run the feed's own functions, lifted out of the
 * component by name.
 */
const source = readFileSync('src/components/FoodstrFeedOptimized.svelte', 'utf8');
const lift = (name: string) => {
  const start = source.search(new RegExp(`\\n  (async )?function ${name}\\(`));
  if (start < 0) throw new Error(`${name} is no longer in the feed`);
  return source.slice(start, source.indexOf('\n  }\n', start) + 5);
};
const code = ts.transpileModule(
  [
    'getRepostedBy',
    'applyRepostMetadata',
    'buildExpandedEmbeddedRepostEvent',
    'expandRepostEvent',
    'cacheEvents',
    'getInstantCacheKey',
    'saveToInstantCache'
  ]
    .map(lift)
    .join('\n'),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }
).outputText;
const makeFeed = new Function(
  'NDKEvent',
  '$ndk',
  'isPantryOnly',
  'keepPantrySource',
  'getEventStore',
  'localStorage',
  `let events = []; const window = {}, $userPublickey = 'me';
  const INSTANT_CACHE_PREFIX = 'instant_', INSTANT_CACHE_MAX_EVENTS = 100;
  // Signatures and missing notes are repostedNote.test.ts; here every copy is good.
  const signedCopy = (e) => (e.content ? JSON.parse(e.content) : null);
  const repostOriginals = { get: () => null, clear() {} };
  ${code}
  return { expand: expandRepostEvent, save: (list) => { events = list; return cacheEvents(); }, saveQuick: saveToInstantCache };`
) as (...deps: unknown[]) => {
  expand: (e: NDKEvent) => NDKEvent;
  save: (list: NDKEvent[]) => Promise<void>;
  saveQuick: (tab: string, list: NDKEvent[]) => void;
};

const PANTRY = 'wss://pantry.zap.cooking';
const PUBLIC = 'wss://nos.lol';
const hex = (n: number) => n.toString(16).padStart(64, '0');
const raw = (n: number, extra = {}) => ({
  id: hex(n),
  kind: 1,
  pubkey: hex(99),
  content: `note ${n}`,
  tags: [],
  created_at: 1000 + n,
  sig: '',
  ...extra
});

let client: NDK;
let saved: string[];
let quick: Map<string, string>;
let feed: ReturnType<typeof makeFeed>;
function sent(event: object, ...relays: string[]) {
  const e = new NDKEvent(client, event as never);
  for (const url of relays) client.subManager.seenEvent(e.id, { url } as never);
  return e;
}
beforeEach(() => {
  client = new NDK();
  (ndk as any).set(client);
  saved = [];
  quick = new Map();
  const storage = { setItem: (key: string, value: string) => void quick.set(key, value) };
  const store = {
    storeEvents: async (list: NDKEvent[]) => void saved.push(...list.map((e) => e.id))
  };
  feed = makeFeed(NDKEvent, client, isPantryOnly, keepPantrySource, () => store, storage);
});

describe('the store the feeds share', () => {
  it('gets no post that is only in the Pantry, and still gets the others', async () => {
    await feed.save([
      sent(raw(1), PANTRY),
      sent(raw(2), PUBLIC),
      sent(raw(3), PANTRY, PUBLIC),
      sent(raw(4))
    ]);
    expect(saved).toEqual([hex(2), hex(3), hex(4)]);
  });
});

describe("a tab's quick first view after a reload", () => {
  it('has no post that is only in the Pantry, and still has the others', () => {
    const inner = feed.expand(sent(raw(5, { kind: 6, content: JSON.stringify(raw(6)) }), PANTRY));
    feed.saveQuick('global', [
      sent(raw(1), PANTRY),
      sent(raw(2), PUBLIC),
      sent(raw(3), PANTRY, PUBLIC),
      sent(raw(4)),
      inner
    ]);
    const { events } = JSON.parse(quick.get('instant_global_me')!);
    expect(events.map((e: { id: string }) => e.id)).toEqual([hex(2), hex(3), hex(4)]);
  });
});

describe('a post inside a repost', () => {
  const repost = (...relays: string[]) =>
    feed.expand(sent(raw(5, { kind: 6, content: JSON.stringify(raw(1)) }), ...relays));

  it('is a Pantry post when the repost was only in the Pantry', () => {
    expect(isPantryOnly(repost(PANTRY))).toBe(true);
  });
  it('is not when the repost is public', () => {
    expect(isPantryOnly(repost(PUBLIC))).toBe(false);
  });
  it('is not when the repost is in both', () => {
    expect(isPantryOnly(repost(PANTRY, PUBLIC))).toBe(false);
  });
  it('is not when its relays are not known', () => {
    expect(isPantryOnly(repost())).toBe(false);
  });
  it('is not once a public relay has sent the post itself', () => {
    const inner = repost(PANTRY);
    client.subManager.seenEvent(inner.id, { url: PUBLIC } as never);
    expect(isPantryOnly(inner)).toBe(false);
  });
});
