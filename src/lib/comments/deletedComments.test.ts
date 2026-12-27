import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import { finalizeEvent, generateSecretKey } from 'nostr-tools';
import type NDK from '@nostr-dev-kit/ndk';
import type { NDKEvent } from '@nostr-dev-kit/ndk';
import type { NostrEvent } from '$lib/relayCollect';

vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$lib/muteListStore', async () => ({
  mutedPubkeys: (await import('svelte/store')).readable(new Set())
}));
vi.mock('$lib/nspam/spamFilter', async () => ({
  judgeReplies() {},
  nspamHiddenAuthors: (await import('svelte/store')).readable(new Set())
}));
const kept = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => kept.get(k) ?? null,
  setItem: (k: string, v: string) => kept.set(k, v)
});

const cook = generateSecretKey();
const ann = generateSecretKey();
const ben = generateSecretKey();
/** As it comes off a relay: without the mark nostr-tools leaves on what it signed. */
const sign = (key: Uint8Array, kind: number, tags: string[][], content = ''): NostrEvent =>
  JSON.parse(
    JSON.stringify(finalizeEvent({ kind, created_at: 1_760_000_000, tags, content }, key))
  );
const recipe = sign(cook, 30023, [['d', 'soup']]);
const ADDRESS = `30023:${recipe.pubkey}:soup`;
const comment = (key: Uint8Array, content: string, parent?: NostrEvent) =>
  sign(key, 1111, [['A', ADDRESS], parent ? ['e', parent.id] : ['a', ADDRESS]], content);
const request = (key: Uint8Array, ...events: NostrEvent[]) =>
  sign(
    key,
    5,
    events.map((e) => ['e', e.id])
  );
const asNdk = (e: NostrEvent) => ({ ...e, rawEvent: () => ({ ...e }) }) as unknown as NDKEvent;

type Filter = { kinds: number[]; '#A'?: string[]; '#e'?: string[] };
type Handler = (e?: NDKEvent) => void;

/** A relay that answers, and passes on what arrives later. */
function relay(stored: NostrEvent[]) {
  const open = new Set<{ filters: Filter[]; on: Map<string, Handler> }>();
  const asks = (f: Filter, e: NostrEvent) =>
    f.kinds.includes(e.kind) &&
    (['A', 'e'] as const).every(
      (n) => !f[`#${n}`] || e.tags.some((t) => t[0] === n && f[`#${n}`]!.includes(t[1]))
    );
  const give = (s: { filters: Filter[]; on: Map<string, Handler> }, e: NostrEvent) => {
    if (open.has(s) && s.filters.some((f) => asks(f, e))) s.on.get('event')?.(asNdk(e));
  };
  return {
    open,
    publish(e: NostrEvent) {
      stored.push(e);
      for (const s of [...open]) give(s, e);
    },
    subscribe(filters: Filter | Filter[]) {
      const s = { filters: [filters].flat(), on: new Map<string, Handler>() };
      open.add(s);
      setTimeout(() => {
        for (const e of [...stored]) give(s, e);
        s.on.get('eose')?.();
      }, 10);
      return {
        on: (name: string, handler: Handler) => s.on.set(name, handler),
        stop: () => open.delete(s),
        eosesSeen: new Set(),
        relayFilters: new Map()
      };
    }
  };
}

/** The recipe page after a load: only what the browser saved is left. */
async function visit(from: ReturnType<typeof relay>, root: NostrEvent = recipe) {
  vi.resetModules();
  const { createCommentSubscription } = await import('./subscription');
  const sub = createCommentSubscription(from as unknown as NDK, asNdk(root));
  await vi.advanceTimersByTimeAsync(1000);
  return { sub, texts: () => get(sub.events).map((e) => e.content) };
}

describe("a recipe's deleted comments", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    kept.clear();
  });
  afterEach(() => vi.useRealTimers());

  const first = comment(ann, 'first');
  const answer = comment(ben, 'answer', first);

  it('go when their author asked, and their replies stay', async () => {
    const { texts } = await visit(relay([first, answer, request(ann, first)]));
    expect(texts()).toEqual(['answer']);
  });

  it("stay when someone else asked, the recipe's cook too", async () => {
    const { texts } = await visit(
      relay([first, answer, request(ben, first), request(cook, first)])
    );
    expect(texts()).toEqual(['first', 'answer']);
  });

  it('go one by one when a request also names a comment by someone else', async () => {
    const { texts } = await visit(relay([first, answer, request(ann, first, answer)]));
    expect(texts()).toEqual(['answer']);
  });

  it("stay when the author's name is on a request they didn't sign", async () => {
    const forged = { ...request(ben, first), pubkey: first.pubkey };
    const { texts } = await visit(relay([first, forged]));
    expect(texts()).toEqual(['first']);
  });

  it("aren't remembered for a comment under a made-up author", async () => {
    // A relay gives Ann's comment as Ben's, and Ben's own request to delete it.
    const wrong = { ...first, pubkey: answer.pubkey };
    await visit(relay([wrong, request(ben, first)]));
    expect(kept.size).toBe(0);
  });

  it('stay away on the next visit, when no relay sends the request again', async () => {
    await visit(relay([first, answer, request(ann, first)]));
    // Not on the list of posts deleted here.
    expect([...kept.keys()]).toEqual(['zc_deleted_comments']);
    const { texts } = await visit(relay([first, answer]));
    expect(texts()).toEqual(['answer']);
  });

  it('go while the page is open, also ones that came in later', async () => {
    const r = relay([first]);
    const { sub, texts } = await visit(r);
    r.publish(answer);
    await vi.advanceTimersByTimeAsync(1000);
    expect(texts()).toEqual(['first', 'answer']);
    r.publish(request(ann, first));
    r.publish(request(ben, answer));
    expect(texts()).toEqual([]);
    // One for the comments and one for the requests, and none once the page is left.
    expect(r.open.size).toBe(2);
    sub.stop();
    expect(r.open.size).toBe(0);
  });

  it('are asked about in parts when there are many', async () => {
    const many = Array.from({ length: 150 }, (_, i) => comment(ann, `${i}`));
    const r = relay([...many, request(ann, many[0], many[149])]);
    const { texts } = await visit(r);
    expect(texts()).toHaveLength(148);
    const asked = [...r.open].flatMap((s) => s.filters).filter((f) => f.kinds.includes(5));
    expect(asked.map((f) => f['#e']!.length)).toEqual([100, 50]);
  });

  it("aren't looked for in the thread of an ordinary note", async () => {
    const note = sign(ann, 1, []);
    const r = relay([sign(ben, 1, [['e', note.id]])]);
    await visit(r, note);
    expect(r.open.size).toBe(1);
  });
});
