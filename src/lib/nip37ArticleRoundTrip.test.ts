import { describe, it, expect, beforeEach, vi } from 'vitest';
import { getPublicKey } from 'nostr-tools';
import * as nip44 from 'nostr-tools/nip44';
import type { ArticleDraft } from '$lib/articleEditor';

/**
 * Article drafts hold Markdown. The relay copy (kind 31234) must carry that
 * Markdown exactly, or a draft opened on a second device arrives damaged.
 * Real nip37DraftService and encryption; a NIP-07 signer backed by a test key.
 */

vi.mock('$app/environment', () => ({ browser: true }));

const { fakeNdk, holder, published } = vi.hoisted(() => ({
  fakeNdk: { signer: {} as unknown, fetchEvents: null as unknown },
  holder: { pubkey: '' },
  published: [] as { kind: number; content: string; tags: string[][] }[]
}));

vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return {
    ndk: writable(fakeNdk),
    ndkReady: Promise.resolve(),
    userPublickey: writable(holder.pubkey),
    getNdkInstance: () => fakeNdk
  };
});

vi.mock('$lib/authManager', () => ({
  getAuthManager: () => ({ getState: () => ({ authMethod: 'nip07' }) })
}));

vi.mock('$lib/relayListCache', () => ({ getOutboxRelays: async () => [] }));

vi.mock('@nostr-dev-kit/ndk', async () => {
  const actual = (await vi.importActual(
    '@nostr-dev-kit/ndk'
  )) as typeof import('@nostr-dev-kit/ndk');
  class FakeEvent {
    kind = 0;
    content = '';
    tags: string[][] = [];
    created_at = 100;
    pubkey = holder.pubkey;
    id = 'evt';
    sig = 'sig';
    async sign() {
      return 'sig';
    }
    async publish() {
      published.push(this);
      return new Set();
    }
  }
  return { ...actual, NDKEvent: FakeEvent, NDKRelaySet: { fromRelayUrls: () => ({}) } };
});

const bytes = (hex: string) => Uint8Array.from(hex.match(/.{2}/g)!.map((b) => parseInt(b, 16)));
const SK = '66'.repeat(32);
const PK = getPublicKey(bytes(SK));
holder.pubkey = PK;
fakeNdk.signer = { user: async () => ({ pubkey: PK }) };
const key = (pk: string) => nip44.v2.utils.getConversationKey(bytes(SK), pk);

beforeEach(() => {
  vi.resetModules();
  published.length = 0;
  fakeNdk.fetchEvents = async () => new Set();
  const store = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, String(v)),
    removeItem: (k: string) => store.delete(k),
    clear: () => store.clear()
  });
  vi.stubGlobal('window', {
    nostr: {
      nip44: {
        encrypt: async (pk: string, text: string) => nip44.v2.encrypt(text, key(pk)),
        decrypt: async (pk: string, text: string) => nip44.v2.decrypt(text, key(pk))
      }
    }
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

const draft = (content: string): ArticleDraft => ({
  id: 'draft_1700000000000_abc1234',
  title: 'Bread',
  subtitle: '',
  content,
  coverImage: '',
  tags: [],
  createdAt: 100_000,
  updatedAt: 100_000
});

let pulled: ArticleDraft | undefined;

async function push(content: string, format?: 'markdown'): Promise<string> {
  const { publishArticleDraft } = await import('./nip37DraftService');
  expect(await publishArticleDraft({ ...draft(content), format }, PK)).toBe(true);
  return JSON.parse(nip44.v2.decrypt(published[0].content, key(PK))).content;
}

async function pull(): Promise<string> {
  fakeNdk.fetchEvents = vi.fn(async (filter: { kinds: number[] }) =>
    filter.kinds.includes(31234)
      ? new Set([{ ...published[0], id: 'evt', pubkey: PK, created_at: 100 }])
      : new Set()
  );
  const { fetchRemoteDraftSet } = await import('./nip37DraftService');
  const { drafts } = await fetchRemoteDraftSet();
  expect(drafts).toHaveLength(1);
  pulled = drafts[0].draft as ArticleDraft;
  return pulled.content;
}

const MARKDOWN =
  '## Dough\n\nMix **well** with nostr:npub1abc.\n\n- flour\n- salt\n\n1. Rest\n2. Bake\n\n![loaf](https://x.test/a_b.jpg)';
const WITH_HTML_SAMPLE = '## Embed\n\nUse this:\n\n```html\n<p>Hi <strong>there</strong></p>\n```\n\nDone.';

describe('an article draft going to the relays and back', () => {
  it('keeps ordinary Markdown exactly', async () => {
    expect(await push(MARKDOWN)).toBe(MARKDOWN);
    expect(await pull()).toBe(MARKDOWN);
  });

  it('keeps Markdown that shows HTML in a code block exactly', async () => {
    expect(await push(WITH_HTML_SAMPLE)).toBe(WITH_HTML_SAMPLE);
    expect(await pull()).toBe(WITH_HTML_SAMPLE);
  });

  it('keeps Markdown that starts with an HTML tag exactly', async () => {
    const markdown = '<img src="https://x.test/a.jpg">\n\n## Dough\n\n- flour\n- salt';
    expect(await push(markdown, 'markdown')).toBe(markdown);
    expect(await pull()).toBe(markdown);
    expect(pulled?.format).toBe('markdown');
  });

  it('still converts an unopened draft from the old HTML editor', async () => {
    const sent = await push('<h2>Dough</h2><p>Mix <strong>well</strong>.</p>');
    expect(sent).toBe('## Dough\n\nMix **well**.');
    expect(await pull()).toBe(sent);
  });
});
