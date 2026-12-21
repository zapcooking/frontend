import { beforeEach, expect, it, vi } from 'vitest';

interface Opened {
  url: string;
  closed: boolean;
  receive: (event: Event) => void;
}
const opened: Opened[] = vi.hoisted((): Opened[] => []);
const decrypt = vi.hoisted(() => vi.fn());
vi.mock('$lib/nostr', async () => {
  const { writable } = await import('svelte/store');
  return { ndk: writable<any>({}), userPublickey: writable('me') };
});
vi.mock('$lib/authManager', () => ({ getAuthManager: () => null }));
vi.mock('$lib/encryptionService', () => ({
  encrypt: vi.fn(),
  decrypt,
  getBestEncryptionMethod: () => 'nip44'
}));
vi.mock('$lib/inboxClient', () => ({
  InboxRelay: class {
    closed = false;
    constructor(readonly url: string) {
      opened.push(this);
    }
    receive = (_event: Event) => {};
    watch(_filter: unknown, onEvent: (event: Event) => void) {
      this.receive = onEvent;
    }
    close() {
      this.closed = true;
    }
  }
}));
vi.mock('@nostr-dev-kit/ndk', async (original: () => Promise<object>) => ({
  ...(await original()),
  NDKRelaySet: { fromRelayUrls: () => ({}) }
}));

import { finalizeEvent, generateSecretKey, type Event } from 'nostr-tools';
import { watchOwnInboxes } from './nip17';

const list = {
  created_at: 1,
  tags: [
    ['relay', 'wss://kept'],
    ['relay', 'wss://auth.nostr1.com']
  ]
};
const ndk = { fetchEvents: async () => new Set([list]) } as any;
beforeEach(() => void (opened.length = 0));

it('adds an inbox without reopening the ones already logged in', async () => {
  const watch = watchOwnInboxes(ndk, 'me', () => {});
  await vi.waitFor(() => expect(opened).toHaveLength(2));
  watch.add('wss://inbox.zap.cooking');
  watch.add('wss://inbox.zap.cooking/');
  expect(opened.map((r) => r.url)).toEqual([
    'wss://kept',
    'wss://auth.nostr1.com',
    'wss://inbox.zap.cooking'
  ]);
  expect(opened.some((r) => r.closed)).toBe(false);
  watch.stop();
  expect(opened.every((r) => r.closed)).toBe(true);
  watch.add('wss://late');
  expect(opened).toHaveLength(3);
});

it('opens messages one at a time, newest first, and drops the rest when stopped', async () => {
  const wrap = (n: number) =>
    finalizeEvent(
      { kind: 1059, created_at: n, content: String(n), tags: [['p', 'me']] },
      generateSecretKey()
    );
  const asked: string[] = [];
  const answers: (() => void)[] = [];
  decrypt.mockImplementation((_from: string, content: string) => {
    asked.push(content);
    return new Promise((_ok, no) => answers.push(() => no(new Error('not a real one'))));
  });
  const watch = watchOwnInboxes(ndk, 'me', () => {});
  await vi.waitFor(() => expect(opened).toHaveLength(2));
  for (const n of [5, 4, 3, 2, 1]) opened[0].receive(wrap(n));
  await vi.waitFor(() => expect(asked).toEqual(['5']));
  opened[1].receive(wrap(9)); // arrives while the others wait
  answers.shift()!();
  await vi.waitFor(() => expect(asked).toEqual(['5', '9']));
  answers.shift()!();
  await vi.waitFor(() => expect(asked).toEqual(['5', '9', '4']));
  watch.stop();
  answers.shift()!();
  await new Promise((r) => setTimeout(r, 20));
  expect(asked).toHaveLength(3);
});
