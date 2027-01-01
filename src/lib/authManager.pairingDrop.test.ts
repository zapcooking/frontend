/**
 * Pairing with a signer app on the same phone. While that app is open, the phone may
 * close this page's connections, and the approval is sent meanwhile. The real sign-in
 * code and the real NDK, against a relay and a signer in memory.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import NDK from '@nostr-dev-kit/ndk';
import { finalizeEvent, generateSecretKey, getPublicKey, nip44 } from 'nostr-tools';
import { TestRelay } from '../test/testRelay';

vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$lib/groupCacheStorage', () => ({ groupCache: { clearAll: vi.fn() } }));
vi.mock('$lib/publishQueue', () => ({ publishQueue: { clearQueue: vi.fn(), clearOthers: vi.fn() } }));
vi.mock('$lib/offlineStorage', () => ({ offlineStorage: { clearAll: vi.fn() } }));

import { AuthManager } from './authManager';

const signerKey = generateSecretKey();
const signerPubkey = getPublicKey(signerKey);
const userPubkey = getPublicKey(generateSecretKey());

type Socket = Parameters<TestRelay['handle']>[0];
type Sent = ReturnType<typeof finalizeEvent>;

/** Passes NIP-46 messages on. `keeps`: also to someone who asks for them later. */
class SignerRelay extends TestRelay {
  keeps = true;
  /** Nothing it sends arrives, though the page still seems connected. */
  lost = false;
  asked = 0;
  /** What the signer does with a request. */
  onRequest: (method: string, answer: (result: string) => void) => void = () => {};
  private open: { socket: Socket; id: unknown; p: string[] }[] = [];

  handle(socket: Socket, message: [string, unknown, ...any[]]) {
    const [type, id, filter] = message;
    if (type === 'EVENT') {
      const event = id as Sent;
      socket.reply(['OK', event.id, true, '']);
      if (event.kind === 24133) this.toSigner(event);
    } else if (type === 'REQ') {
      const p: string[] = filter['#p'] ?? [];
      this.asked++;
      this.open.push({ socket, id, p });
      for (const e of this.events) if (p.includes(e.tags[0][1])) socket.reply(['EVENT', id, e]);
      socket.reply(['EOSE', id]);
    }
  }
  send(to: string, body: object) {
    const secret = nip44.v2.utils.getConversationKey(signerKey, to);
    const event = finalizeEvent(
      {
        kind: 24133,
        created_at: Math.floor(Date.now() / 1000),
        tags: [['p', to]],
        content: nip44.v2.encrypt(JSON.stringify(body), secret)
      },
      signerKey
    );
    if (this.keeps) this.events.push(event);
    if (this.lost) return;
    for (const { socket, id, p } of this.open) {
      if (this.sockets.has(socket) && p.includes(to)) socket.reply(['EVENT', id, event]);
    }
  }
  private toSigner(event: Sent) {
    const secret = nip44.v2.utils.getConversationKey(signerKey, event.pubkey);
    const { id, method } = JSON.parse(nip44.v2.decrypt(event.content, secret));
    this.onRequest(method, (result) => this.send(event.pubkey, { id, result }));
  }
  /** The phone closes the page's connections. */
  drop() {
    for (const socket of [...this.sockets]) socket.close();
  }
}

let relay: SignerRelay;
let auth: AuthManager;
let ndk: NDK;
let page: EventTarget & { hidden: boolean };
let requests: string[];
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const signedIn = () => auth.getState().isAuthenticated;
const connected = () => vi.waitFor(() => expect(relay.sockets.size).toBe(1), { timeout: 4000 });

/** The page starts a pairing. Returns how the signer approves it. */
async function pair() {
  const { uri } = await auth.startNip46PairingUniversal();
  await connected();
  // It asks a second time two seconds after it started: what is tested comes later.
  await wait(2400);
  const link = new URL(uri);
  const to = link.host || link.pathname.replace(/\//g, '');
  return () => relay.send(to, { id: 'connect', result: link.searchParams.get('secret') });
}
function show(hidden: boolean) {
  page.hidden = hidden;
  page.dispatchEvent(new Event('visibilitychange'));
}

beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
    removeItem: (k: string) => void kept.delete(k),
    key: (i: number) => [...kept.keys()][i] ?? null,
    get length() {
      return kept.size;
    }
  });
  vi.stubGlobal('window', new EventTarget());
  page = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal('document', page);
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
  requests = [];
  relay = new SignerRelay();
  relay.onRequest = (method, answer) => {
    requests.push(method);
    answer(method === 'get_public_key' ? userPubkey : 'ack');
  };
  ndk = new NDK({ explicitRelayUrls: [relay.url], enableOutboxModel: false });
  auth = new AuthManager(ndk);
});
afterEach(() => {
  localStorage.removeItem('nostrcooking_nip46_pending');
  show(false); // stops watching: nothing is pending
  relay.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

vi.setConfig({ testTimeout: 20000 });

it('signs in when the page stayed connected', async () => {
  const approve = await pair();
  approve();
  await vi.waitFor(() => expect(signedIn()).toBe(true), { timeout: 4000 });
  expect(auth.getState().publicKey).toBe(userPubkey);
});

it('connections drop, then approved: signs in once they are back', async () => {
  const approve = await pair();
  show(true);
  relay.drop();
  await wait(20);
  approve();
  show(false);
  await vi.waitFor(() => expect(signedIn()).toBe(true), { timeout: 8000 });
  expect(requests.filter((r) => r === 'get_public_key')).toHaveLength(1);
});

it('asks again when the app has reconnected a relay, with the page still shown', async () => {
  const approve = await pair();
  relay.drop();
  await wait(20);
  approve();
  // As the app's connection manager does.
  for (const r of ndk.pool.relays.values()) void r.connect();
  await vi.waitFor(() => expect(signedIn()).toBe(true), { timeout: 8000 });
});

it('asks again on coming back when the page has not noticed the lost approval', async () => {
  // Connected as far as the page knows, but nothing arrived.
  const approve = await pair();
  show(true);
  relay.lost = true;
  approve();
  relay.lost = false;
  await wait(50);
  expect(signedIn()).toBe(false);
  show(false);
  await vi.waitFor(() => expect(signedIn()).toBe(true), { timeout: 4000 });
});

it('a relay that does not keep the approval: a new pairing signs in', async () => {
  relay.keeps = false;
  const approve = await pair();
  show(true);
  relay.drop();
  await wait(20);
  approve();
  show(false);
  await connected();
  await wait(1000);
  expect(signedIn()).toBe(false);
  const again = await pair();
  again();
  await vi.waitFor(() => expect(signedIn()).toBe(true), { timeout: 4000 });
});

it('coming back while the signer still asks its second question starts nothing twice', async () => {
  let answerKey = () => {};
  relay.onRequest = (method, answer) => {
    requests.push(method);
    if (method === 'get_public_key') answerKey = () => answer(userPubkey);
    else answer('ack');
  };
  const approve = await pair();
  approve();
  await vi.waitFor(() => expect(requests).toContain('get_public_key'), { timeout: 4000 });
  show(true);
  show(false);
  await wait(300);
  expect(requests.filter((r) => r === 'connect')).toHaveLength(1);
  answerKey();
  await vi.waitFor(() => expect(signedIn()).toBe(true), { timeout: 4000 });
  expect(requests.filter((r) => r === 'get_public_key')).toHaveLength(1);
});

it('stops asking once signed in', async () => {
  const approve = await pair();
  approve();
  await vi.waitFor(() => expect(signedIn()).toBe(true), { timeout: 4000 });
  await wait(400);
  const before = relay.asked;
  show(false);
  await wait(400);
  expect(relay.asked).toBe(before);
});

it('two stored answers that arrive together start one sign-in', async () => {
  // This signer says who is signing in only once.
  relay.onRequest = (method, answer) => {
    requests.push(method);
    if (method !== 'get_public_key') answer('ack');
    else if (requests.filter((r) => r === method).length === 1) answer(userPubkey);
  };
  const approve = await pair();
  // Reading an answer takes a moment, so the second is here before the first is read.
  const slow = auth as unknown as { decryptNip44: (...a: string[]) => Promise<string> };
  const read = slow.decryptNip44.bind(auth);
  let reading = 0;
  let together = 0;
  slow.decryptNip44 = async (...args) => {
    together = Math.max(together, ++reading);
    await wait(100);
    reading--;
    return read(...args);
  };
  show(true);
  relay.lost = true;
  approve();
  approve();
  relay.lost = false;
  show(false);
  await vi.waitFor(() => expect(signedIn()).toBe(true), { timeout: 4000 });
  await wait(300);
  expect(together).toBe(2);
  expect(requests.filter((r) => r === 'connect')).toHaveLength(1);
  expect(requests.filter((r) => r === 'get_public_key')).toHaveLength(1);
});

it('asks again after a sign-in that failed, if a relay came back meanwhile', async () => {
  let fail = () => {};
  const complete = vi
    .spyOn(auth, 'completeNip46PairingWithSignerPubkey')
    .mockImplementationOnce(() => new Promise((_, no) => (fail = () => no(new Error('no answer')))));
  const approve = await pair();
  approve();
  await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1), { timeout: 4000 });
  const before = relay.asked;
  relay.drop();
  await wait(20);
  for (const r of ndk.pool.relays.values()) void r.connect();
  await connected();
  await wait(500);
  expect(relay.asked).toBe(before);
  fail();
  await vi.waitFor(() => expect(signedIn()).toBe(true), { timeout: 4000 });
});

it('stops watching the relays once the link has expired', async () => {
  const watching = () => !!(auth as unknown as { stopWatchingPairing: unknown }).stopWatchingPairing;
  await pair();
  expect(watching()).toBe(true);
  localStorage.removeItem('nostrcooking_nip46_pending');
  relay.drop();
  await wait(20);
  for (const r of ndk.pool.relays.values()) void r.connect();
  await vi.waitFor(() => expect(watching()).toBe(false), { timeout: 4000 });
});
