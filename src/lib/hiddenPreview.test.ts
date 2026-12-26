/** Link previews of something hidden for everyone, through the same hook that makes them. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { nip19 } from 'nostr-tools';
import { ADMIN_PUBKEY } from './adminAuth';
import { setHiddenList } from './blockedAccounts';
import { __resetHiddenList, hideEverywhere, undoHide } from './hiddenList.server';
import { clearOgMemoryCache } from './server/ogEdgeCache.server';
import { devStore } from './reads/moderation.server';

vi.mock('$app/environment', () => ({ browser: false, dev: true, building: false }));
vi.mock('./imageDimensions.server', () => ({ probeImageDimensions: async () => null }));

import { handle } from '../hooks.server';

const COOK = 'a'.repeat(64);
const ID = 'd'.repeat(64);
const path = `/${nip19.noteEncode(ID)}`;

beforeEach(() => {
  clearOgMemoryCache();
  __resetHiddenList();
  setHiddenList({ accounts: [], posts: [], addresses: [] });
  class Relay {
    readyState = 1;
    onopen?: () => void;
    onmessage?: (m: { data: string }) => void;
    constructor() {
      queueMicrotask(() => this.onopen?.());
    }
    send(raw: string) {
      const [type, sub, filter] = JSON.parse(raw);
      if (type !== 'REQ') return;
      const kind = filter.kinds?.[0] ?? 1;
      const content = kind === 0 ? '{"name":"Made-up cook"}' : 'Made-up secret soup';
      const event = { id: ID, pubkey: COOK, kind, created_at: 1, tags: [], content, sig: '' };
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(['EVENT', sub, event]) }));
    }
    close() {}
  }
  vi.stubGlobal('WebSocket', Relay);
});
afterEach(() => vi.unstubAllGlobals());

async function preview(): Promise<string> {
  const url = new URL(`http://localhost${path}`);
  const page = '<html><head><title>x</title></head><body></body></html>';
  const response = await handle({
    event: { request: new Request(url), url, platform: { env: { GATED_CONTENT: devStore } } },
    resolve: async (
      _: unknown,
      opts: { transformPageChunk?: (chunk: { html: string; done: boolean }) => string }
    ) => new Response(opts.transformPageChunk?.({ html: page, done: true }) ?? page)
  } as never);
  return response.text();
}

for (const target of [
  { type: 'post', value: ID },
  // The link doesn't say whose post it is.
  { type: 'account', value: COOK }
]) {
  it(`changes at once when the ${target.type} is hidden, and again on an undo`, async () => {
    expect(await preview()).toContain('Made-up secret soup');
    await hideEverywhere(devStore, target, ADMIN_PUBKEY);
    // Not from a copy made before it was hidden, here or in the post cache.
    __resetHiddenList();
    expect(await preview()).not.toContain('secret soup');
    await undoHide(devStore, target, ADMIN_PUBKEY);
    __resetHiddenList();
    expect(await preview()).toContain('Made-up secret soup');
  });
}
