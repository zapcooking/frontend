/**
 * Signing in by pairing with a signer app, from a link made here. The real sign-in
 * code and the real NDK, against a relay and signer apps in memory.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import NDK from '@nostr-dev-kit/ndk';
import { finalizeEvent, generateSecretKey, getPublicKey, nip44 } from 'nostr-tools';
import { TestRelay } from '../test/testRelay';

vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false }));
vi.mock('$lib/groupCacheStorage', () => ({ groupCache: { clearAll: vi.fn() } }));
vi.mock('$lib/publishQueue', () => ({
  publishQueue: { clearQueue: vi.fn(), clearOthers: vi.fn() }
}));
vi.mock('$lib/offlineStorage', () => ({ offlineStorage: { clearAll: vi.fn() } }));

import { AuthManager } from './authManager';

type Socket = Parameters<TestRelay['handle']>[0];
type Sent = ReturnType<typeof finalizeEvent>;

/** Passes signer messages on, to whoever listens now or asks later. */
class SignerRelay extends TestRelay {
  apps: SignerApp[] = [];
  private open = new Map<unknown, { socket: Socket; p: string[] }>();

  handle(socket: Socket, message: [string, unknown, ...any[]]) {
    const [type, id, filter] = message;
    if (type === 'EVENT') {
      const event = id as Sent;
      socket.reply(['OK', event.id, true, '']);
      const app = this.apps.find((a) => a.pubkey === event.tags[0][1]);
      if (event.kind === 24133) app?.receive(event);
    } else if (type === 'REQ') {
      const p: string[] = filter['#p'] ?? [];
      this.open.set(id, { socket, p });
      for (const e of this.events) if (p.includes(e.tags[0][1])) socket.reply(['EVENT', id, e]);
      socket.reply(['EOSE', id]);
    } else if (type === 'CLOSE') this.open.delete(id);
  }
  deliver(event: Sent) {
    this.events.push(event);
    const to = event.tags[0][1];
    for (const [id, { socket, p }] of this.open) {
      if (p.includes(to)) socket.reply(['EVENT', id, event]);
    }
  }
  listenersFor(pubkey: string) {
    return [...this.open.values()].filter(({ p }) => p.includes(pubkey)).length;
  }
}

class SignerApp {
  private key = generateSecretKey();
  pubkey = getPublicKey(this.key);
  account = getPublicKey(generateSecretKey());
  asked: string[] = [];
  /** Keeps the question for the account until told to answer. */
  holds = false;
  answerHeld = (_with?: object) => {};

  constructor(private relay: SignerRelay) {
    relay.apps.push(this);
  }
  send(to: string, body: object) {
    const secret = nip44.v2.utils.getConversationKey(this.key, to);
    this.relay.deliver(
      finalizeEvent(
        {
          kind: 24133,
          created_at: Math.floor(Date.now() / 1000),
          tags: [['p', to]],
          content: nip44.v2.encrypt(JSON.stringify(body), secret)
        },
        this.key
      )
    );
  }
  receive(event: Sent) {
    const secret = nip44.v2.utils.getConversationKey(this.key, event.pubkey);
    const { id, method } = JSON.parse(nip44.v2.decrypt(event.content, secret));
    this.asked.push(method);
    const result = method === 'get_public_key' ? this.account : 'ack';
    const answer = (body: object = { result }) => this.send(event.pubkey, { id, ...body });
    if (this.holds && method === 'get_public_key') this.answerHeld = answer;
    else answer();
  }
}

const PENDING = 'nostrcooking_nip46_pending';
const KEY = '11'.repeat(32);
const KEY_ACCOUNT = getPublicKey(Uint8Array.from(Array(32).fill(0x11)));

let relay: SignerRelay;
let app: SignerApp;
let ndk: NDK;
let auth: AuthManager;
/** What a test started and may leave running. */
let timers: { mock: { results: { value: unknown }[] } };

const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));
const until = (check: () => void) => vi.waitFor(check, { timeout: 4000 });
const account = () => (auth.getState().isAuthenticated ? auth.getState().publicKey : null);

/** Starts a pairing. */
async function pair() {
  const { uri } = await auth.startNip46PairingUniversal();
  const link = new URL(uri);
  const to = link.host || link.pathname.replace(/\//g, '');
  await until(() => expect(relay.listenersFor(to)).toBeGreaterThan(0));
  const secret = link.searchParams.get('secret')!;
  return { to, secret, approve: () => app.send(to, { id: 'connect', result: secret }) };
}
/** Approved, and now waiting for the app to say which account it is. */
async function pairHalfway() {
  app.holds = true;
  const pairing = await pair();
  pairing.approve();
  await until(() => expect(app.asked).toContain('get_public_key'));
  return pairing;
}
/** Nothing about `KEY`'s session was touched. */
function expectKeyAccount(signer: unknown) {
  expect(account()).toBe(KEY_ACCOUNT);
  expect(auth.getState()).toMatchObject({
    authMethod: 'privateKey',
    isLoading: false,
    error: null
  });
  expect(ndk.signer).toBe(signer);
  expect(localStorage.getItem('nostrcooking_loggedInPublicKey')).toBe(KEY_ACCOUNT);
  expect(localStorage.getItem('nostrcooking_privateKey')).toBe(KEY);
  expect(localStorage.getItem('nostrcooking_nip46')).toBeNull();
}
function expectSignedOut() {
  expect(auth.getState()).toMatchObject({ isAuthenticated: false, isLoading: false, error: null });
  expect(ndk.signer ?? null).toBeNull();
  expect(localStorage.getItem('nostrcooking_loggedInPublicKey')).toBeNull();
  expect(localStorage.getItem('nostrcooking_nip46')).toBeNull();
  expect(localStorage.getItem(PENDING)).toBeNull();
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
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
  timers = vi.spyOn(globalThis, 'setTimeout');
  relay = new SignerRelay();
  app = new SignerApp(relay);
  ndk = new NDK({ explicitRelayUrls: [relay.url], enableOutboxModel: false });
  auth = new AuthManager(ndk);
});
afterEach(() => {
  localStorage.removeItem(PENDING);
  relay.close();
  // A pairing checks on itself after 2 seconds. Left running, that would read the next
  // test's pairing, and forget it if that test had moved the clock past five minutes.
  for (const { value } of timers.mock.results) clearTimeout(value as NodeJS.Timeout);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

vi.setConfig({ testTimeout: 20000 });

describe('the answer to a link', () => {
  it('signs in with its secret, and is then done', async () => {
    const { approve } = await pair();
    approve();
    await until(() => expect(account()).toBe(app.account));
    expect(auth.getState().authMethod).toBe('nip46');
    expect((await ndk.signer!.user()).pubkey).toBe(app.account);
    expect(ndk.activeUser?.pubkey).toBe(app.account);
    expect(JSON.parse(localStorage.getItem('nostrcooking_nip46')!)).toMatchObject({
      signerPubkey: app.pubkey,
      userPubkey: app.account
    });
    expect(localStorage.getItem(PENDING)).toBeNull();
  });

  for (const [name, result] of [
    ['only ack', 'ack'],
    ['another secret', 'ab'.repeat(16)],
    ['nothing', undefined]
  ]) {
    it(`doesn't count with ${name}, and the right one still signs in`, async () => {
      const other = new SignerApp(relay);
      const { to, approve } = await pair();
      other.send(to, { id: 'connect', result });
      await settle();
      expect(auth.getState()).toMatchObject({ isAuthenticated: false, isLoading: false });
      expect(other.asked).toEqual([]);
      approve();
      await until(() => expect(account()).toBe(app.account));
      expect(other.asked).toEqual([]);
    });
  }
});

describe('a pairing left waiting', () => {
  it('ends when someone signs in another way', async () => {
    const { to, approve } = await pair();
    await auth.authenticateWithPrivateKey(KEY);
    const signer = ndk.signer;
    expect(auth.hasPendingNip46Pairing()).toBe(false);
    await until(() => expect(relay.listenersFor(to)).toBe(0));
    approve();
    await settle();
    expect(app.asked).toEqual([]);
    expectKeyAccount(signer);
  });

  it('ends when signing out', async () => {
    await auth.authenticateWithPrivateKey(KEY);
    const { to, approve } = await pair();
    await auth.logout();
    await until(() => expect(relay.listenersFor(to)).toBe(0));
    approve();
    await settle();
    expect(app.asked).toEqual([]);
    expectSignedOut();
  });

  for (const [name, start] of [
    ['while it starts', () => auth.startNip46PairingUniversal()],
    ['while it starts again', () => auth.restartNip46ListenerIfPending()]
  ] as const) {
    it(`doesn't listen again after a sign-in ${name}`, async () => {
      const { to } = await pair();
      let connect = () => {};
      vi.spyOn(ndk, 'connect').mockReturnValue(new Promise<void>((r) => (connect = r)));
      const started = start();
      const { localPubkey } = auth.getPendingNip46Info() as unknown as { localPubkey: string };
      await auth.authenticateWithPrivateKey(KEY);
      connect();
      await started;
      await settle();
      expect(relay.listenersFor(to)).toBe(0);
      expect(relay.listenersFor(localPubkey)).toBe(0);
    });
  }
});

describe('a pairing already approved', () => {
  it('leaves the account alone when someone signed in another way meanwhile', async () => {
    await pairHalfway();
    await auth.authenticateWithPrivateKey(KEY);
    const signer = ndk.signer;
    app.answerHeld();
    await settle();
    expectKeyAccount(signer);
  });

  it('leaves it alone when it fails after that, too', async () => {
    await pairHalfway();
    await auth.authenticateWithPrivateKey(KEY);
    const signer = ndk.signer;
    app.answerHeld({ error: 'no' });
    await settle();
    expectKeyAccount(signer);
  });

  for (const [name, answer] of [
    ['finishes', undefined],
    ['fails', { error: 'no' }]
  ] as const) {
    it(`stays signed out when it ${name} after signing out`, async () => {
      await pairHalfway();
      await auth.logout();
      app.answerHeld(answer);
      await settle();
      expectSignedOut();
    });
  }

  it('gives way to a newer pairing', async () => {
    await pairHalfway();
    const newer = new SignerApp(relay);
    const { to, secret } = await pair();
    app.answerHeld();
    await settle();
    expect(auth.getState()).toMatchObject({
      isAuthenticated: false,
      isLoading: false,
      error: null
    });
    expect(auth.getPendingNip46Info()?.secret).toBe(secret);
    newer.send(to, { id: 'connect', result: secret });
    await until(() => expect(account()).toBe(newer.account));
  });

  it('is not mistaken for a newer one, started while its answer was being read', async () => {
    const { approve } = await pair();
    const inside = auth as unknown as { decryptNip44: (...a: string[]) => Promise<string> };
    const read = inside.decryptNip44.bind(auth);
    let go = () => {};
    vi.spyOn(inside, 'decryptNip44').mockImplementationOnce(async (...a: string[]) => {
      await new Promise<void>((r) => (go = r));
      return read(...a);
    });
    approve();
    await until(() => expect(inside.decryptNip44).toHaveBeenCalled());
    const { secret } = await pair();
    go();
    await settle();
    expect(app.asked).toEqual([]);
    expect(account()).toBeNull();
    expect(auth.getPendingNip46Info()?.secret).toBe(secret);
  });

  it("keeps the account that is signed in when it can't finish", async () => {
    await auth.authenticateWithPrivateKey(KEY);
    const signer = ndk.signer;
    await pairHalfway();
    expect(ndk.signer).toBe(signer);
    app.answerHeld({ error: 'no' });
    await until(() => expect(auth.getState().error).toContain('no'));
    expect(account()).toBe(KEY_ACCOUNT);
    expect(auth.getState().isLoading).toBe(false);
    expect(ndk.signer).toBe(signer);
    expect(localStorage.getItem('nostrcooking_privateKey')).toBe(KEY);
  });

  it("says so when it can't finish and nobody is signed in", async () => {
    await pairHalfway();
    app.answerHeld({ error: 'no' });
    await until(() => expect(auth.getState().error).toContain('no'));
    expect(auth.getState()).toMatchObject({ isAuthenticated: false, isLoading: false });
    expect(ndk.signer ?? null).toBeNull();
  });

  it('may finish a little after its five minutes', async () => {
    await pairHalfway();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 6 * 60 * 1000);
    app.answerHeld();
    await until(() => expect(account()).toBe(app.account));
  });
});
